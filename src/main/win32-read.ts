/**
 * serialport 在 Windows 上的读一旦发出就不会自己结束。
 * 这时关闭端口会把 USB 串口驱动卡死，别的软件也打不开这个 COM 口。
 * 这里每次读都带超时；超时后先取消，并等到系统确认这次读已经结束，再允许关闭句柄。
 */
const MAXDWORD = 0xffffffff;
const ERROR_IO_PENDING = 997;
const WAIT_OBJECT_0 = 0;
const READ_WAIT_MS = 40;

/** Windows OVERLAPPED 读的最终判定。取消和完成可能同时发生，成功的读必须交付字节。 */
export interface ReadKernel {
  reset(): void;
  /** 立即完成返回字节数；io pending 返回 'pending'；硬失败返回 null。 */
  readFile(): number | 'pending' | null;
  wait(): boolean;
  cancel(): void;
  /** 取消或完成后的读结果；操作被中止时返回 null。 */
  result(): number | null;
}

export function resolveRead(kernel: ReadKernel): number {
  kernel.reset();
  const immediate = kernel.readFile();
  if (immediate === null) return 0;
  if (immediate !== 'pending') return immediate;
  if (!kernel.wait()) kernel.cancel();
  return kernel.result() ?? 0;
}

type KoffiLib = {
  load(name: string): { func(definition: string): (...args: unknown[]) => unknown };
  struct(name: string, fields: Record<string, string>): unknown;
  decode(value: Buffer, type: string): unknown;
};

let api: {
  setTimeouts(handle: unknown): boolean;
  read(handle: unknown, buffer: Buffer): number;
} | undefined;

function loadApi(): NonNullable<typeof api> {
  if (api) return api;
  const koffi = require('koffi') as KoffiLib;
  koffi.struct('COMMTIMEOUTS', {
    ReadIntervalTimeout: 'uint32',
    ReadTotalTimeoutMultiplier: 'uint32',
    ReadTotalTimeoutConstant: 'uint32',
    WriteTotalTimeoutMultiplier: 'uint32',
    WriteTotalTimeoutConstant: 'uint32'
  });
  koffi.struct('OVERLAPPED', {
    Internal: 'uintptr',
    InternalHigh: 'uintptr',
    Offset: 'uint32',
    OffsetHigh: 'uint32',
    hEvent: 'void *'
  });
  const kernel = koffi.load('kernel32.dll');
  const SetCommTimeouts = kernel.func('bool __stdcall SetCommTimeouts(void *hFile, COMMTIMEOUTS *lp)');
  const ReadFile = kernel.func('bool __stdcall ReadFile(void *hFile, _Out_ uint8 *buf, uint32 len, _Out_ uint32 *n, OVERLAPPED *ov)');
  const GetOverlappedResult = kernel.func('bool __stdcall GetOverlappedResult(void *hFile, OVERLAPPED *ov, _Out_ uint32 *n, bool wait)');
  const CancelIoEx = kernel.func('bool __stdcall CancelIoEx(void *hFile, OVERLAPPED *ov)');
  const CreateEventW = kernel.func('void * __stdcall CreateEventW(void *attr, bool manual, bool initial, void *name)');
  const ResetEvent = kernel.func('bool __stdcall ResetEvent(void *h)');
  const WaitForSingleObject = kernel.func('uint32 __stdcall WaitForSingleObject(void *h, uint32 ms)');
  const CloseHandle = kernel.func('bool __stdcall CloseHandle(void *h)');
  const GetLastError = kernel.func('uint32 __stdcall GetLastError()');
  const event = CreateEventW(null, true, false, null);
  const overlapped = { Internal: 0, InternalHigh: 0, Offset: 0, OffsetHigh: 0, hEvent: event };
  api = {
    setTimeouts(handle: unknown): boolean {
      return !!SetCommTimeouts(handle, {
        ReadIntervalTimeout: MAXDWORD,
        ReadTotalTimeoutMultiplier: MAXDWORD,
        ReadTotalTimeoutConstant: 20,
        WriteTotalTimeoutMultiplier: 0,
        WriteTotalTimeoutConstant: 2000
      });
    },
    read(handle: unknown, buffer: Buffer): number {
      return resolveRead({
        reset: () => { ResetEvent(event); },
        readFile: () => {
          const got = [0];
          if (ReadFile(handle, buffer, buffer.length, got, overlapped)) return got[0];
          return Number(GetLastError()) === ERROR_IO_PENDING ? 'pending' : null;
        },
        wait: () => Number(WaitForSingleObject(event, READ_WAIT_MS)) === WAIT_OBJECT_0,
        cancel: () => { CancelIoEx(handle, overlapped); },
        result: () => {
          const done = [0];
          return GetOverlappedResult(handle, overlapped, done, true) ? done[0] : null;
        }
      });
    }
  };
  process.on('exit', () => { try { CloseHandle(event); } catch { /* 进程正在退出 */ } });
  return api;
}

/** serialport 把 HANDLE 收成 32 位整数。 */
export function handleFromFd(fd: number): unknown {
  const koffi = require('koffi') as KoffiLib;
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(fd >>> 0));
  return koffi.decode(bytes, 'void *');
}

export function armReadTimeouts(fd: number): boolean {
  try {
    return loadApi().setTimeouts(handleFromFd(fd));
  } catch {
    return false;
  }
}

export function readAvailable(fd: number, buffer: Buffer): number {
  return loadApi().read(handleFromFd(fd), buffer);
}

