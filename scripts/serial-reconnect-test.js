const assert = require('node:assert/strict');

if (process.parentPort) {
  const { SerialPort, SerialPortMock } = require('serialport');
  const binding = SerialPortMock.binding;
  binding.createPort('COM3', { echo: true });
  SerialPort.binding.open = async options => {
    const mode = process.argv[2];
    if (mode === 'open') await new Promise(() => {});
    const port = await binding.open(options);
    if (mode === 'close') port.close = () => new Promise(() => {});
    return port;
  };
  require('../out/main/serial-worker.js');
} else {
  const { once } = require('node:events');
  const { app, utilityProcess } = require('electron');
  const { SerialService } = require('../out/main/SerialService.js');
  const { DEFAULT_SERIAL } = require('../out/shared/types.js');

  app.whenReady().then(async () => {
    const path = process.env.COMET_TEST_PORT;
    const config = { ...DEFAULT_SERIAL, path: path || 'COM3' };
    const modes = ['open', 'close'];
    let exited = true;
    const service = path ? new SerialService() : new SerialService(() => {
      assert.equal(exited, true, 'previous process must exit before opening again');
      exited = false;
      const worker = utilityProcess.fork(__filename, [modes.shift() || 'normal']);
      worker.once('exit', () => { exited = true; });
      return worker;
    });
    service.on('error', error => console.error(error));
    try {
      if (!path) {
        await assert.rejects(service.connect(config), /打开 COM3 超时/);
        assert.equal((await service.connect(config)).connected, true);
        assert.match((await service.disconnect()).error || '', /关闭 COM3 超时/);
      }
      for (let i = 0; i < 20; i++) {
        if (path) console.log(`${path}: cycle ${i + 1}/20`);
        assert.equal((await service.connect(config)).connected, true);
        if (!path && i === 0) {
          const received = once(service, 'data', { signal: AbortSignal.timeout(3000) });
          assert.equal(await service.write(Buffer.from('ping')), 4);
          assert.deepEqual((await received)[0], Buffer.from('ping'));
          assert.equal((await service.setSignals({ dtr: false })).dtr, false);
        }
        const status = await service.disconnect();
        assert.equal(status.error, undefined);
        assert.equal(status.connected, false);
      }
      console.log(`PASS: 20 reconnects (${path || 'mock serial hardware'})`);
    } finally {
      await service.shutdown().catch(err => console.error(err.message));
    }
  }).then(() => app.exit(0), err => {
    console.error(err);
    app.exit(1);
  });
}
