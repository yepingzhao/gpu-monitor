const { app, BrowserWindow, Tray, Menu, dialog, screen } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { generateKeyPairSync } = require('node:crypto');
const { Server } = require('ssh2');
const { REMOTE_CMD } = require('../build/src/gpuClient.js');

const temp = process.env.GPU_MONITOR_TEST_HOME;
assert.ok(temp, 'Run this test through test/run.cjs');
const artifacts = path.join(__dirname, 'artifacts');
fs.mkdirSync(artifacts, { recursive: true });
fs.mkdirSync(path.join(temp, '.ssh'));
app.setPath('home', temp);
app.setPath('userData', path.join(temp, 'data'));
let menu;
let trayIcon;
let utilization = 67;
let queries = 0;
let tooltip;
const tooltipHistory = [];
let popup;
const queryCounts = new Map();
const responseHolds = new Set();
const heldResponses = new Map();
function holdResponses(...users) {
  for (const user of users) { responseHolds.add(user); }
}
function releaseResponses(...users) {
  for (const user of users) {
    responseHolds.delete(user);
    const pending = heldResponses.get(user) || [];
    heldResponses.delete(user);
    for (const release of pending) { release(); }
  }
}
function heldCount(user) { return (heldResponses.get(user) || []).length; }
const nativePopup = Menu.prototype.popup;
Menu.prototype.popup = function(options) { popup = this; return nativePopup.call(this, options); };
const setMenu = Tray.prototype.setContextMenu;
Tray.prototype.setContextMenu = function(value) { trayIcon = this; menu = value; return setMenu.call(this, value); };
let trayBoundsCalls = 0;
const getTrayBounds = Tray.prototype.getBounds;
Tray.prototype.getBounds = function() {
  trayBoundsCalls++;
  if (process.platform === 'linux') { throw new Error('Tray.getBounds is not supported on Linux'); }
  return getTrayBounds.call(this);
};
const setTooltip = Tray.prototype.setToolTip;
Tray.prototype.setToolTip = function(value) {
  tooltip = value;
  tooltipHistory.push(value);
  return setTooltip.call(this, value);
};
dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1); };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, label) {
  for (let i = 0; i < 200; i++) { if (await check()) { return; } await pause(50); }
  throw new Error(`Timed out: ${label}`);
}
async function waitHeld(user, count = 1) {
  await until(() => heldCount(user) >= count, `held SSH response for ${user}`);
}
function menuItem(label) {
  const item = menu.items.find(entry => entry.label === label);
  assert.ok(item, `tray menu contains ${label}`);
  return item;
}
function markedGpuOutput({ code = 0, gpu = '', procs = '', uuids = '' } = {}) {
  let output = `__GPU_MONITOR__FIRST_QUERY_RC__=${code}\n__GPU_MONITOR__GPU_BEGIN__\n${gpu}\n__GPU_MONITOR__GPU_END__\n`;
  if (code === 0) {
    output += `__GPU_MONITOR__PROCS_BEGIN__\n${procs}\n__GPU_MONITOR__PROCS_END__\n`
      + `__GPU_MONITOR__UUIDS_BEGIN__\n${uuids}\n__GPU_MONITOR__UUIDS_END__\n`;
  }
  return output;
}

const key = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey;
const clients = new Set();
const server = new Server({ hostKeys: [key] }, client => {
  let username;
  clients.add(client);
  client.on('close', () => clients.delete(client));
  client.on('error', () => {});
  client.on('authentication', ctx => {
    username = ctx.username;
    return ctx.method === 'password' && ctx.password === 'smoke-password' ? ctx.accept() : ctx.reject();
  });
  client.on('ready', () => client.on('session', accept => {
    accept().on('exec', (acceptExec, _reject, info) => {
      assert.equal(info.command, REMOTE_CMD, 'password transport executes the exact wrapped remote command');
      assert.match(info.command, /nvidia-smi/);
      queries++;
      queryCounts.set(username, (queryCounts.get(username) || 0) + 1);
      const respond = () => {
        const stream = acceptExec();
        const memoryUsage = [8192, 0, 17203, 19661, 22118, 24576, 12288, 2048];
        const gpuLines = Array.from({ length: username === 'idle' ? 2 : 8 }, (_, i) => `${i}, NVIDIA RTX A6000, ${i === 0 ? utilization : 0}, ${memoryUsage[i]}, 24576, ${i === 0 ? 52 : 29}`).join('\n');
        const uuidLines = Array.from({ length: username === 'idle' ? 2 : 8 }, (_, i) => `${i}, GPU-test-${i}`).join('\n');
        stream.write(markedGpuOutput({
          gpu: gpuLines,
          procs: '123, <img src=x onerror=alert(1)>, 8192, GPU-test-0',
          uuids: uuidLines,
        }));
        stream.exit(0); stream.end();
      };
      if (responseHolds.has(username)) {
        const pending = heldResponses.get(username) || [];
        pending.push(respond);
        heldResponses.set(username, pending);
      } else {
        respond();
      }
    });
  }));
});

