const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const { REMOTE_CMD, parseRemoteResult } = require('../build/src/gpuClient.js');

const WRAPPER_START = "sh -c '";
const WRAPPER_END = "'";
const MARKERS = [
  '__GPU_MONITOR__NO_NVIDIA_SMI__',
  '__GPU_MONITOR__FIRST_QUERY_RC__=',
  '__GPU_MONITOR__GPU_BEGIN__',
  '__GPU_MONITOR__GPU_END__',
  '__GPU_MONITOR__PROCS_BEGIN__',
  '__GPU_MONITOR__PROCS_END__',
  '__GPU_MONITOR__UUIDS_BEGIN__',
  '__GPU_MONITOR__UUIDS_END__',
];

const NORMAL_RESULT = {
  gpus: [
    {
      index: 0,
      name: 'NVIDIA A100-SXM4-80GB',
      utilizationPct: 37,
      memUsedMiB: 4096,
      memTotalMiB: 81920,
      temperatureC: 54,
      processes: [{ pid: 4242, processName: 'python', memUsedMiB: 8192 }],
    },
    {
      index: 1,
      name: 'NVIDIA A100-SXM4-80GB',
      utilizationPct: 12,
      memUsedMiB: 2048,
      memTotalMiB: 81920,
      temperatureC: 42,
      processes: [{ pid: 5151, processName: '/opt/bin/trainer', memUsedMiB: 1024 }],
    },
  ],
};

const NORMAL_STDOUT = [
  '__GPU_MONITOR__FIRST_QUERY_RC__=0',
  '__GPU_MONITOR__GPU_BEGIN__',
  '0, NVIDIA A100-SXM4-80GB, 37, 4096, 81920, 54',
  '1, NVIDIA A100-SXM4-80GB, 12, 2048, 81920, 42',
  '__GPU_MONITOR__GPU_END__',
  '__GPU_MONITOR__PROCS_BEGIN__',
  '4242, python, 8192, GPU-aaaa',
  '5151, /opt/bin/trainer, 1024, GPU-bbbb',
  '__GPU_MONITOR__PROCS_END__',
  '__GPU_MONITOR__UUIDS_BEGIN__',
  '0, GPU-aaaa',
  '1, GPU-bbbb',
  '__GPU_MONITOR__UUIDS_END__',
  '',
].join('\n');

const FAKE_NVIDIA_SMI = `#!/bin/sh
case "$FAKE_NVIDIA_MODE:$*" in
  normal:*--query-compute-apps*)
    printf "4242, python, 8192, GPU-aaaa\\n"
    printf "5151, /opt/bin/trainer, 1024, GPU-bbbb\\n"
    ;;
  normal:*--query-gpu=index,uuid*)
    printf "0, GPU-aaaa\\n"
    printf "1, GPU-bbbb\\n"
    ;;
  normal:*--query-gpu=index,name*)
    printf "0, NVIDIA A100-SXM4-80GB, 37, 4096, 81920, 54\\n"
    printf "1, NVIDIA A100-SXM4-80GB, 12, 2048, 81920, 42\\n"
    ;;
  no-devices:*--query-gpu=index,name*)
    printf "No devices were found\\n"
    exit 6
    ;;
  no-devices-zero:*--query-gpu=index,name*)
    printf "No devices were found\\n"
    exit 0
    ;;
  driver-error:*--query-gpu=index,name*)
    printf "NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.\\n" >&2
    exit 9
    ;;
  empty-failure:*--query-gpu=index,name*)
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
`;

function findOnPath(name) {
  if (process.platform === 'win32') { return undefined; }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) { continue; }
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) { return candidate; }
    } catch {}
  }
  return undefined;
}

