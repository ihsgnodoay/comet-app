const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const electron = require('electron');

if (typeof electron === 'string') {
  const { spawnSync } = require('node:child_process');
  const fixtures = { '--check': 'restore', '--race': 'race', '--select': 'select' };
  const fixture = process.argv.find(arg => fixtures[arg]);
  const builds = process.argv.slice(2).filter(arg => !fixtures[arg] && arg !== '--trace');
  if (!builds.length) builds.push('out');
  for (const build of builds) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'comet-bench-'));
    try {
      const run = spawnSync(electron, [__filename, '--user-data-dir=' + profile], {
        encoding: 'utf8', timeout: 15000,
        env: { ...process.env, COMET_SMOKE: '0', BENCH_BUILD: build, BENCH_START: String(Date.now()),
          BENCH_TRACE: process.argv.includes('--trace') ? '1' : '',
          BENCH_CHECK: fixtures[fixture] || '' }
      });
      const line = run.stdout?.split(/\r?\n/).find(text => text.startsWith('STARTUP '));
      if (run.error || run.status !== 0 || !line) throw run.error || new Error(run.stderr.slice(-1100));
      console.log(line.slice('STARTUP '.length));
    } finally {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10 });
    }
  }
} else {
  const { app } = electron;
  const build = process.env.BENCH_BUILD;
  const elapsed = () => Date.now() - Number(process.env.BENCH_START);
  const marks = { build, entry: elapsed(), scans: [] };
  const main = path.resolve(build, 'main');
  const check = process.env.BENCH_CHECK;
  app.once('browser-window-created', (event, win) => {
    marks.window = elapsed();
    let releaseScan;
    const firstScan = new Promise(resolve => { releaseScan = resolve; });
    if (check) {
      const { SettingsStore } = require(path.join(main, 'SettingsStore.js'));
      const devices = check === 'select' ? [{ id: 'test', name: 'Test', port: 'COM3', baudRate: 9600, parity: 'Space' }] : [];
      new SettingsStore().set({ theme: 'nightfall', devices, serial: {
        path: 'COM7', baudRate: 57600, dataBits: 7, stopBits: 2, parity: 'mark',
        flowControl: 'xonxoff', dtr: false, rts: true
      } });
    }
    const { SerialService } = require(path.join(main, 'SerialService.js'));
    const listPorts = SerialService.prototype.listPorts;
    SerialService.prototype.listPorts = async function () {
      const scan = { start: elapsed() };
      marks.scans.push(scan);
      let ports;
      if (check) {
        ports = marks.scans.length === 1 ? await firstScan : check === 'race' ? [] : [{ path: 'COM9' }];
      } else {
        ports = await listPorts.call(this);
      }
      scan.end = elapsed();
      scan.count = ports.length;
      return ports;
    };
    const web = win.webContents;
    const refresh = () => web.executeJavaScript(`new Promise(resolve => {
      const select = document.querySelector('#fPort');
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve(select.value);
      });
      observer.observe(select, { childList: true });
      document.querySelector('#refreshBtn').click();
    })`);
    win.once('ready-to-show', () => { marks.paint = elapsed(); });
    web.once('did-finish-load', async () => {
      marks.load = elapsed();
      try {
        if (check) {
          marks.fixture = check;
          const pending = await web.executeJavaScript(`(async () => {
            await window.comet.getSettings();
            const toggle = document.querySelector('#navToggle');
            const panel = document.querySelector('.nav');
            const before = getComputedStyle(panel).display;
            toggle.click();
            const switched = before !== getComputedStyle(panel).display;
            toggle.click();
            return [document.querySelector('#stateText').textContent,
              !!document.querySelector('#emptySlot #fPort'), document.querySelector('#fPort').value,
              document.querySelector('#sbPort').textContent, switched];
          })()`);
          assert.deepEqual(pending, ['SELECT PORT', true, '', '—', true]);
          if (check === 'race') assert.equal(await refresh(), '');
          if (check === 'select') {
            await web.executeJavaScript(`document.querySelector('#navToggle').click(); document.querySelector('#devList .dev').click()`);
          }
          releaseScan([{ path: 'COM3' }, { path: 'COM7' }]);
        }
        await web.executeJavaScript(`new Promise((resolve, reject) => {
          if (window.__cometBootError) return reject(new Error(window.__cometBootError));
          if (window.__cometBootDone) return resolve(true);
          Object.defineProperty(window, '__cometBootDone', { configurable: true, set: resolve });
          Object.defineProperty(window, '__cometBootError', { configurable: true, set: reject });
        })`);
        marks.boot = elapsed();
        const usable = await web.executeJavaScript(`(() => {
          const panel = document.querySelector('.nav');
          const hidden = getComputedStyle(panel).display === 'none';
          const button = document.querySelector('#navToggle');
          const rect = button.getBoundingClientRect();
          if (!button.contains(document.elementFromPoint(rect.x + rect.width/2, rect.y + rect.height/2))) return false;
          button.click();
          return (getComputedStyle(panel).display === 'none') !== hidden;
        })()`);
        marks.usable = elapsed();
        if (!usable || !win.isVisible()) {
          throw new Error(JSON.stringify({ ...marks, nav: usable, visible: win.isVisible() }));
        }
        if (process.env.BENCH_TRACE) {
          marks.navigation = await web.executeJavaScript(`(() => {
            const nav = performance.getEntriesByType('navigation')[0];
            const script = performance.getEntriesByType('resource').find(item => item.name.endsWith('/app.js'));
            const start = performance.timeOrigin - ${Number(process.env.BENCH_START)};
            const stamp = value => value > 0 ? Math.round(start + value) : null;
            return { start: Math.round(start), html: stamp(nav?.responseEnd),
              script: stamp(script?.responseEnd), interactive: stamp(nav?.domInteractive),
              complete: stamp(nav?.domComplete) };
          })()`);
        }
        if (check === 'select') {
          assert.equal(await web.executeJavaScript(`document.querySelector('#sbPort').textContent`), 'COM3 · 9600 8S1');
        } else if (check === 'race') {
          assert.equal(await web.executeJavaScript(`document.querySelector('#fPort').value`), '', 'Stale scan restored a disconnected port');
        } else if (check) {
          const actual = await web.executeJavaScript(`(() => {
            document.querySelector('[data-view="themes"]').click();
            return {
              selected: Array.from(document.querySelectorAll('.theme-item.active'), item => item.dataset.themeId),
              form: Array.from(document.querySelectorAll('.settings-body select'), select => select.value).slice(0, 6),
              signals: Array.from(document.querySelectorAll('.tg.on[data-tg]'), button => button.dataset.tg),
              port: document.querySelector('#sbPort').textContent,
              state: document.querySelector('#stateText').textContent
            };
          })()`);
          assert.deepEqual(actual, {
            selected: ['nightfall'], form: ['COM7', '57600', '7', '2', 'Mark', 'XON/XOFF'],
            signals: ['RTS'], port: 'COM7 · 57600 7M2', state: 'SELECT PORT'
          });
          assert.equal(marks.scans.length, 1, 'Expected a single startup scan');
          assert.equal(await refresh(), 'COM9');
        }
        console.log('STARTUP ' + JSON.stringify(marks));
        app.quit();
      } catch (error) {
        console.error(error);
        app.exit(1);
      }
    });
  });
  require(path.join(main, 'index.js'));
}