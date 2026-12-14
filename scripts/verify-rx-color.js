if (process.type === 'renderer') {
  const { contextBridge, ipcRenderer } = require('electron');
  const settings = { theme: 'nightfall', showTs: true, serial: {}, filters: { rx: true }, timerIntervalMs: 50 };
  const sent = [];
  contextBridge.exposeInMainWorld('comet', {
    getSettings: async () => settings,
    setSettings: async patch => Object.assign(settings, patch),
    listPorts: async () => [],
    getStatus: async () => ({
      sessionId: 'test', connected: true,
      config: { path: 'mock', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1 }
    }),
    isValidHex: text => text === 'AA 55',
    send: async payload => {
      sent.push(payload);
      return payload.text === 'FAIL' ? { ok: false, error: 'mock failure' } : { ok: true };
    },
    sent: () => sent.slice(),
    newSession: async () => 'test',
    setActiveSession: async () => {},
    getSessionLog: async () => [],
    getHexRows: async () => [],
    on: (channel, callback) => {
      if (channel === 'serial:line') ipcRenderer.on(channel, (_, lines) => callback(lines));
    }
  });
} else {
  const { app, BrowserWindow } = require('electron');
  const assert = require('node:assert/strict');
  const path = require('node:path');

  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false, webPreferences: { preload: __filename, backgroundThrottling: false } });
    const page = win.webContents;
    const root = path.resolve(process.argv[2] || 'out');
    await win.loadFile(path.join(root, 'renderer/index.html'), { query: { smoke: '1' } });
    const sessionId = await page.executeJavaScript(`(async () => {
      if (!window.__cometBootDone) throw Error(window.__cometBootError || 'Renderer not ready');
      await window.__cometTest.addTab();
      return window.__cometTest.sessions()[0];
    })()`);
    const messages = ['[ERROR] Mismatch for register: F0E1h', '  [ERR] timeout', ' Expected: 06 08', ' Read: 06 08'];
    page.send('serial:line', messages.map((text, index) => ({ sessionId, dir: 'rx', text, id: index + 1, ts: '14:45:59.633' })));
    const rows = await page.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      resolve(Array.from(document.querySelectorAll('.log .ln[data-dir="rx"]'), line => ({
        text: line.querySelector('.msg').textContent,
        colors: Array.from(line.children, cell => getComputedStyle(cell).color)
      })));
    })))`);
    console.log(root, rows);
    assert.deepEqual(rows.map(row => row.text), messages);
    const red = 'rgb(255, 133, 141)';
    for (const row of rows.slice(0, 2)) assert.deepEqual(row.colors, [red, red, red]);
    for (const row of rows.slice(2)) assert.ok(!row.colors.includes(red));
    win.setContentSize(800, 640);
    const run = code => page.executeJavaScript(`(async () => {
      const bar = document.querySelector('.sendbar');
      const input = bar.querySelector('textarea');
      const click = selector => bar.querySelector(selector).click();
      const enter = field => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const pinCentered = panel => {
        const label = panel.querySelector('.send-meta').firstElementChild;
        const box = label.getBoundingClientRect();
        const pin = label.querySelector('input').getBoundingClientRect();
        const text = label.querySelector('span').getBoundingClientRect();
        return pin.width > 0 && text.width > 0 && pin.right < text.left &&
          Math.abs(pin.top + pin.bottom - text.top - text.bottom) <= 1 &&
          Math.abs(pin.left + text.right - box.left - box.right) <= 1;
      };
      ${code}
    })()`);
    const layout = await run(`
      if (!input.offsetWidth) document.querySelector('#panelBtn').click();
      await frame();
      const meta = bar.querySelector('.send-meta');
      const controls = Array.from(meta.children).slice(0, 3);
      return [innerWidth, meta.clientWidth, meta.scrollWidth, controls.map(el => el.textContent.trim()),
        controls.map(el => el.offsetTop), bar.querySelector('.send-pin').checked, pinCentered(bar)];
    `);
    console.log('send layout', layout);
    assert.ok(layout[1] > 0 && layout[1] >= layout[2]);
    assert.deepEqual(layout[3], ['固定', 'HEX 发送', '追加 CRLF']);
    assert.equal(new Set(layout[4]).size, 1);
    assert.equal(layout[5], false);
    assert.equal(layout[6], true);
    assert.deepEqual(await run(`
      input.value = 'AT';
      click('.send-btn');
      await frame();
      return [input.value, comet.sent().at(-1)];
    `), ['', { sessionId, text: 'AT', hex: false, crlf: true, echo: false }]);
    assert.deepEqual(await run(`
      click('label.opt');
      input.value = '  repeat  ';
      enter(input);
      await frame();
      const pinned = input.value;
      click('.send-btn');
      await frame();
      return [pinned, input.value, comet.sent().map(item => item.text), pinCentered(bar)];
    `), ['  repeat  ', '  repeat  ', ['AT', 'repeat', 'repeat'], true]);
    assert.deepEqual(await run(`
      click('.send-pin');
      input.value = 'FAIL';
      enter(input);
      await frame();
      return [input.value, document.querySelector('#toastText').textContent];
    `), ['FAIL', '发送失败：mock failure']);
    for (const draft of ['new', 'old']) {
      assert.deepEqual(await run(`
        input.value = 'old';
        enter(input);
        input.value = '${draft}';
        input.dispatchEvent(new Event('input'));
        await frame();
        return [input.value, comet.sent().at(-1).text];
      `), [draft, 'old']);
    }
    assert.deepEqual(await run(`
      click('[data-opt=hex]');
      click('[data-opt=crlf]');
      input.value = 'AA 55';
      enter(input);
      await frame();
      return [input.value, comet.sent().at(-1)];
    `), ['', { sessionId, text: 'AA 55', hex: true, crlf: false, echo: false }]);
    assert.deepEqual(await run(`
      click('[data-opt=hex]');
      input.value = 'timer';
      const start = comet.sent().length;
      click('[data-opt=timer]');
      const deadline = performance.now() + 3000;
      while (comet.sent().length < start + 2 && performance.now() < deadline) await frame();
      click('[data-opt=timer]');
      return [input.value, comet.sent().slice(start, start + 2).map(item => item.text)];
    `), ['timer', ['timer', 'timer']]);
    const split = await run(`
      click('.send-pin');
      window.__cometTest.splitSession('test', 'right');
      await frame();
      const panels = Array.from(document.querySelectorAll('.pane-sendbar'));
      const fields = panels.map(panel => panel.querySelector('textarea'));
      const pins = panels.map(panel => panel.querySelector('.send-pin'));
      const initial = pins.map(pin => pin.checked);
      pins[0].click();
      fields[0].value = 'left';
      fields[1].value = 'right';
      enter(fields[0]);
      panels[1].querySelector('.send-btn').click();
      await frame();
      return [initial, fields.map(field => field.value), comet.sent().slice(-2).map(item => item.text),
        panels.map(pinCentered), panels.map(panel => [panel.clientWidth, panel.scrollWidth])];
    `);
    console.log('split send', split);
    assert.deepEqual(split.slice(0, 4), [[false, false], ['left', ''], ['left', 'right'], [true, true]]);
    for (const [width, scroll] of split[4]) assert.ok(width > 0 && width <= 400 && width >= scroll);
    app.exit(0);
  }).catch(error => {
    console.error(error);
    app.exit(1);
  });
}