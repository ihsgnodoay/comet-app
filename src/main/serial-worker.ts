import type { SerialPort } from 'serialport';
import type { ModemSignals, SerialConfig } from '../shared/types';

export type SerialRequest =
  | { type: 'open'; config: SerialConfig }
  | { type: 'suspend' }
  | { type: 'close' }
  | { type: 'write'; data: Uint8Array }
  | { type: 'signals'; dtr: boolean; rts: boolean };

export type SerialReply =
  | { type: 'result'; error?: string; signals?: Partial<ModemSignals> }
  | { type: 'setting-signals' }
  | { type: 'data'; data: Uint8Array }
  | { type: 'closed'; error?: string };

const parent = process.parentPort;

let port: SerialPort | undefined;
let closing = false;
let suspended = false;
let lines = { dtr: false, rts: false };
let queue: Promise<void> = Promise.resolve();

function send(message: SerialReply): void {
  parent.postMessage(message);
}

function call(operation: (callback: (err?: Error | null) => void) => void): Promise<void> {
  return new Promise((resolve, reject) => operation(err => err ? reject(err) : resolve()));
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTransient(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /access denied|ebusy|sharing|error code 31|being used|拒绝访问|占用/i.test(msg);
}

function sameLink(opened: SerialPort, config: SerialConfig): boolean {
  const settings = opened.settings;
  return settings.path === config.path
    && settings.baudRate === config.baudRate
    && settings.dataBits === config.dataBits
    && settings.stopBits === config.stopBits
    && settings.parity === config.parity
    && !!settings.rtscts === (config.flowControl === 'rtscts')
    && !!settings.xon === (config.flowControl === 'xonxoff')
    && !!settings.xoff === (config.flowControl === 'xonxoff');
}

async function applyLines(opened: SerialPort, dtr: boolean, rts: boolean): Promise<void> {
  if (lines.dtr === dtr && lines.rts === rts) return;
  send({ type: 'setting-signals' });
  await call(callback => opened.set({ dtr, rts }, callback));
  lines = { dtr, rts };
}

function resume(opened: SerialPort): void {
  suspended = false;
  opened.resume();
}

async function openPort(config: SerialConfig): Promise<void> {
  const current = port;
  if (current?.isOpen && sameLink(current, config)) {
    await applyLines(current, config.dtr, config.rts);
    resume(current);
    return;
  }
  if (current?.isOpen) await closePort();

  const { SerialPort } = require('serialport') as typeof import('serialport');
  const { path, baudRate, dataBits, stopBits, parity, flowControl, dtr, rts } = config;
  let last: Error | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const opened = new SerialPort({
      path, baudRate, dataBits, stopBits, parity,
      rtscts: flowControl === 'rtscts',
      xon: flowControl === 'xonxoff',
      xoff: flowControl === 'xonxoff',
      hupcl: false,
      autoOpen: false
    });
    try {
      await call(callback => opened.open(callback));
      await applyLines(opened, dtr, rts);
      port = opened;
      closing = false;
      suspended = false;
      lines = { dtr, rts };
      opened.on('error', err => {
        if (!closing) send({ type: 'closed', error: err.message });
      });
      opened.on('close', (err?: Error | null) => {
        if (!closing) send({ type: 'closed', error: err?.message });
      });
      opened.on('data', (data: Buffer) => {
        if (!suspended) send({ type: 'data', data });
      });
      return;
    } catch (err) {
      last = err as Error;
      try {
        if (opened.isOpen) await call(callback => opened.close(callback));
      } catch { /* 保留打开失败的原因 */ }
      if (!isTransient(last) || attempt === 7) throw last;
      await delay(200);
    }
  }
  throw last ?? new Error('打开失败');
}

async function closePort(): Promise<void> {
  const current = port;
  if (!current?.isOpen) {
    port = undefined;
    closing = false;
    suspended = false;
    return;
  }
  closing = true;
  suspended = true;
  current.pause();
  current.removeAllListeners('data');
  try {
    await call(callback => current.close(callback));
  } finally {
    current.removeAllListeners();
    port = undefined;
    closing = false;
    lines = { dtr: false, rts: false };
  }
  // usbser 在 CloseHandle 返回后还要一会儿才允许再次 CreateFile。
  if (process.platform === 'win32') await delay(200);
}

async function handle(request: SerialRequest): Promise<Partial<ModemSignals> | undefined> {
  if (request.type === 'open') {
    await openPort(request.config);
    return;
  }
  if (request.type === 'suspend') {
    // 断开只停止收发，不 CloseHandle。STM32 的 USB 串口驱动在反复打开时会永久卡住。
    if (!port?.isOpen) return;
    suspended = true;
    port.pause();
    return;
  }

  const current = port;
  if (!current?.isOpen) throw new Error('端口未打开');
  switch (request.type) {
    case 'close':
      await closePort();
      return;
    case 'write':
      if (suspended) throw new Error('端口未打开');
      await call(callback => current.write(Buffer.from(request.data), callback));
      return;
    case 'signals':
      await call(callback => current.set({ dtr: request.dtr, rts: request.rts }, callback));
      lines = { dtr: request.dtr, rts: request.rts };
      return new Promise((resolve, reject) => {
        current.get((err, status) => {
          if (err) reject(err);
          else resolve({ cts: !!status?.cts, dsr: !!status?.dsr, dcd: !!status?.dcd });
        });
      });
  }
}

parent.on('message', ({ data }: { data: SerialRequest }) => {
  queue = queue.then(() => handle(data).then(
    signals => send({ type: 'result', signals }),
    err => send({ type: 'result', error: (err as Error).message })
  ));
});