(async () => {
  const { trayWindowBounds } = require('../build/desktop/trayPlacement.js');
  for (const area of [{ x: 0, y: 0, width: 1920, height: 1040 }, { x: -1280, y: 0, width: 1280, height: 960 }, { x: 0, y: 40, width: 400, height: 400 }]) {
    for (const anchor of [{ x: area.x, y: area.y - 40, width: 24, height: 24 }, { x: area.x + area.width - 24, y: area.y + area.height, width: 24, height: 24 }]) {
      const bounds = trayWindowBounds(anchor, area);
      assert.ok(bounds.x >= area.x && bounds.y >= area.y && bounds.x + bounds.width <= area.x + area.width && bounds.y + bounds.height <= area.y + area.height, 'quick view fits top/bottom taskbars and negative-coordinate displays');
    }
  }
  // Exercise the shared OpenSSH adapter without contacting configured hosts.
  const childProcess = require('node:child_process');
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const originalSpawn = childProcess.spawn;
  let sshOutput = markedGpuOutput({ gpu: '0, NVIDIA Test GPU, 67, 8192, 24576, 52', uuids: '0, GPU-test' });
  let sshError = '';
  let sshExitCode = 0;
  childProcess.spawn = (command, args, options) => {
    assert.equal(command, 'ssh');
    assert.ok(args.includes('smoke-key'));
    assert.equal(args[args.length - 1], REMOTE_CMD, 'OpenSSH transport passes REMOTE_CMD as one argument');
    assert.equal(options.windowsHide, true, 'SSH launches without a console window');
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
    const output = sshOutput, error = sshError, exitCode = sshExitCode;
    queueMicrotask(() => {
      if (output) { child.stdout.write(output); }
      if (error) { child.stderr.write(error); }
      child.emit('close', exitCode);
    });
    return child;
  };
  const { fetchGpuInfo } = require('../build/src/gpuClient.js');
  const keyConfig = { host: 'smoke-key', hostname: '127.0.0.1', port: 22, user: 'test', usePassword: false };
  const store = { get: async () => undefined, delete: async () => {} };
  assert.equal((await fetchGpuInfo(keyConfig, store, 3)).gpus[0].memUsedMiB, 8192);
  sshOutput = markedGpuOutput({ code: 6, gpu: 'No devices were found' });
  const cpuOnly = await fetchGpuInfo(keyConfig, store, 3);
  assert.equal(cpuOnly.noGpu, true, 'CPU-only host reports no GPU');
  assert.equal(cpuOnly.error, undefined);
  sshOutput = '__GPU_MONITOR__NO_NVIDIA_SMI__\n';
  assert.equal((await fetchGpuInfo(keyConfig, store, 3)).noGpu, true, 'missing nvidia-smi reports no GPU');
  sshOutput = markedGpuOutput({ code: 127, gpu: 'sh: 1: nvidia-smi: not found' });
  assert.equal((await fetchGpuInfo(keyConfig, store, 3)).noGpu, true, 'nvidia-smi exit 127 reports no GPU');
  sshOutput = markedGpuOutput({ code: 9, gpu: "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver." });
  const driverError = await fetchGpuInfo(keyConfig, store, 3);
  assert.match(driverError.error, /^nvidia-smi: NVIDIA-SMI has failed/);
  assert.ok(!driverError.error.includes('SSH exited with code'), 'driver failures are not reported as SSH exit errors');
  sshOutput = '';
  sshError = 'ssh: connect to host smoke-key port 22: Connection refused\n';
  sshExitCode = 255;
  const sshFailure = await fetchGpuInfo(keyConfig, store, 3);
  assert.equal(sshFailure.error, 'Connection refused');
  assert.equal(sshFailure.noGpu, undefined, 'real SSH errors remain errors');
  childProcess.spawn = originalSpawn;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(path.join(temp, '.ssh', 'config'), ['smoke-gpu', 'smoke-idle'].map((host, i) => `Host ${host}\n  HostName 127.0.0.1\n  Port ${server.address().port}\n  User ${i === 0 ? 'test' : 'idle'}\n  PreferredAuthentications password\n`).join('\n'));
  const packagedMain = process.platform === 'win32'
    ? '../dist/win-unpacked/resources/app.asar/build/desktop/main.js'
    : '../dist/linux-unpacked/resources/app.asar/build/desktop/main.js';
  const originalSetInterval = global.setInterval;
  const autoRefreshCallbacks = [];
  let timerDelay;
  global.setInterval = (callback, delay, ...args) => {
    if (typeof callback === 'function' && String(callback).includes('refreshAll')) {
      autoRefreshCallbacks.push(callback);
      timerDelay = delay;
      const handle = originalSetInterval(() => {}, 0x7fffffff);
      if (typeof handle.unref === 'function') { handle.unref(); }
      return handle;
    }
    return originalSetInterval(callback, delay, ...args);
  };
  const triggerAutoRefresh = () => {
    assert.ok(autoRefreshCallbacks.length > 0, 'auto refresh timer registered');
    autoRefreshCallbacks.at(-1)();
  };
  require(process.argv.includes('--packaged')
    ? packagedMain : '../build/desktop/main.js');
  await app.whenReady();
  await until(() => BrowserWindow.getAllWindows().length === 2, 'separate main and tray windows created');
  const win = BrowserWindow.getAllWindows().find(w => w.getTitle() === 'GPU Monitor');
  const quick = BrowserWindow.getAllWindows().find(w => w !== win);
  const errors = [];
  win.webContents.on('console-message', (_e, _level, message) => { if (/Uncaught|preload|Unable to load/i.test(message)) { errors.push(message); } });
  const run = script => win.webContents.executeJavaScript(script, true);
  const runQuick = script => quick.webContents.executeJavaScript(script, true);
  const state = () => run('window.monitor.getState()');
  await until(async () => !win.webContents.isLoading() && await run('!!window.monitor'), 'preload bridge');
  await until(async () => !quick.webContents.isLoading() && await runQuick('!!window.monitor'), 'quick view preload bridge');
  await run(`window.__stateTrace = [];
    window.monitor.onState(s => window.__stateTrace.push({
      refreshing: s.refreshing,
      kinds: Object.fromEntries(s.statuses.map(x => [x.config.host, x.kind])),
      overview: document.getElementById('overview')?.textContent,
      refreshDisabled: document.getElementById('refresh')?.disabled,
      refreshSpinning: document.getElementById('refresh')?.classList.contains('refreshing'),
    }));
    undefined;`);
  await until(async () => (await state()).statuses[0]?.kind === 'needs-auth', 'password required');
  assert.equal(queries, 0, 'no automatic password prompt or network connection');
  assert.equal(await run('typeof require'), 'undefined', 'renderer has no Node access');
  assert.ok(menu && tooltip, 'native tray and menu created');
  assert.ok(menu.items.some(item => item.label === '快速查看'), 'tray menu exposes quick view for AppIndicator environments');
  assert.equal(quick.isVisible(), false, 'quick view stays hidden on startup');
  assert.equal(quick.isResizable(), false);
  assert.equal(quick.isAlwaysOnTop(), true);
  await assert.rejects(() => runQuick(`window.monitor.saveSettings({refreshInterval: 5, connectionTimeout: 8, servers: [], excludedServers: []})`), /Untrusted IPC sender/);
  if (process.argv.includes('--hidden')) {
    assert.equal(win.isVisible(), false, '--hidden starts directly in the tray');
    menuItem('打开主窗口').click();
    await until(() => win.isVisible(), 'restore hidden startup');
  }

  await run(`document.querySelector('.server-row').click()`);
  assert.equal(await run(`document.getElementById('password-dialog').open`), true, 'clicking an auth-required server opens password dialog');
  await run(`document.getElementById('password').value = 'smoke-password'; document.getElementById('password-form').requestSubmit()`);
  await until(async () => (await state()).statuses[0].kind === 'online' && !await run(`document.getElementById('password-dialog').open`), 'password submitted through UI');
  let current = await state();
  assert.equal(current.statuses[0].kind, 'online');
  assert.equal(current.statuses[0].gpus[0].utilizationPct, 67);
  assert.equal(current.statuses[0].gpus[0].processes[0].pid, 123);
  assert.ok(!JSON.stringify(current).includes('smoke-password'), 'password not exposed in state');
  const files = fs.readdirSync(path.join(temp, 'data', 'secrets'));
  assert.equal(files.length, 1);
  assert.ok(!fs.readFileSync(path.join(temp, 'data', 'secrets', files[0])).includes(Buffer.from('smoke-password')), 'password encrypted at rest');
  assert.equal(await run(`document.querySelectorAll('#servers img').length`), 0, 'process names cannot inject HTML');
  assert.ok(await run(`document.querySelector('.process-name').textContent.includes('<img')`));
  assert.equal(await run(`document.querySelector('details.gpu').open`), false, 'GPU processes start collapsed');
  assert.equal(await run(`document.querySelector('details.server').open`), true, 'servers start expanded');
  await run(`document.querySelector('.gpu summary').click()`);
  await run('window.monitor.refresh()');
  assert.equal(await run(`document.querySelector('details.gpu').open`), true, 'process expansion survives refresh');
  await run(`window.monitor.savePassword('smoke-idle', 'smoke-password')`);
  const idleQueries = queryCounts.get('idle');
  const firstQueries = queryCounts.get('test');
  await run(`document.querySelector('[data-key="refresh:smoke-gpu"]').click()`);
  await until(async () => queryCounts.get('test') > firstQueries && !(await state()).refreshing, 'inline single-server refresh');
  assert.equal(queryCounts.get('idle'), idleQueries, 'refreshing one host does not query another');
  await run(`document.querySelector('.server-row').click()`);
  await run('window.monitor.refresh()');
  assert.equal(await run(`document.querySelector('details.server').open`), false, 'server collapse survives refresh');
  await run(`document.querySelector('.server-row').focus()`);
  assert.equal(await run(`document.activeElement.classList.contains('server-row')`), true);
  win.focus();
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await until(async () => await run(`document.querySelector('details.server').open`), 'keyboard expands server');

  const statusOf = (snapshot, host) => snapshot.statuses.find(s => s.config.host === host);
  const utilOf = (snapshot, host) => statusOf(snapshot, host)?.gpus[0]?.utilizationPct;
  const updatedOf = (snapshot, host) => new Date(statusOf(snapshot, host)?.lastUpdated).getTime();
  await until(async () => {
    const s = await state();
    return s.statuses.length === 2 && s.statuses.every(x => x.kind === 'online') && !s.refreshing;
  }, 'both hosts online before refresh-mode tests');

  // ---- Silent automatic refresh ----
  win.setSize(580, 420);
  await pause(120);
  await run(`(() => {
    document.getElementById('search').value = 'smoke';
    document.getElementById('search').dispatchEvent(new Event('input'));
    const idleRow = document.querySelector('[data-key="server:smoke-idle"]');
    if (idleRow.parentElement.open) { idleRow.click(); }
    const gpu = document.querySelector('[data-key="server:smoke-gpu"]').parentElement.querySelector('details.gpu');
    if (gpu && !gpu.open) { gpu.querySelector('summary').click(); }
    document.getElementById('servers').scrollTop = 100;
    document.querySelector('[data-key="server:smoke-gpu"]').focus({ preventScroll: true });
  })();`);
  const savedScroll = await run(`document.getElementById('servers').scrollTop`);
  assert.ok(savedScroll > 0, 'servers list is scrollable for interaction-state test');

  holdResponses('test', 'idle');
  utilization = 71;
  const beforeSilent = await state();
  const beforeSilentUpdated = {
    test: updatedOf(beforeSilent, 'smoke-gpu'),
    idle: updatedOf(beforeSilent, 'smoke-idle'),
  };
  const beforeSilentUtil = utilOf(beforeSilent, 'smoke-gpu');
  const beforeSilentQueries = { test: queryCounts.get('test') || 0, idle: queryCounts.get('idle') || 0 };
  const silentTooltipMark = tooltipHistory.length;
  await run('window.__stateTrace.length = 0');
  triggerAutoRefresh();
  await waitHeld('test');
  await waitHeld('idle');

  const duringSilent = await state();
  assert.equal(duringSilent.refreshing, false, 'silent refresh keeps refreshing false');
  assert.equal(statusOf(duringSilent, 'smoke-gpu').kind, 'online', 'silent refresh keeps existing server online while fetching');
  assert.equal(statusOf(duringSilent, 'smoke-idle').kind, 'online', 'silent refresh keeps idle server online while fetching');
  assert.equal(utilOf(duringSilent, 'smoke-gpu'), beforeSilentUtil, 'silent refresh keeps previous GPU data while fetching');
  assert.equal(updatedOf(duringSilent, 'smoke-gpu'), beforeSilentUpdated.test, 'silent refresh keeps lastUpdated while fetching');
  assert.equal(queryCounts.get('test'), beforeSilentQueries.test + 1);
  assert.equal(queryCounts.get('idle'), beforeSilentQueries.idle + 1);
  assert.equal(await run(`document.getElementById('refresh').disabled`), false);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), false);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');
  assert.equal(await runQuick(`document.getElementById('quick-refresh').disabled`), false);
  assert.equal(await runQuick(`document.getElementById('quick-refresh').textContent`), '刷新');
  assert.deepEqual(await runQuick(`[...document.querySelectorAll('.quick-status')].map(el => el.textContent)`), ['8 GPU · 在线', '2 GPU · 在线']);

  releaseResponses('test', 'idle');
  await until(async () => {
    const s = await state();
    return utilOf(s, 'smoke-gpu') === 71 && utilOf(s, 'smoke-idle') === 71
      && statusOf(s, 'smoke-gpu').kind === 'online' && statusOf(s, 'smoke-idle').kind === 'online';
  }, 'silent refresh applies new GPU data');
  const afterSilent = await state();
  assert.equal(afterSilent.refreshing, false);
  assert.ok(updatedOf(afterSilent, 'smoke-gpu') > beforeSilentUpdated.test, 'silent refresh advances lastUpdated');
  assert.ok(updatedOf(afterSilent, 'smoke-idle') > beforeSilentUpdated.idle, 'silent refresh advances idle lastUpdated');
  assert.equal(await run(`document.getElementById('refresh').disabled`), false);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), false);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');
  assert.ok(tooltipHistory.slice(silentTooltipMark).every(t => t === 'GPU Monitor · 2/2 台在线 · 10 GPU'), 'silent refresh never drops tooltip counts');
  const silentTrace = await run('window.__stateTrace');
  assert.ok(silentTrace.length > 0, 'silent refresh published updated state');
  for (const event of silentTrace) {
    assert.equal(event.refreshing, false, 'silent refresh never sets refreshing');
    assert.deepEqual(event.kinds, { 'smoke-gpu': 'online', 'smoke-idle': 'online' });
    assert.equal(event.overview, '2/2 台在线 · 10 GPU');
    assert.equal(event.refreshDisabled, false);
    assert.equal(event.refreshSpinning, false);
  }
  assert.equal(await run(`document.getElementById('search').value`), 'smoke', 'silent refresh preserves search query');
  assert.equal(await run(`document.querySelector('[data-key="server:smoke-idle"]').parentElement.open`), false, 'silent refresh preserves collapsed server');
  assert.equal(await run(`document.querySelector('[data-key="server:smoke-gpu"]').parentElement.querySelector('details.gpu')?.open`), true, 'silent refresh preserves expanded GPU');
  assert.equal(await run(`document.getElementById('servers').scrollTop`), savedScroll, 'silent refresh preserves scroll position');
  assert.equal(await run(`document.activeElement?.dataset.key`), 'server:smoke-gpu', 'silent refresh preserves keyboard focus');

  await pause(15);
  const beforeDialogUpdated = updatedOf(await state(), 'smoke-gpu');
  await run(`(() => {
    document.getElementById('settings-open').click();
    const input = document.querySelector('#settings-form [name="connectionTimeout"]');
    input.value = '17';
    input.focus();
  })();`);
  assert.equal(await run(`document.getElementById('settings-dialog').open`), true);
  holdResponses('test', 'idle');
  utilization = 73;
  triggerAutoRefresh();
  await waitHeld('test');
  await waitHeld('idle');
  assert.equal(await run(`document.getElementById('settings-dialog').open`), true, 'silent refresh keeps settings dialog open');
  assert.equal(await run(`document.querySelector('#settings-form [name="connectionTimeout"]').value`), '17');
  assert.equal(await run(`document.getElementById('settings-dialog').contains(document.activeElement)`), true);
  releaseResponses('test', 'idle');
  await until(async () => utilOf(await state(), 'smoke-gpu') === 73 && utilOf(await state(), 'smoke-idle') === 73, 'second silent refresh completes');
  assert.equal(await run(`document.getElementById('settings-dialog').open`), true, 'settings dialog remains open after silent refresh');
  assert.equal(await run(`document.querySelector('#settings-form [name="connectionTimeout"]').value`), '17');
  assert.equal(await run(`document.getElementById('settings-dialog').contains(document.activeElement)`), true);
  assert.ok(updatedOf(await state(), 'smoke-gpu') > beforeDialogUpdated);
  await run(`document.querySelector('[data-close="settings-dialog"]').click()`);
  assert.equal(await run(`document.getElementById('settings-dialog').open`), false);

  await run(`(() => {
    document.getElementById('search').value = '';
    document.getElementById('search').dispatchEvent(new Event('input'));
    const idleRow = document.querySelector('[data-key="server:smoke-idle"]');
    if (!idleRow.parentElement.open) { idleRow.click(); }
  })();`);
  win.setSize(1080, 760);
  await pause(120);

  // ---- Manual full refresh ----
  await pause(15);
  const beforeManual = await state();
  const beforeManualUpdated = {
    test: updatedOf(beforeManual, 'smoke-gpu'),
    idle: updatedOf(beforeManual, 'smoke-idle'),
  };
  const beforeManualUtil = utilOf(beforeManual, 'smoke-gpu');
  const manualQueriesBefore = { test: queryCounts.get('test') || 0, idle: queryCounts.get('idle') || 0 };
  holdResponses('test', 'idle');
  utilization = 78;
  const manualTooltipMark = tooltipHistory.length;
  await run(`document.getElementById('refresh').click()`);
  await waitHeld('test');
  await waitHeld('idle');
  await until(async () => (await state()).refreshing, 'manual full refresh enters visible state');
  const duringManual = await state();
  assert.equal(statusOf(duringManual, 'smoke-gpu').kind, 'loading');
  assert.equal(statusOf(duringManual, 'smoke-idle').kind, 'loading');
  assert.equal(utilOf(duringManual, 'smoke-gpu'), beforeManualUtil, 'manual loading preserves GPU rows');
  assert.equal(statusOf(duringManual, 'smoke-gpu').gpus.length, 8);
  assert.equal(await run(`document.getElementById('refresh').disabled`), true);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), true);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');
  assert.equal(await runQuick(`document.getElementById('quick-refresh').disabled`), true);
  assert.equal(await runQuick(`document.getElementById('quick-refresh').textContent`), '刷新中…');
  assert.deepEqual(await runQuick(`[...document.querySelectorAll('.quick-status')].map(el => el.textContent)`), ['刷新中…', '刷新中…']);
  assert.equal(await runQuick(`document.querySelectorAll('.quick-gpu').length`), 10, 'quick view keeps GPU rows during manual loading');
  assert.equal(await run(`document.querySelectorAll('.gpu').length`), 10, 'main view keeps GPU rows during manual loading');
  assert.equal(await run(`[...document.querySelectorAll('[data-key^="refresh:"]')].every(btn => btn.disabled)`), true);
  assert.equal(queryCounts.get('test'), manualQueriesBefore.test + 1);
  assert.equal(queryCounts.get('idle'), manualQueriesBefore.idle + 1);
  releaseResponses('test', 'idle');
  await until(async () => {
    const s = await state();
    return !s.refreshing && utilOf(s, 'smoke-gpu') === 78 && utilOf(s, 'smoke-idle') === 78;
  }, 'manual full refresh completes');
  const afterManual = await state();
  assert.equal(statusOf(afterManual, 'smoke-gpu').kind, 'online');
  assert.equal(statusOf(afterManual, 'smoke-idle').kind, 'online');
  assert.ok(updatedOf(afterManual, 'smoke-gpu') > beforeManualUpdated.test);
  assert.ok(updatedOf(afterManual, 'smoke-idle') > beforeManualUpdated.idle);
  assert.equal(await run(`document.getElementById('refresh').disabled`), false);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), false);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');
  assert.ok(tooltipHistory.slice(manualTooltipMark).every(t => t === 'GPU Monitor · 2/2 台在线 · 10 GPU'), 'manual loading keeps tooltip counts stable');

  // ---- Manual single-server refresh ----
  await pause(15);
  const beforeSingle = await state();
  const beforeSingleUpdated = updatedOf(beforeSingle, 'smoke-gpu');
  const beforeSingleIdleUtil = utilOf(beforeSingle, 'smoke-idle');
  const singleQueriesBefore = { test: queryCounts.get('test') || 0, idle: queryCounts.get('idle') || 0 };
  holdResponses('test');
  utilization = 81;
  await run(`document.querySelector('[data-key="refresh:smoke-gpu"]').click()`);
  await waitHeld('test');
  await until(async () => (await state()).refreshing, 'manual single refresh enters visible state');
  const duringSingle = await state();
  assert.equal(statusOf(duringSingle, 'smoke-gpu').kind, 'loading');
  assert.equal(statusOf(duringSingle, 'smoke-idle').kind, 'online');
  assert.equal(statusOf(duringSingle, 'smoke-gpu').gpus.length, 8);
  assert.equal(utilOf(duringSingle, 'smoke-gpu'), 78);
  assert.equal(await run(`document.querySelector('[data-key="refresh:smoke-gpu"]').disabled`), true);
  assert.equal(await run(`document.querySelector('[data-key="refresh:smoke-idle"]').disabled`), false);
  assert.equal(await run(`document.getElementById('refresh').disabled`), true);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), true);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');
  assert.equal(queryCounts.get('test'), singleQueriesBefore.test + 1);
  assert.equal(queryCounts.get('idle'), singleQueriesBefore.idle);
  releaseResponses('test');
  await until(async () => {
    const s = await state();
    return !s.refreshing && statusOf(s, 'smoke-gpu').kind === 'online' && utilOf(s, 'smoke-gpu') === 81;
  }, 'manual single refresh completes');
  const afterSingle = await state();
  assert.equal(utilOf(afterSingle, 'smoke-idle'), beforeSingleIdleUtil, 'single refresh does not alter other host');
  assert.equal(queryCounts.get('idle'), singleQueriesBefore.idle);
  assert.ok(updatedOf(afterSingle, 'smoke-gpu') > beforeSingleUpdated);
  assert.equal(await run(`document.querySelector('[data-key="refresh:smoke-gpu"]').disabled`), false);
  assert.equal(await run(`document.getElementById('refresh').disabled`), false);

  // ---- Manual refresh upgrades an in-flight silent refresh ----
  await pause(15);
  const beforeRaceAll = await state();
  const raceAllUtil = utilOf(beforeRaceAll, 'smoke-gpu');
  const raceAllQueries = { test: queryCounts.get('test') || 0, idle: queryCounts.get('idle') || 0 };
  holdResponses('test', 'idle');
  utilization = 84;
  await run('window.__stateTrace.length = 0');
  triggerAutoRefresh();
  await waitHeld('test');
  await waitHeld('idle');
  let raceState = await state();
  assert.equal(raceState.refreshing, false, 'in-flight silent refresh is invisible before manual click');
  assert.equal(await run(`document.getElementById('refresh').disabled`), false);
  await run(`document.getElementById('refresh').click()`);
  await until(async () => (await state()).refreshing, 'manual full refresh upgrades silent refresh');
  raceState = await state();
  assert.equal(statusOf(raceState, 'smoke-gpu').kind, 'loading');
  assert.equal(statusOf(raceState, 'smoke-idle').kind, 'loading');
  assert.equal(utilOf(raceState, 'smoke-gpu'), raceAllUtil);
  assert.equal(queryCounts.get('test'), raceAllQueries.test + 1, 'upgrade reuses in-flight test request');
  assert.equal(queryCounts.get('idle'), raceAllQueries.idle + 1, 'upgrade reuses in-flight idle request');
  assert.equal(heldCount('test'), 1);
  assert.equal(heldCount('idle'), 1);
  assert.equal(await run(`document.getElementById('refresh').disabled`), true);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), true);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');
  releaseResponses('test', 'idle');
  await until(async () => {
    const s = await state();
    return !s.refreshing && utilOf(s, 'smoke-gpu') === 84 && utilOf(s, 'smoke-idle') === 84;
  }, 'upgraded silent refresh completes');
  assert.equal(queryCounts.get('test'), raceAllQueries.test + 1, 'manual upgrade does not duplicate test query');
  assert.equal(queryCounts.get('idle'), raceAllQueries.idle + 1, 'manual upgrade does not duplicate idle query');
  assert.equal(await run(`document.getElementById('refresh').disabled`), false);
  const raceAllTrace = await run('window.__stateTrace');
  assert.ok(raceAllTrace.some(e => e.refreshing && e.kinds['smoke-gpu'] === 'loading' && e.kinds['smoke-idle'] === 'loading'), 'upgrade emits visible loading state');
  assert.equal(raceAllTrace.some(e => !e.refreshing && Object.values(e.kinds).includes('loading')), false, 'invisible refresh never emits loading');

  await pause(15);
  const beforeRaceSingle = await state();
  const raceSingleUtil = utilOf(beforeRaceSingle, 'smoke-gpu');
  const raceSingleQueries = { test: queryCounts.get('test') || 0, idle: queryCounts.get('idle') || 0 };
  holdResponses('test', 'idle');
  utilization = 87;
  triggerAutoRefresh();
  await waitHeld('test');
  await waitHeld('idle');
  await run(`document.querySelector('[data-key="refresh:smoke-gpu"]').click()`);
  await until(async () => {
    const s = await state();
    return s.refreshing && statusOf(s, 'smoke-gpu').kind === 'loading';
  }, 'manual single refresh upgrades silent target');
  const raceSingle = await state();
  assert.equal(statusOf(raceSingle, 'smoke-idle').kind, 'online', 'single upgrade keeps other server visually stable');
  assert.equal(statusOf(raceSingle, 'smoke-gpu').gpus.length, 8);
  assert.equal(utilOf(raceSingle, 'smoke-gpu'), raceSingleUtil);
  assert.equal(queryCounts.get('test'), raceSingleQueries.test + 1);
  assert.equal(queryCounts.get('idle'), raceSingleQueries.idle + 1);
  assert.equal(heldCount('test'), 1);
  assert.equal(heldCount('idle'), 1);
  assert.equal(await run(`document.getElementById('refresh').disabled`), true);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), true);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');
  releaseResponses('test');
  await until(async () => {
    const s = await state();
    return !s.refreshing && utilOf(s, 'smoke-gpu') === 87;
  }, 'upgraded single refresh completes while other silent refresh remains pending');
  let afterRaceSingle = await state();
  assert.equal(statusOf(afterRaceSingle, 'smoke-idle').kind, 'online');
  assert.equal(heldCount('idle'), 1, 'unrelated silent request stays pending');
  assert.equal(queryCounts.get('idle'), raceSingleQueries.idle + 1);
  releaseResponses('idle');
  await until(async () => utilOf(await state(), 'smoke-idle') === 87, 'background silent request completes');
  afterRaceSingle = await state();
  assert.equal(afterRaceSingle.refreshing, false);
  assert.equal(statusOf(afterRaceSingle, 'smoke-gpu').kind, 'online');
  assert.equal(statusOf(afterRaceSingle, 'smoke-idle').kind, 'online');
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/2 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/2 台在线 · 10 GPU');

  await run(`document.getElementById('settings-open').click()`);
  assert.equal(await run(`document.querySelectorAll('#settings-servers input').length`), 2);
  const override = process.platform === 'linux' ? 'keyring' : 'key';
  await run(`document.querySelectorAll('#settings-servers input')[1].checked = false;
    document.querySelectorAll('#settings-servers select')[1].value = '${override}';
    document.getElementById('settings-form').requestSubmit()`);
  await until(async () => (await state()).statuses.length === 1 && !await run(`document.getElementById('settings-dialog').open`), 'settings checkbox excludes host');
  assert.deepEqual((await state()).settings.excludedServers, ['smoke-idle']);
  assert.deepEqual((await state()).settings.authMethods, { 'smoke-idle': override });
  assert.equal((await state()).hosts[1].authMethod, override);
  await run(`document.getElementById('settings-open').click()`);
  assert.equal(await run(`document.querySelectorAll('#settings-servers input')[1].checked`), false, 'excluded hosts remain visible in settings');
  await pause(150);
  fs.writeFileSync(path.join(artifacts, 'settings.png'), (await win.webContents.capturePage()).toPNG());
  assert.equal(await run(`document.querySelectorAll('#settings-servers select')[1].value`), override);
  await run(`document.querySelectorAll('#settings-servers select')[1].value = '';
    document.getElementById('select-all').click(); document.getElementById('settings-form').requestSubmit()`);
  await until(async () => (await state()).statuses.length === 2 && !await run(`document.getElementById('settings-dialog').open`), 'select all restores hosts');
  await run(`document.getElementById('collapse-all').click()`);
  assert.equal(await run(`[...document.querySelectorAll('details.server')].every(el => !el.open)`), true);
  await run(`document.querySelectorAll('.server-row').forEach(row => row.click())`);
  assert.equal(await run(`[...document.querySelectorAll('details.gpu')].every(el => !el.open)`), true);

  await assert.rejects(() => run(`window.monitor.saveSettings({refreshInterval: 0, connectionTimeout: 8, servers: [], excludedServers: []})`));
  assert.deepEqual((await state()).settings.authMethods, {});
  await assert.rejects(() => run(`window.monitor.saveSettings({refreshInterval: 5, connectionTimeout: 8, servers: [], excludedServers: [], authMethods: {bad: 'invalid'}})`));
  await run(`window.monitor.saveSettings({refreshInterval: 5, connectionTimeout: 3, servers: [], excludedServers: []})`);
  assert.equal(JSON.parse(fs.readFileSync(path.join(temp, 'data', 'settings.json'))).refreshInterval, 5);
  const settingsFile = path.join(temp, 'data', 'settings.json');
  const savedSettings = (await state()).settings;
  const beforeReload = queries;
  await pause(1250);
  assert.equal(queries, beforeReload, 'saving in the UI does not cause a second refresh');
  await run('window.__stateTrace.length = 0');
  holdResponses('test');
  utilization = 91;
  fs.writeFileSync(settingsFile, JSON.stringify({
    ...savedSettings, refreshInterval: 45, excludedServers: ['smoke-idle'],
  }));
  await waitHeld('test');
  const reloaded = await state();
  assert.deepEqual(reloaded.statuses.map(server => server.config.host), ['smoke-gpu']);
  assert.equal(reloaded.statuses[0].kind, 'online');
  assert.equal(reloaded.refreshing, false);
  assert.equal(timerDelay, 45000);
  assert.equal(queries, beforeReload + 1);
  assert.equal(await run("document.getElementById('overview').textContent"), '1/1 台在线 · 8 GPU');
  assert.equal(tooltip, 'GPU Monitor · 1/1 台在线 · 8 GPU');
  releaseResponses('test');
  await until(async () => utilOf(await state(), 'smoke-gpu') === 91, 'external settings trigger collection');
  fs.writeFileSync(settingsFile, '{');
  await pause(1250);
  assert.deepEqual((await state()).settings, reloaded.settings, 'incomplete write keeps last valid settings');
  assert.equal(queries, beforeReload + 1);
  fs.writeFileSync(settingsFile + '.tmp', JSON.stringify(savedSettings));
  fs.renameSync(settingsFile + '.tmp', settingsFile);
  await until(async () => utilOf(await state(), 'smoke-idle') === 91, 'atomic settings replacement restores host');
  assert.equal(timerDelay, 5000);
  assert.ok(await run("window.__stateTrace.every(event => !event.refreshing && !event.refreshDisabled && !event.refreshSpinning && event.kinds['smoke-gpu'] === 'online')"));
  console.log('PASS: silent settings.json reload, exclusion, timer change, invalid write and atomic recovery.');
  await run(`document.getElementById('search').value = 'not-found'; document.getElementById('search').dispatchEvent(new Event('input'))`);
  assert.match(await run(`document.getElementById('servers').textContent`), /没有匹配/);
  await run(`document.getElementById('search').value = ''; document.getElementById('search').dispatchEvent(new Event('input'))`);

  const captures = [{ width: 1080, height: 760 }, { width: 580, height: 620 }];
  for (const size of captures) {
    win.setSize(size.width, size.height);
    await pause(100);
    assert.equal(await run('document.documentElement.scrollWidth <= innerWidth'), true, 'no horizontal overflow');
    fs.writeFileSync(path.join(artifacts, `desktop-${size.width}.png`), (await win.webContents.capturePage()).toPNG());
  }
  let hiddenOnMinimize = false;
  const recordHide = () => { hiddenOnMinimize = true; };
  win.on('hide', recordHide);
  win.minimize();
  await until(() => win.isMinimized() || hiddenOnMinimize, 'native window minimization');
  win.removeListener('hide', recordHide);
  assert.equal(hiddenOnMinimize, false, 'minimize keeps the window in the taskbar instead of hiding it');
  assert.equal(win.isMinimized(), true);
  await pause(20);
  const before = queries;
  const pollUpdatedBefore = updatedOf(await state(), 'smoke-gpu');
  await run('window.__stateTrace.length = 0');
  triggerAutoRefresh();
  await until(() => queries > before, 'background polling while minimized');
  await until(async () => updatedOf(await state(), 'smoke-gpu') > pollUpdatedBefore, 'background poll completed');
  assert.equal((await state()).refreshing, false, 'background polling stays silent');
  const pollTrace = await run('window.__stateTrace');
  assert.ok(pollTrace.length > 0 && pollTrace.every(e => !e.refreshing
    && e.kinds['smoke-gpu'] === 'online' && e.kinds['smoke-idle'] === 'online'), 'background polling never shows loading');
  menuItem('打开主窗口').click();
  await until(() => win.isVisible() && !win.isMinimized(), 'tray restores the natively minimized window');
  win.close();
  await until(() => !win.isVisible(), 'close hides the window in the tray');
  assert.equal(win.isDestroyed(), false, 'close preserves the monitoring window');
  const beforeOpen = queries;
  const activeArea = screen.getPrimaryDisplay().workArea;
  const trayAnchor = { x: activeArea.x + activeArea.width - 30, y: activeArea.y + 8, width: 24, height: 24 };
  trayIcon.emit('click', {}, trayAnchor, { x: trayAnchor.x, y: trayAnchor.y });
  await until(() => quick.isVisible(), 'single tray click opens quick view');
  assert.equal(win.isVisible(), false, 'quick view does not restore the main window');
  assert.equal(queries, beforeOpen, 'opening quick view does not start another poll');
  assert.equal(await runQuick(`document.querySelectorAll('.quick-gpu').length`), 10);
  assert.equal(await runQuick(`document.getElementById('settings-dialog')`), null, 'settings belong to main window');
  const bounds = quick.getBounds(), area = screen.getDisplayMatching(quick.getBounds()).workArea;
  assert.ok(bounds.x >= area.x && bounds.y >= area.y && bounds.x + bounds.width <= area.x + area.width && bounds.y + bounds.height <= area.y + area.height);
  if (process.platform === 'linux') {
    assert.equal(trayBoundsCalls, 0, 'Linux tray does not call unsupported getBounds');
    assert.ok(bounds.x >= area.x + area.width / 2, 'Linux quick view uses the click event bounds');
  }
  utilization = 43;
  await runQuick(`document.getElementById('quick-refresh').click()`);
  await until(async () => !(await state()).refreshing && (await state()).statuses[0].gpus[0].utilizationPct === 43, 'quick view refresh updates shared data');
  assert.equal(await runQuick(`document.querySelector('.quick-secondary').textContent`), '43%');
  assert.equal(await run(`document.querySelector('.util').textContent`), 'util 43%', 'hidden main window receives the same update');
  await pause(150);
  fs.writeFileSync(path.join(artifacts, 'tray-window.png'), (await quick.webContents.capturePage()).toPNG());
  quick.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
  quick.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  await until(() => !quick.isVisible(), 'Escape dismisses quick view');
  trayIcon.emit('click');
  await until(() => quick.isVisible(), 'reopen quick view');
  await runQuick(`document.getElementById('close-tray').click()`);
  await until(() => !quick.isVisible(), 'quick view close button hides it');
  trayIcon.emit('click');
  await until(() => quick.isVisible(), 'quick view available after close');
  win.show(); win.focus();
  await until(() => !quick.isVisible(), 'quick view dismisses on focus loss');
  await run('window.monitor.hide()');
  trayIcon.emit('click');
  await until(() => quick.isVisible(), 'quick view reopens independently');
  await runQuick(`document.getElementById('open-settings').click()`);
  await until(async () => win.isVisible() && !quick.isVisible() && await run(`document.getElementById('settings-dialog').open`), 'quick view settings open in main window');
  await run(`document.querySelector('[data-close="settings-dialog"]').click(); window.monitor.hide()`);
  trayIcon.emit('click');
  await until(() => quick.isVisible(), 'reopen before switching to main');
  await runQuick(`document.getElementById('open-main').click()`);
  await until(() => win.isVisible() && !win.isMinimized() && !quick.isVisible(), 'quick view opens main window');
  quick.close();
  assert.equal(quick.isDestroyed(), false, 'closing quick view preserves its window');
  await run('window.monitor.hide()');
  menuItem('快速查看').click();
  await until(() => quick.isVisible() && !win.isVisible(), 'tray menu opens quick view');
  await runQuick('window.monitor.hideTray()');
  await until(() => !quick.isVisible(), 'quick view closes from tray menu path');
  trayIcon.emit('double-click');
  await until(() => win.isVisible() && !quick.isVisible(), 'tray double click restores main window');
  menuItem('打开主窗口').click();
  await until(() => win.isVisible() && !win.isMinimized(), 'tray restores minimized window');
  win.close();
  await until(() => !win.isVisible(), 'close hides window');
  assert.equal(win.isDestroyed(), false);
  menuItem('打开主窗口').click();
  await until(() => win.isVisible(), 'tray restores closed window');
  const previous = queries;
  menuItem('立即刷新').click();
  await until(() => queries > previous, 'tray refresh action');
  await until(async () => !(await state()).refreshing, 'tray manual refresh completed');

  // ---- SSH config watch uses silent refresh and only loads newly added hosts ----
  await pause(15);
  const beforeConfig = await state();
  const beforeConfigUpdated = updatedOf(beforeConfig, 'smoke-gpu');
  const beforeConfigUtil = utilOf(beforeConfig, 'smoke-gpu');
  holdResponses('test', 'idle');
  utilization = 89;
  await run('window.__stateTrace.length = 0');
  const configFile = path.join(temp, '.ssh', 'config');
  fs.writeFileSync(configFile, `${fs.readFileSync(configFile, 'utf8')}Host smoke-new\n  HostName 127.0.0.1\n  Port ${server.address().port}\n  User newhost\n  PreferredAuthentications password\n`);
  await until(async () => (await state()).statuses.length === 3, 'SSH config change detected');
  await waitHeld('test');
  await waitHeld('idle');
  await until(async () => statusOf(await state(), 'smoke-new')?.kind === 'needs-auth', 'new config host resolved');
  const duringConfig = await state();
  assert.equal(duringConfig.refreshing, false, 'config watch refresh stays silent');
  assert.equal(statusOf(duringConfig, 'smoke-gpu').kind, 'online');
  assert.equal(statusOf(duringConfig, 'smoke-idle').kind, 'online');
  assert.equal(utilOf(duringConfig, 'smoke-gpu'), beforeConfigUtil, 'config watch keeps existing GPU data while fetching');
  assert.equal(updatedOf(duringConfig, 'smoke-gpu'), beforeConfigUpdated, 'config watch keeps existing lastUpdated while fetching');
  assert.equal(statusOf(duringConfig, 'smoke-new').kind, 'needs-auth');
  assert.equal(await run(`document.getElementById('refresh').disabled`), false);
  assert.equal(await run(`document.getElementById('refresh').classList.contains('refreshing')`), false);
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/3 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/3 台在线 · 10 GPU');
  const configTrace = await run('window.__stateTrace');
  assert.ok(configTrace.some(e => e.refreshing === false
    && e.kinds['smoke-gpu'] === 'online' && e.kinds['smoke-idle'] === 'online'
    && e.kinds['smoke-new'] === 'loading'), 'new config host starts in loading state');
  assert.ok(configTrace.every(e => e.refreshing === false
    && e.kinds['smoke-gpu'] === 'online' && e.kinds['smoke-idle'] === 'online'), 'config watch never puts existing hosts into loading');
  releaseResponses('test', 'idle');
  await until(async () => utilOf(await state(), 'smoke-gpu') === 89 && utilOf(await state(), 'smoke-idle') === 89, 'config watch refresh completes');
  assert.equal((await state()).refreshing, false);
  assert.equal(statusOf(await state(), 'smoke-new').kind, 'needs-auth');
  assert.equal(await run(`document.getElementById('overview').textContent`), '2/3 台在线 · 10 GPU');
  assert.equal(tooltip, 'GPU Monitor · 2/3 台在线 · 10 GPU');

  await run(`document.querySelector('.server-row').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`);
  await until(() => !!popup, 'native server context menu');
  assert.equal(popup.items[0].label, '刷新此服务器');
  popup.items[2].click(); popup.closePopup();
  await until(async () => (await state()).statuses[0].kind === 'needs-auth', 'context menu clears password');
  assert.equal((await state()).statuses[0].kind, 'needs-auth');
  assert.equal(fs.readdirSync(path.join(temp, 'data', 'secrets')).length, 1);
  await run(`window.monitor.savePassword('smoke-gpu', 'wrong-password')`);
  assert.equal((await state()).statuses[0].kind, 'error');
  assert.equal(fs.readdirSync(path.join(temp, 'data', 'secrets')).length, 1, 'rejected password deleted');
  assert.deepEqual(errors, []);
  console.log('PASS: distinct main/quick-view windows, tray placement, silent/manual/racing refresh, focus/Escape dismissal, shared data and polling, main/settings handoff, compact tree, server controls, encrypted passwords and tray lifecycle.');
  for (const client of clients) { client.end(); }
  server.close();
  menuItem('退出').click();
})().catch(e => { console.error(e); for (const client of clients) { client.end?.(); } server.close(); app.exit(1); });
