/**
 * IPC 中枢：把 renderer 的白名单调用映射到真实串口 / 会话 / 配置。
 * 这里是「UI 每个功能」的后端实现，所有事件都从主进程单向推送给渲染层。
 * 正式构建不含任何虚拟串口通道；测试夹具仅存在于源码层。
 */
import { clipboard, dialog, ipcMain, BrowserWindow } from 'electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FrameParser } from './FrameParser';
import { SerialService } from './SerialService';
import { SessionStore } from './SessionStore';
import { SettingsStore } from './SettingsStore';
import type {
  ConnectionStatus,
  LogLine,
  PortInfo,
  SendPayload,
  SerialConfig
} from '../shared/types';

export interface Backend {
  serial: SerialService;
  sessions: SessionStore;
  settings: SettingsStore;
  frames: FrameParser;
  win: BrowserWindow | null;
  activeSessionId: string;
  serialSessionId?: string;
}

function emit<T>(b: Backend, channel: string, payload: T): void {
  if (b.win && !b.win.isDestroyed()) b.win.webContents.send(channel, payload);
}

function emitLine(b: Backend, line: LogLine): void {
  emit(b, 'serial:line', line);
}

function combinedStatus(b: Backend): ConnectionStatus {
  const status = b.serial.status();
  return { ...status, mock: false, sessionId: status.connected ? b.serialSessionId : undefined };
}

function encodePayload(text: string, hex: boolean, crlf: boolean): Buffer {
  if (hex) {
    const cleaned = text.replace(/0x/gi, '').replace(/[^0-9a-f]/gi, '');
    if (!cleaned) throw new Error('HEX 内容为空');
    if (cleaned.length % 2 !== 0) throw new Error('HEX 数据长度必须为偶数');
    const body = Buffer.from(cleaned, 'hex');
    return crlf ? Buffer.concat([body, Buffer.from([0x0d, 0x0a])]) : body;
  }
  return Buffer.from(text + (crlf ? '\r\n' : ''), 'utf8');
}

/** 把一段 RX 字节流分发到：文本日志 / HEX / 帧解析 / 统计 */
function handleData(b: Backend, chunk: Buffer): void {
  const id = b.serialSessionId;
  if (!id) return;
  b.sessions.pushRx(id, chunk, false);
  b.frames.push(chunk);
  // 节流推送 HEX，避免高频串口把 IPC 打满
  scheduleHex(b, id);
}

let hexTimer: NodeJS.Timeout | null = null;
function scheduleHex(b: Backend, sessionId: string): void {
  if (hexTimer) return;
  hexTimer = setTimeout(() => {
    hexTimer = null;
    if (sessionId !== b.serialSessionId) return;
    emit(b, 'serial:data', {
      sessionId,
      rows: b.sessions.hexRows(sessionId, 64)
    });
  }, 120);
}

async function allPorts(b: Backend): Promise<PortInfo[]> {
  try {
    // 正式应用只列系统真实枚举到的端口
    return await b.serial.listPorts();
  } catch {
    // 原生模块未就绪时返回空列表，不阻断 UI
    return [];
  }
}

export function pushPorts(b: Backend): void {
  allPorts(b).then(list => emit(b, 'serial:ports', list)).catch(() => undefined);
}

