import type { AuthMethod, AuthMethods, SshHostConfig } from './types';

// A missing override keeps the original PreferredAuthentications behavior.
export function authMethod(config: SshHostConfig): AuthMethod {
  return config.authMethod ?? (config.usePassword ? 'password' : 'key');
}

export function isAuthMethods(value: unknown): value is AuthMethods {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.entries(value).every(([host, method]) => host.length > 0
      && (method === 'key' || method === 'password' || method === 'keyring'));
}

export function withAuthMethods(hosts: SshHostConfig[], methods: AuthMethods): SshHostConfig[] {
  return hosts.map(config => Object.prototype.hasOwnProperty.call(methods, config.host)
    ? { ...config, authMethod: methods[config.host] } : config);
}

export function configKey(config: SshHostConfig): string {
  return JSON.stringify([
    config.host, config.hostname, config.user, config.port,
    config.identityFile ?? '', config.proxyJump ?? '', config.usePassword, config.authMethod,
  ]);
}
