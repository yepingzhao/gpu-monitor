const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const unit = spawnSync(process.execPath, [path.join(__dirname, 'gpuClient.test.cjs')], { stdio: 'inherit' });
if (unit.error) {
  console.error(unit.error);
  process.exit(1);
}
if (unit.status !== 0) { process.exit(unit.status ?? 1); }

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-test-'));
const userArgs = process.argv.slice(2);
const electronArgs = [path.join(__dirname, 'smoke.cjs'), ...userArgs];
if (process.platform === 'linux' && process.env.WAYLAND_DISPLAY && process.env.DISPLAY
  && !userArgs.some(arg => arg.startsWith('--ozone-platform'))) {
  electronArgs.unshift('--ozone-platform=x11');
}
const child = spawn(require('electron'), electronArgs, {
  stdio: 'inherit', env: { ...process.env, GPU_MONITOR_TEST_HOME: temp },
});
child.on('error', error => { console.error(error); process.exitCode = 1; });
child.on('exit', code => {
  // Chromium releases its profile locks only after Electron has exited.
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  process.exitCode = code ?? 1;
});