function assertRemoteCommandShape() {
  assert.ok(REMOTE_CMD.startsWith(WRAPPER_START), 'remote command uses sh -c with single-quoted wrapper');
  assert.ok(REMOTE_CMD.endsWith(WRAPPER_END), 'remote command closes the single-quoted wrapper');
  assert.equal((REMOTE_CMD.match(/'/g) || []).length, 2, 'only the outer wrapper contains single quotes');

  const inner = REMOTE_CMD.slice(WRAPPER_START.length, -1);
  assert.ok(inner.length > 0);
  assert.equal(inner.includes("'"), false, 'inner script contains no single quotes');
  assert.equal(
    (inner.match(/\\/g) || []).length,
    (inner.match(/\\n/g) || []).length,
    'inner script contains only single \\n escapes, no doubled backslashes'
  );
  assert.equal(inner.includes('!'), false, 'inner script avoids csh/tcsh history expansion punctuation');
  for (const marker of MARKERS) {
    assert.ok(inner.includes(marker), `inner script preserves marker ${marker}`);
  }
  assert.match(inner, /command -v nvidia-smi/, 'checks for nvidia-smi before querying');
  assert.match(inner, /exit 0$/, 'always exits 0 after reporting remote state');
}

function createShellFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpu-monitor-shell-'));
  const shBin = path.join(root, 'shell-bin');
  const fakeBin = path.join(root, 'fake-nvidia-bin');
  const home = path.join(root, 'home');
  for (const dir of [shBin, fakeBin, home]) { fs.mkdirSync(dir, { recursive: true }); }

  const sh = fs.existsSync('/bin/sh') ? '/bin/sh' : findOnPath('sh');
  assert.ok(sh, 'POSIX sh must be available');
  fs.symlinkSync(sh, path.join(shBin, 'sh'));

  const fakeSmi = path.join(fakeBin, 'nvidia-smi');
  fs.writeFileSync(fakeSmi, FAKE_NVIDIA_SMI, { mode: 0o755 });
  fs.chmodSync(fakeSmi, 0o755);
  return { root, shBin, fakeBin, home };
}

function runThroughShell(shell, fixture, mode, useFakeSmi) {
  const pathDirs = useFakeSmi ? [fixture.fakeBin, fixture.shBin] : [fixture.shBin];
  const result = spawnSync(shell.path, ['-c', REMOTE_CMD], {
    cwd: fixture.home,
    env: {
      HOME: fixture.home,
      PATH: pathDirs.join(path.delimiter),
      LANG: 'C',
      LC_ALL: 'C',
      FAKE_NVIDIA_MODE: mode,
    },
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  assert.equal(result.error, undefined, `${shell.name} failed to start: ${result.error}`);
  assert.equal(result.status, 0, `${shell.name} exited ${result.status}: ${result.stderr}`);
  assert.equal(result.stderr, '', `${shell.name} wrote unexpected stderr: ${result.stderr}`);
  return result;
}

async function assertFetchUsesRemoteCommandUntouched(normalStdout) {
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  let captured;

  childProcess.spawn = (command, args, options) => {
    captured = { command, args, options };
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.write(normalStdout);
      child.emit('close', 0);
    });
    return child;
  };

  try {
    const { fetchGpuInfo } = require('../build/src/gpuClient.js');
    const config = { host: 'compat-host', hostname: '127.0.0.1', port: 22, user: 'test', usePassword: false };
    const secrets = { get: async () => undefined, delete: async () => {} };
    const result = await fetchGpuInfo(config, secrets, 3);

    assert.equal(captured.command, 'ssh');
    assert.equal(captured.args[captured.args.length - 1], REMOTE_CMD, 'ssh receives the exact REMOTE_CMD in one argument');
    assert.equal(captured.args[captured.args.length - 2], 'compat-host');
    assert.equal(captured.options.windowsHide, true);
    assert.deepEqual(result, NORMAL_RESULT);
  } finally {
    childProcess.spawn = originalSpawn;
  }
}

async function main() {
  assertRemoteCommandShape();

  const shells = ['sh', 'bash', 'zsh', 'fish', 'csh', 'tcsh', 'dash']
    .map(name => ({ name, path: findOnPath(name) }))
    .filter(shell => shell.path);
  if (process.platform !== 'win32' && fs.existsSync('/bin/sh') && !shells.some(shell => shell.name === 'sh')) {
    shells.unshift({ name: 'sh', path: '/bin/sh' });
  }

  let normalStdout = NORMAL_STDOUT;
  if (shells.length > 0) {
    const fixture = createShellFixture();
    try {
      const scenarios = [
        {
          name: 'normal GPU data',
          mode: 'normal',
          useFakeSmi: true,
          expected: NORMAL_RESULT,
          inspect: (stdout) => {
            assert.match(stdout, /__GPU_MONITOR__FIRST_QUERY_RC__=0\n/);
            assert.match(stdout, /__GPU_MONITOR__GPU_BEGIN__\n/);
            assert.match(stdout, /__GPU_MONITOR__PROCS_BEGIN__\n/);
            assert.match(stdout, /__GPU_MONITOR__UUIDS_BEGIN__\n/);
          },
        },
        {
          name: 'missing nvidia-smi',
          mode: 'normal',
          useFakeSmi: false,
          expected: { gpus: [], noGpu: true },
          inspect: (stdout) => {
            assert.equal(stdout, '__GPU_MONITOR__NO_NVIDIA_SMI__\n');
          },
        },
        {
          name: 'no devices (exit 6)',
          mode: 'no-devices',
          useFakeSmi: true,
          expected: { gpus: [], noGpu: true },
          inspect: (stdout) => {
            assert.match(stdout, /__GPU_MONITOR__FIRST_QUERY_RC__=6\n/);
            assert.match(stdout, /No devices were found/);
            assert.equal(stdout.includes('__GPU_MONITOR__PROCS_BEGIN__'), false);
          },
        },
        {
          name: 'no devices (exit 0 with message)',
          mode: 'no-devices-zero',
          useFakeSmi: true,
          expected: { gpus: [], noGpu: true },
          inspect: (stdout) => {
            assert.match(stdout, /__GPU_MONITOR__FIRST_QUERY_RC__=0\n/);
            assert.match(stdout, /No devices were found/);
          },
        },
        {
          name: 'nvidia-smi driver failure',
          mode: 'driver-error',
          useFakeSmi: true,
          expected: {
            gpus: [],
            error: 'nvidia-smi: NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.',
          },
          inspect: (stdout) => {
            assert.match(stdout, /__GPU_MONITOR__FIRST_QUERY_RC__=9\n/);
            assert.equal(stdout.includes('__GPU_MONITOR__PROCS_BEGIN__'), false);
          },
        },
        {
          name: 'nvidia-smi failure without output',
          mode: 'empty-failure',
          useFakeSmi: true,
          expected: { gpus: [], error: 'nvidia-smi exited with code 1' },
          inspect: (stdout) => {
            assert.match(stdout, /__GPU_MONITOR__FIRST_QUERY_RC__=1\n/);
          },
        },
      ];

      for (const scenario of scenarios) {
        let referenceStdout;
        for (const shell of shells) {
          const result = runThroughShell(shell, fixture, scenario.mode, scenario.useFakeSmi);
          if (referenceStdout === undefined) {
            referenceStdout = result.stdout;
          } else {
            assert.equal(
              result.stdout,
              referenceStdout,
              `${shell.name} produced different stdout for scenario: ${scenario.name}`
            );
          }
          scenario.inspect(result.stdout);
          const parsed = parseRemoteResult(result.stdout, result.stderr, result.status);
          assert.deepEqual(parsed, scenario.expected, `${shell.name} parsed wrong result for: ${scenario.name}`);
        }
        if (scenario.mode === 'normal' && normalStdout === NORMAL_STDOUT) { normalStdout = referenceStdout; }
      }
    } finally {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    }
  }

  assert.deepEqual(parseRemoteResult('', 'Connection refused', 255), {
    gpus: [],
    error: 'Connection refused',
  });
  await assertFetchUsesRemoteCommandUntouched(normalStdout);

  if (shells.length > 0) {
    console.log(`PASS: GPU remote command quoting and execution across ${shells.map(shell => shell.name).join(', ')}.`);
  } else {
    console.log('PASS: GPU remote command quoting and parser checks (no local POSIX shells available).');
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
