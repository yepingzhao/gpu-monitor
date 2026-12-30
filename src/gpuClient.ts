import { execFile, spawn } from 'child_process';
import { homedir } from 'os';
import { join } from 'path';
import { authMethod } from './auth';
import { Client } from 'ssh2';
import { SshHostConfig, GpuInfo, ProcessInfo, FetchResult } from './types';

export interface SecretStore {
  get(key: string): PromiseLike<string | undefined>;
  delete(key: string): PromiseLike<void>;
}

// ---------------------------------------------------------------------------
// Remote command
// ---------------------------------------------------------------------------

const GPU_INFO_QUERY = [
  "nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu",
  "  --format=csv,noheader,nounits",
].join('');
const MARKER_PREFIX = '__GPU_MONITOR__';
const NO_NVIDIA_SMI_MARKER = `${MARKER_PREFIX}NO_NVIDIA_SMI__`;
const FIRST_QUERY_RC_PREFIX = `${MARKER_PREFIX}FIRST_QUERY_RC__=`;
const GPU_BEGIN_MARKER = `${MARKER_PREFIX}GPU_BEGIN__`;
const GPU_END_MARKER = `${MARKER_PREFIX}GPU_END__`;
const PROCS_BEGIN_MARKER = `${MARKER_PREFIX}PROCS_BEGIN__`;
const PROCS_END_MARKER = `${MARKER_PREFIX}PROCS_END__`;
const UUIDS_BEGIN_MARKER = `${MARKER_PREFIX}UUIDS_BEGIN__`;
const UUIDS_END_MARKER = `${MARKER_PREFIX}UUIDS_END__`;

/**
 * POSIX shell one-liner that records remote nvidia-smi state behind explicit
 * markers and always exits 0. A non-zero SSH exit can therefore only mean SSH
 * failed.
 *
 * GPU output:       index, name, util%, mem_used MiB, mem_total MiB, temp °C
 * Process output:   pid, process_name, used_memory (MiB), gpu_uuid
 * UUID map output:  index, uuid
 *
 * Keep this script free of single quotes and doubled backslashes: it is passed
 * through the remote login shell inside single quotes, and fish interprets
 * \' and \\ inside single quotes differently from POSIX shells and csh/tcsh.
 */
const REMOTE_SCRIPT = [
  `command -v nvidia-smi >/dev/null 2>&1 || { printf "${NO_NVIDIA_SMI_MARKER}\\n"; exit 0; };`,
  `gpu_rc=0; gpu_out=$(${GPU_INFO_QUERY} 2>&1) || gpu_rc=$?;`,
  `printf "${FIRST_QUERY_RC_PREFIX}%s\\n" "$gpu_rc";`,
  `printf "${GPU_BEGIN_MARKER}\\n%s\\n${GPU_END_MARKER}\\n" "$gpu_out";`,
  `if [ "$gpu_rc" -ne 0 ]; then exit 0; fi;`,
  `printf "${PROCS_BEGIN_MARKER}\\n";`,
  "nvidia-smi --query-compute-apps=pid,process_name,used_memory,gpu_uuid --format=csv,noheader,nounits 2>/dev/null || true;",
  `printf "\\n${PROCS_END_MARKER}\\n";`,
  `printf "${UUIDS_BEGIN_MARKER}\\n";`,
  "nvidia-smi --query-gpu=index,uuid --format=csv,noheader 2>/dev/null || true;",
  `printf "\\n${UUIDS_END_MARKER}\\n";`,
  "exit 0",
].join(' ');

/**
 * Invoke the script through POSIX sh so remote login shells such as fish and
 * csh/tcsh never parse the script syntax directly.
 */
export const REMOTE_CMD = `sh -c '${REMOTE_SCRIPT}'`;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function fetchGpuInfo(
  config: SshHostConfig,
  secrets: SecretStore,
  timeout = 8
): Promise<FetchResult> {
  const method = authMethod(config);
  if (method === 'password') { return fetchWithPassword(config, secrets, timeout); }
  if (method === 'keyring') { return fetchWithKeyring(config, timeout); }
  return fetchWithOpenSsh(config, timeout);
}

// Linux Secret Service entries are owned by the user. Never import, cache or
// clear them through the application's independent password store.
function fetchWithKeyring(config: SshHostConfig, timeout: number): Promise<FetchResult> {
  if (process.platform !== 'linux') {
    return Promise.resolve({ gpus: [], error: 'System keyring login requires Linux' });
  }
  return new Promise(resolve => {
    execFile('secret-tool', ['lookup', 'service', 'ssh', 'host', config.host],
      { timeout: timeout * 1000, maxBuffer: 16 * 1024, encoding: 'buffer' },
      (error, password) => {
        // Do not propagate lookup output or exceptions containing secret data.
        if (error || !password.length || password.indexOf('\n') === 0) {
          password.fill(0);
          const message = error?.code === 'ENOENT' ? 'Install secret-tool (libsecret-tools)'
            : error?.killed ? 'Keyring lookup timed out'
            : 'Cannot read SSH password. Check the keyring entry and unlock the keyring.';
          resolve({ gpus: [], error: message });
          return;
        }
        resolve(fetchWithOpenSsh(config, timeout, password));
      });
  });
}

