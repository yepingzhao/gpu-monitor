import { authMethod, configKey, isAuthMethods, withAuthMethods } from './auth';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as vscode from 'vscode';
import { parseSshConfig } from './sshConfigParser';
import { fetchGpuInfo, promptPassword } from './gpuMonitor';
import { GpuMonitorTreeProvider, ServerItem } from './gpuTreeProvider';
import { SettingsPanel } from './settingsPanel';
import { AuthMethods, SshHostConfig, ServerStatus } from './types';

interface ActiveHostRefresh {
  configKey: string;
  silent: boolean;
  promise: Promise<void>;
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export function activate(context: vscode.ExtensionContext) {
  const provider = new GpuMonitorTreeProvider();

  const treeView = vscode.window.createTreeView('gpuMonitor', {
    treeDataProvider: provider,
    showCollapseAll: true,
  });

  // ---- State ----
  let servers: SshHostConfig[] = [];
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  const activeRefreshes = new Map<string, ActiveHostRefresh>();

  // ---- Helpers ----

  function loadServers(): SshHostConfig[] {
    const cfg = vscode.workspace.getConfiguration('gpuMonitor');
    const included: string[] = cfg.get('servers') ?? [];
    const excluded: string[] = cfg.get('excludedServers') ?? [];

    const methods = cfg.get<AuthMethods>('authMethods') ?? {};
    let all = withAuthMethods(parseSshConfig(), isAuthMethods(methods) ? methods : {});

    if (included.length > 0) {
      all = all.filter(s => included.includes(s.host));
    } else {
      all = all.filter(s => !excluded.includes(s.host));
    }

    return all;
  }

  function showLoading(config: SshHostConfig) {
    const current = provider.getServerStatus(config.host);
    if (current?.kind === 'loading') { return; }
    provider.updateServer(current
      ? { ...current, config, kind: 'loading' }
      : { config, kind: 'loading', gpus: [] });
  }

  function refreshOne(config: SshHostConfig, silent = false): Promise<void> {
    const host = config.host;
    const hostConfigKey = configKey(config);
    const active = activeRefreshes.get(host);
    if (active && active.configKey === hostConfigKey) {
      if (!silent && active.silent) {
        active.silent = false;
        showLoading(config);
      }
      return active.promise;
    }
    if (active) { activeRefreshes.delete(host); }

    const current = provider.getServerStatus(host);
    if (!silent || !current || current.kind === 'idle') { showLoading(config); }

    const entry: ActiveHostRefresh = {
      configKey: hostConfigKey,
      silent,
      promise: Promise.resolve(),
    };
    activeRefreshes.set(host, entry);
    entry.promise = (async () => {
      let result;
      try {
        result = await fetchGpuInfo(config, context.secrets);
      } catch (e) {
        result = { gpus: [], error: String(e) };
      }

      if (activeRefreshes.get(host) !== entry || !provider.getServerStatus(host)) { return; }

      let kind: ServerStatus['kind'];
      if (result.needsAuth)  { kind = 'needs-auth'; }
      else if (result.error) { kind = 'error'; }
      else if (result.noGpu) { kind = 'no-gpu'; }
      else                   { kind = 'online'; }

      provider.updateServer({
        config,
        kind,
        gpus: result.gpus,
        error: result.error,
        lastUpdated: new Date(),
      });
    })().finally(() => {
      if (activeRefreshes.get(host) === entry) { activeRefreshes.delete(host); }
    });
    return entry.promise;
  }

  async function refreshAll(silent = false): Promise<void> {
    await Promise.all(servers.map(s => refreshOne(s, silent)));
  }

  function resetAutoRefresh() {
    if (refreshTimer) { clearInterval(refreshTimer); }
    const intervalMs =
      (vscode.workspace.getConfiguration('gpuMonitor').get<number>('refreshInterval') ?? 30) * 1000;
    refreshTimer = setInterval(() => { void refreshAll(true); }, intervalMs);
  }

  function reinitialize(silent = false) {
    const previous = new Map(provider.getStatuses().map(status => [status.config.host, status]));
    servers = loadServers();
    const configured = new Map(servers.map(config => [config.host, config]));
    for (const [host, active] of activeRefreshes) {
      const config = configured.get(host);
      if (!config || active.configKey !== configKey(config)) { activeRefreshes.delete(host); }
    }
    provider.setServers(servers.map((config): ServerStatus => {
      const existing = previous.get(config.host);
      if (existing) { return { ...existing, config, kind: silent ? existing.kind : 'loading' }; }
      return { config, kind: 'loading', gpus: [] };
    }));
    void refreshAll(silent);
    resetAutoRefresh();
  }

  // ---- Watch ~/.ssh/config for changes ----
  const sshConfigPath = path.join(os.homedir(), '.ssh', 'config');
  let debounce: ReturnType<typeof setTimeout> | undefined;

  let fsWatcher: fs.FSWatcher | undefined;
  try {
    fsWatcher = fs.watch(sshConfigPath, () => {
      if (debounce) { clearTimeout(debounce); }
      debounce = setTimeout(() => reinitialize(true), 600);
    });
  } catch {
    // SSH config doesn't exist yet — no-op
  }

  // ---- Boot ----
  reinitialize(false);

  // ---- Commands ----
  context.subscriptions.push(
    treeView,

    vscode.commands.registerCommand('gpuMonitor.refresh', () => {
      return refreshAll(false);
    }),

    vscode.commands.registerCommand('gpuMonitor.refreshServer', (item: ServerItem) => {
      if (item?.status?.config) {
        return refreshOne(item.status.config, false);
      }
    }),

    // Called when user clicks a needs-auth server row OR via right-click menu
    vscode.commands.registerCommand('gpuMonitor.connectWithPassword', async (item: ServerItem) => {
      if (!item?.status?.config || authMethod(item.status.config) !== 'password') { return; }
      const ok = await promptPassword(item.status.config, context.secrets);
      if (ok) {
        return refreshOne(item.status.config, false);
      }
    }),

    vscode.commands.registerCommand('gpuMonitor.clearPassword', async (item: ServerItem) => {
      if (!item?.status?.config || authMethod(item.status.config) !== 'password') { return; }
      const host = item.status.config.host;
      await context.secrets.delete(`gpu-monitor.pwd.${host}`);
      activeRefreshes.delete(host);
      // Reset server to needs-auth state
      provider.updateServer({ config: item.status.config, kind: 'needs-auth', gpus: [] });
      vscode.window.showInformationMessage(`GPU Monitor: Cleared saved password for "${host}".`);
    }),

    vscode.commands.registerCommand('gpuMonitor.openSettings', () => {
      SettingsPanel.createOrShow();
    }),

    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('gpuMonitor.servers') || e.affectsConfiguration('gpuMonitor.excludedServers')
        || e.affectsConfiguration('gpuMonitor.authMethods') || e.affectsConfiguration('gpuMonitor.connectionTimeout')) {
        reinitialize(false);
      } else if (e.affectsConfiguration('gpuMonitor.refreshInterval')) {
        resetAutoRefresh();
      }
    }),

    {
      dispose: () => {
        if (refreshTimer) { clearInterval(refreshTimer); }
        if (fsWatcher)    { fsWatcher.close(); }
        if (debounce)     { clearTimeout(debounce); }
      }
    }
  );
}

export function deactivate() { /* nothing */ }