export function registerIpc(b: Backend): void {
  let changingConnection = false;
  const busy = () => ({ ...combinedStatus(b), error: '串口操作正在进行，请稍后重试' });
  /* ---------- 串口 ---------- */

  ipcMain.handle('serial:list', (): Promise<PortInfo[]> => allPorts(b));

  ipcMain.handle('serial:connect', async (_e, config: SerialConfig, sessionId: string): Promise<ConnectionStatus> => {
    if (changingConnection) return busy();
    if (!b.sessions.list().some(session => session.id === sessionId)) {
      return { ...combinedStatus(b), error: '串口会话不存在' };
    }
    if (b.serial.isOpen) {
      return b.serialSessionId === sessionId ? combinedStatus(b)
        : { ...combinedStatus(b), error: `${b.serial.status().path} 已由其他会话连接，请先断开` };
    }
    changingConnection = true;
    b.serialSessionId = sessionId;
    b.frames.reset();
    try {
      b.sessions.resetReceiveText(sessionId, config.receiveEncoding);
      await b.serial.connect(config);
      if (!b.serial.isOpen) throw new Error(b.serial.status().error || '端口未连接');
      b.settings.set({ serial: config });
      const line = b.sessions.addLine(
        sessionId,
        'sys',
        `已连接 ${config.path} · ${config.baudRate} ${config.dataBits}${config.parity[0].toUpperCase()}${config.stopBits} · DTR=${config.dtr ? 'ON' : 'OFF'} RTS=${config.rts ? 'ON' : 'OFF'}`
      );
      emitLine(b, line);
      pushPorts(b);
      emit(b, 'serial:status', combinedStatus(b));
      return combinedStatus(b);
    } catch (err) {
      const msg = (err as Error).message;
      const message = /access denied|ebusy/i.test(msg)
        ? msg + '（端口可能仍被其他程序占用，请关闭其他串口工具后重试）'
        : msg;
      emit(b, 'serial:error', message);
      emitLine(b, b.sessions.addLine(sessionId, 'err', '连接失败：' + message));
      return { ...combinedStatus(b), error: message };
    } finally {
      changingConnection = false;
      if (!b.serial.isOpen) b.serialSessionId = undefined;
    }
  });

  async function disconnectSession(sessionId: string): Promise<ConnectionStatus> {
    if (changingConnection) return busy();
    if (!b.serial.isOpen || b.serialSessionId !== sessionId) {
      return { ...combinedStatus(b), error: '此会话未连接串口' };
    }
    changingConnection = true;
    try {
      const disconnected = await b.serial.disconnect();
      if (disconnected.error) {
        emitLine(b, b.sessions.addLine(sessionId, 'err', '断开失败：' + disconnected.error));
      } else {
        emitLine(b, b.sessions.addLine(sessionId, 'sys', '已断开端口'));
      }
      const s = { ...combinedStatus(b), error: disconnected.error };
      emit(b, 'serial:status', s);
      return s;
    } finally {
      changingConnection = false;
      if (!b.serial.isOpen) b.serialSessionId = undefined;
    }
  }
  ipcMain.handle('serial:disconnect', (_e, sessionId: string) => disconnectSession(sessionId));

  ipcMain.handle('serial:status', (): ConnectionStatus => combinedStatus(b));

  ipcMain.handle('serial:send', async (_e, payload: SendPayload) => {
    if (changingConnection || !b.serial.isOpen || payload.sessionId !== b.serialSessionId) {
      return { ok: false, bytes: 0, error: '此会话未连接串口或串口操作正在进行' };
    }
    try {
      const buf = encodePayload(payload.text, payload.hex, payload.crlf);
      await b.serial.write(buf);
      b.sessions.pushTx(payload.sessionId || b.activeSessionId, buf.length);
      const display = payload.hex
        ? buf.toString('hex').toUpperCase().replace(/(..)(?=.)/g, '$1 ')
        : payload.text + (payload.crlf ? '\\r\\n' : '');
      emitLine(b, b.sessions.addLine(payload.sessionId || b.activeSessionId, 'tx', display, buf.length));
      if (payload.echo) {
        emitLine(b, b.sessions.addLine(payload.sessionId || b.activeSessionId, 'rx', '[ECHO] ' + payload.text, 0));
      }
      return { ok: true, bytes: buf.length };
    } catch (err) {
      const msg = (err as Error).message;
      emit(b, 'serial:error', msg);
      return { ok: false, bytes: 0, error: msg };
    }
  });

  ipcMain.handle('serial:signals', (_e, next: { dtr?: boolean; rts?: boolean }, sessionId: string) => {
    if (changingConnection || !b.serial.isOpen || sessionId !== b.serialSessionId) {
      throw new Error('此会话未连接串口或串口操作正在进行');
    }
    return b.serial.setSignals(next);
  });

  /* ---------- 配置 ---------- */

  ipcMain.handle('settings:get', () => b.settings.get());
  ipcMain.handle('settings:set', (_e, patch) => b.settings.set(patch));
  ipcMain.handle('devices:list', () => b.settings.get().devices);
  ipcMain.handle('devices:save', (_e, devices) => {
    b.settings.set({ devices });
    return b.settings.get().devices;
  });

  /* ---------- 会话 ---------- */

  ipcMain.handle('session:new', (_e, name: string) => b.sessions.create(name));
  ipcMain.handle('session:close', async (_e, id: string) => {
    if (id === b.serialSessionId) {
      if (changingConnection) throw new Error('串口操作正在进行，请稍后重试');
      if (b.serial.isOpen) {
        const status = await disconnectSession(id);
        if (status.error) throw new Error(status.error);
      }
    }
    b.sessions.remove(id);
    if (b.activeSessionId === id) b.activeSessionId = b.sessions.list()[0]?.id ?? b.sessions.create('会话');
  });
  ipcMain.handle('session:active', () => b.activeSessionId);
  ipcMain.handle('session:activate', (_e, id: string) => {
    b.activeSessionId = id;
    emit(b, 'serial:stats', b.sessions.stats(id));
    emit(b, 'serial:data', { sessionId: id, rows: b.sessions.hexRows(id, 64) });
  });
  ipcMain.handle('session:log', (_e, id: string) => b.sessions.lines(id));
  ipcMain.handle('session:clear', (_e, id: string) => {
    b.sessions.clear(id);
    if (id === b.serialSessionId) b.frames.reset();
  });

  /* ---------- 文件 / 剪贴板 / 窗口 ---------- */

  ipcMain.handle('log:export', async (_e, arg: { text: string; suggestedName: string }) => {
    if (!b.win) return { ok: false, error: '窗口未就绪' };
    const result = await dialog.showSaveDialog(b.win, {
      title: '导出日志',
      defaultPath: path.join(os.homedir(), 'Downloads', arg.suggestedName || 'comet.log'),
      filters: [
        { name: '日志文件', extensions: ['log', 'txt'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    try {
      fs.writeFileSync(result.filePath, arg.text, 'utf8');
      return { ok: true, path: result.filePath };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle('clipboard:write', (_e, text: string) => {
    clipboard.writeText(text);
    return true;
  });

  ipcMain.handle('win:minimize', () => b.win?.minimize());
  ipcMain.handle('win:maximize', () => {
    if (!b.win) return;
    if (b.win.isMaximized()) b.win.unmaximize();
    else b.win.maximize();
  });
  ipcMain.handle('win:close', () => b.win?.close());

  /* ---------- 事件绑定 ---------- */

  const onData = (chunk: Buffer) => handleData(b, chunk);
  b.serial.on('data', onData);
  b.serial.on('status', () => {
    const id = b.serialSessionId;
    if (!b.serial.isOpen && id) {
      b.frames.flushText();
      for (const line of b.sessions.flushReceiveText(id)) emitLine(b, line);
      if (!changingConnection) b.serialSessionId = undefined;
    }
    emit(b, 'serial:status', combinedStatus(b));
  });
  b.serial.on('modem', signals => emit(b, 'serial:modem', signals));
  b.serial.on('error', msg => {
    emit(b, 'serial:error', msg);
    emitLine(b, b.sessions.addLine(b.serialSessionId || b.activeSessionId, 'err', '串口错误：' + msg));
  });

  b.frames = new FrameParser(frame => {
    const id = b.serialSessionId;
    if (!id) return;
    b.sessions.noteFrame(id, frame.crcOk);
    if (id === b.activeSessionId) emit(b, 'serial:frame', frame);
    const summary = `F200 ${frame.typeName} · CRC ${frame.crcOk ? 'OK' : 'FAIL'} · seq=${frame.seq} · len=${frame.length} · ${frame.raw}`;
    emitLine(b, b.sessions.addLine(id, frame.crcOk ? 'sys' : 'warn', summary));
  }, chunk => {
    const id = b.serialSessionId;
    if (id) for (const line of b.sessions.pushReceiveText(id, chunk)) emitLine(b, line);
  });

  // 每秒推送统计（字节数、速率、吞吐、运行时长、帧计数）
  setInterval(() => {
    b.sessions.tick();
    emit(b, 'serial:stats', b.sessions.stats(b.activeSessionId));
  }, 1000);
}