// Use the SSH alias so OpenSSH applies the user's host, port and multiplexing options.
function fetchWithOpenSsh(config: SshHostConfig, timeout: number, password?: Buffer): Promise<FetchResult> {
  return new Promise((resolve) => {
    const args = password ? [
      '-d', '0', 'ssh', '-n', '-T',
      '-o', 'BatchMode=no',
      '-o', 'PreferredAuthentications=password',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'PasswordAuthentication=yes',
      '-o', 'NumberOfPasswordPrompts=1',
      '-o', 'StrictHostKeyChecking=yes',
    ] : [
      '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=accept-new',
    ];
    if (config.authMethod === 'key') {
      args.push('-o', 'PreferredAuthentications=publickey', '-o', 'PubkeyAuthentication=yes');
    }
    args.push(
      '-o', `ConnectTimeout=${timeout}`,
      '-o', 'LogLevel=ERROR',
      '-o', 'ClearAllForwardings=yes',
      '--', config.host, REMOTE_CMD,
    );

    // Desktop launchers may omit ~/.local/bin. Keep the user's PATH precedence.
    const env = password ? {
      ...process.env,
      PATH: `${process.env.PATH || '/usr/bin:/bin'}:${join(homedir(), '.local', 'bin')}`,
      SSH_ASKPASS_REQUIRE: 'never',
    } : undefined;
    const child = spawn(password ? 'sshpass' : 'ssh', args, { windowsHide: true, env });
    if (password) {
      // Only sshpass reads the pipe. ssh -n prevents stdin reaching the remote command.
      // The pipe can close early when reusing a master or when sshpass is missing.
      child.stdin.on('error', () => password.fill(0));
      child.stdin.write(password, () => password.fill(0));
      child.stdin.end('\n');
    }

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      child.kill();
      resolve({ gpus: [], error: `Timeout (${timeout}s)` });
    }, (timeout + 6) * 1000);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (password && code !== 0) {
        if (code === 5 || /permission denied/i.test(stderr)) {
          resolve({ gpus: [], error: 'Password rejected. Check the SSH keyring entry.' });
          return;
        }
        if (code === 6 || code === 7 || /host key verification|host identification has changed/i.test(stderr)) {
          resolve({ gpus: [], error: 'Verify the SSH host key in a terminal first.' });
          return;
        }
      }
      resolve(parseRemoteResult(stdout, stderr, code));
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      const message = password && err.code === 'ENOENT'
        ? 'Install sshpass on PATH or in ~/.local/bin' : `spawn failed: ${err.message}`;
      resolve({ gpus: [], error: message });
    });
  });
}

// ---------------------------------------------------------------------------
// Password-based: use ssh2 library and the caller's secret storage
// ---------------------------------------------------------------------------

async function fetchWithPassword(
  config: SshHostConfig,
  secrets: SecretStore,
  timeout = 8
): Promise<FetchResult> {
  const secretKey = `gpu-monitor.pwd.${config.host}`;
  const password = await secrets.get(secretKey);

  // No stored password: wait for an explicit user action in the host application.
  if (!password) {
    return { gpus: [], needsAuth: true };
  }

  return new Promise((resolve) => {
    const conn = new Client();

    const timer = setTimeout(() => {
      conn.destroy();
      resolve({ gpus: [], error: `Timeout (${timeout}s)` });
    }, (timeout + 6) * 1000);

    conn.on('ready', () => {
      conn.exec(REMOTE_CMD, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          conn.end();
          resolve({ gpus: [], error: err.message });
          return;
        }

        let stdout = '';
        let stderr = '';
        let exitCode: number | null = null;

        stream.on('data', (d: Buffer) => { stdout += d.toString(); });
        stream.stderr.on('data', (d: Buffer) => { stderr += d.toString(); });
        stream.on('exit', (code: number | null) => { exitCode = code; });

        stream.on('close', () => {
          clearTimeout(timer);
          conn.end();
          resolve(parseRemoteResult(stdout, stderr, exitCode));
        });
      });
    });

    conn.on('error', async (err) => {
      clearTimeout(timer);
      // Clear stored password if authentication failed
      if (err.message.toLowerCase().includes('auth')) {
        await secrets.delete(secretKey);
      }
      resolve({ gpus: [], error: err.message });
    });

    conn.connect({
      host: config.hostname,
      port: config.port,
      username: config.user,
      password,
      readyTimeout: timeout * 1000,
    });
  });
}

// ---------------------------------------------------------------------------
// Output parser
// ---------------------------------------------------------------------------

