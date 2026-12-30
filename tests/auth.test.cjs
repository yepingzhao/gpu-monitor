const assert = require('node:assert/strict');
const { test } = require('node:test');
const cp = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { join } = require('node:path');
const { homedir } = require('node:os');
const { authMethod, configKey, isAuthMethods, withAuthMethods } = require('../out/auth');
const { fetchGpuInfo, REMOTE_CMD } = require('../out/gpuClient');

const host = { host: 'test-gpu', hostname: 'example.invalid', user: 'test', port: 2222, usePassword: false };
const keyring = { ...host, authMethod: 'keyring' };
const linux = { skip: process.platform !== 'linux' };

function fakeSsh(t, code = 0, stderr = '') {
  const calls = [];
  t.mock.method(cp, 'spawn', (file, args, options) => {
    const child = new EventEmitter();
    const call = { file, args, options, input: '' };
    calls.push(call);
    child.stdin = new PassThrough();
    child.stdin.on('data', data => { call.input += data.toString(); });
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    queueMicrotask(() => {
      if (!code) { child.stdout.end('__GPU_MONITOR__NO_NVIDIA_SMI__\n'); }
      child.stderr.end(stderr);
      child.emit('close', code);
    });
    return child;
  });
  return calls;
}

test('per-alias overrides preserve the old default and invalidate in-flight refreshes', () => {
  const passwordHost = { ...host, host: 'other', usePassword: true };
  const hosts = [host, passwordHost];
  assert.deepEqual(withAuthMethods(hosts, {}).map(authMethod), ['key', 'password']);
  const methods = { 'test-gpu': 'keyring', other: 'key' };
  assert.ok(isAuthMethods(methods));
  for (const invalid of [null, [], 'key', { bad: 'shell' }, { '': 'key' }]) {
    assert.equal(isAuthMethods(invalid), false);
  }
  const overridden = withAuthMethods(hosts, methods);
  assert.deepEqual(overridden.map(authMethod), ['keyring', 'key']);
  assert.notEqual(configKey(host), configKey(overridden[0]));
  assert.equal(authMethod(withAuthMethods([{ ...host, host: 'constructor' }], {})[0]), 'key');
  assert.equal(host.authMethod, undefined);
});

test('explicit key and saved-password modes override SSH config in either direction', async t => {
  const calls = fakeSsh(t);
  const secrets = { async get(key) { assert.equal(key, 'gpu-monitor.pwd.test-gpu'); } };
  assert.deepEqual(await fetchGpuInfo({ ...host, authMethod: 'password' }, secrets), { gpus: [], needsAuth: true });
  await fetchGpuInfo({ ...host, usePassword: true, authMethod: 'key' }, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'ssh');
  assert.ok(calls[0].args.includes('BatchMode=yes'));
  assert.ok(calls[0].args.includes('PreferredAuthentications=publickey'));
});

test('Linux keyring looks up the alias on each refresh and sends only pipe input', linux, async t => {
  const calls = fakeSsh(t);
  const value = '  test-$() 密码  ';
  const lookup = t.mock.method(cp, 'execFile', (file, args, options, callback) => {
    assert.equal(file, 'secret-tool');
    assert.deepEqual(args, ['lookup', 'service', 'ssh', 'host', host.host]);
    assert.equal(options.timeout, 3000);
    callback(null, Buffer.from(value));
  });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await fetchGpuInfo(keyring, {}, 3), { gpus: [], noGpu: true });
  }
  assert.equal(lookup.mock.callCount(), 2);
  assert.equal(calls.length, 2);
  const { file, args, options, input } = calls[0];
  assert.equal(file, 'sshpass');
  assert.deepEqual(args.slice(0, 3), ['-d', '0', 'ssh']);
  assert.deepEqual(args.slice(-2), [host.host, REMOTE_CMD]);
  for (const arg of ['-n', 'BatchMode=no', 'StrictHostKeyChecking=yes', 'PubkeyAuthentication=no',
    'PreferredAuthentications=password', 'ClearAllForwardings=yes', 'NumberOfPasswordPrompts=1']) {
    assert.ok(args.includes(arg), arg);
  }
  assert.ok(options.env.PATH.split(':').includes(join(homedir(), '.local', 'bin')));
  assert.ok(!JSON.stringify([args, options]).includes(value));
  assert.equal(input, value + '\n');
});

test('lookup failure never exposes output, launches SSH, or falls back to app passwords', linux, async t => {
  const calls = fakeSsh(t);
  let error;
  t.mock.method(cp, 'execFile', (_file, _args, _opts, callback) => {
    callback(error, Buffer.from(error ? 'private fixture' : ''));
  });
  for (const [failure, pattern] of [[null, /keyring entry/], [{ code: 'ENOENT' }, /libsecret-tools/],
    [{ killed: true }, /timed out/], [{ code: 1, message: 'private fixture' }, /keyring entry/]]) {
    error = failure;
    const result = await fetchGpuInfo(keyring, {});
    assert.match(result.error, pattern);
    assert.ok(!JSON.stringify(result).includes('private fixture'));
    assert.ok(!result.needsAuth);
  }
  assert.equal(calls.length, 0);
});

test('keyring rejection and unverified host keys have distinct errors', linux, async t => {
  t.mock.method(cp, 'execFile', (_f, _a, _o, cb) => cb(null, Buffer.from('fixture')));
  for (const [code, stderr, pattern] of [[5, '', /Password rejected/],
    [255, 'Permission denied (password).', /Password rejected/], [6, '', /host key/],
    [255, 'Host key verification failed.', /host key/]]) {
    fakeSsh(t, code, stderr);
    assert.match((await fetchGpuInfo(keyring, {})).error, pattern);
    cp.spawn.mock.restore();
  }
});