export function parseRemoteResult(stdout: string, stderr: string, exitCode: number | null): FetchResult {
  const parsed = parseMarkedOutput(stdout);
  if (parsed) { return parsed; }

  if (exitCode !== null && exitCode !== 0) {
    return { gpus: [], error: prettifySSHError(stderr, exitCode) };
  }
  if (stderr.trim()) {
    return { gpus: [], error: prettifySSHError(stderr, exitCode ?? 1) };
  }
  return { gpus: [], error: 'Unexpected response from remote GPU command' };
}

function parseMarkedOutput(raw: string): FetchResult | undefined {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.includes(MARKER_PREFIX)) { return undefined; }

  const lines = normalized.split('\n');
  if (lines.some(line => line.trim() === NO_NVIDIA_SMI_MARKER)) {
    return { gpus: [], noGpu: true };
  }

  const rcLine = lines.find(line => line.trim().startsWith(FIRST_QUERY_RC_PREFIX));
  if (!rcLine) { return undefined; }

  const firstQueryCode = Number.parseInt(rcLine.trim().slice(FIRST_QUERY_RC_PREFIX.length), 10);
  const gpuSection = extractMarkedSection(lines, GPU_BEGIN_MARKER, GPU_END_MARKER);
  if (Number.isNaN(firstQueryCode) || gpuSection === undefined) { return undefined; }

  if (firstQueryCode === 6 || firstQueryCode === 127 || /no devices were found/i.test(gpuSection)) {
    return { gpus: [], noGpu: true };
  }
  if (firstQueryCode !== 0) {
    return { gpus: [], error: prettifyNvidiaSmiError(gpuSection, firstQueryCode) };
  }

  const procsSection = extractMarkedSection(lines, PROCS_BEGIN_MARKER, PROCS_END_MARKER);
  const uuidSection = extractMarkedSection(lines, UUIDS_BEGIN_MARKER, UUIDS_END_MARKER);
  if (procsSection === undefined || uuidSection === undefined) { return undefined; }

  return { gpus: parseOutput(gpuSection, procsSection, uuidSection) };
}

function extractMarkedSection(lines: string[], begin: string, end: string): string | undefined {
  const start = lines.findIndex(line => line.trim() === begin);
  if (start === -1) { return undefined; }
  const stop = lines.findIndex((line, index) => index > start && line.trim() === end);
  if (stop === -1) { return undefined; }
  return lines.slice(start + 1, stop).join('\n');
}

function parseOutput(gpuSection: string, procsSection: string, uuidSection: string): GpuInfo[] {
  // ---- GPU rows ----
  const gpus: GpuInfo[] = [];
  for (const line of gpuSection.trim().split('\n')) {
    const parts = line.trim().split(',').map(s => s.trim());
    if (parts.length < 6) { continue; }
    const index = parseInt(parts[0], 10);
    if (isNaN(index)) { continue; }

    gpus.push({
      index,
      name: parts[1],
      utilizationPct: parseIntSafe(parts[2]),
      memUsedMiB: parseIntSafe(parts[3]),
      memTotalMiB: parseIntSafe(parts[4]),
      temperatureC: parseIntSafe(parts[5]),
      processes: [],
    });
  }

  // ---- UUID → GPU index map ----
  const uuidToIndex = new Map<string, number>();
  for (const line of uuidSection.trim().split('\n')) {
    const parts = line.trim().split(',').map(s => s.trim());
    if (parts.length >= 2) {
      uuidToIndex.set(parts[1], parseInt(parts[0], 10));
    }
  }

  // ---- Process rows ----
  for (const line of procsSection.trim().split('\n')) {
    const parts = line.trim().split(',').map(s => s.trim());
    if (parts.length < 4) { continue; }

    const pid = parseInt(parts[0], 10);
    if (isNaN(pid)) { continue; }

    const proc: ProcessInfo = {
      pid,
      processName: parts[1],
      memUsedMiB: parseIntSafe(parts[2].replace(/\s*MiB$/i, '')),
    };

    const gpuIdx = uuidToIndex.get(parts[3]);
    const gpu = gpus.find(g => g.index === gpuIdx);
    if (gpu) {
      gpu.processes.push(proc);
    }
  }

  return gpus;
}

function parseIntSafe(s: string): number {
  const n = parseInt(s, 10);
  return isNaN(n) ? 0 : n;
}

function prettifySSHError(stderr: string, code: number | null): string {
  const s = stderr.toLowerCase();
  if (s.includes('connection refused'))        { return 'Connection refused'; }
  if (s.includes('no route to host'))          { return 'Host unreachable'; }
  if (s.includes('network is unreachable'))    { return 'Network unreachable'; }
  if (s.includes('connection timed out'))      { return 'Connection timed out'; }
  if (s.includes('permission denied'))         { return 'Permission denied (check SSH key)'; }
  if (s.includes('host key verification'))     { return 'Host key mismatch'; }
  if (stderr.trim())                           { return stderr.trim().split('\n')[0]; }
  return `SSH exited with code ${code}`;
}

function prettifyNvidiaSmiError(output: string, code: number): string {
  const message = output.trim().replace(/\s+/g, ' ');
  return message ? `nvidia-smi: ${message}` : `nvidia-smi exited with code ${code}`;
}
