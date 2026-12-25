import { afterEach, describe, expect, it, vi } from 'vitest';
import config from '../vite.config';

type Resolved = { build: { sourcemap: boolean }; server: { proxy: Record<string, string> } };
const resolve = (mode: string) => (config as unknown as (env: { mode: string; command: string }) => Resolved)({ mode, command: 'build' });

afterEach(() => vi.unstubAllEnvs());

describe('vite.config', () => {
  it('ships no source maps with the public static demo', () => {
    expect(resolve('demo').build.sourcemap).toBe(false);
    expect(resolve('production').build.sourcemap).toBe(true);
  });

  it('proxies to the port the middleware listens on: OVP_PORT before PORT', () => {
    vi.stubEnv('PORT', '3000');
    vi.stubEnv('OVP_PORT', '3100');
    expect(resolve('development').server.proxy).toEqual({ '/api': 'http://localhost:3100', '/auth/callback': 'http://localhost:3100' });
    vi.stubEnv('OVP_PORT', '');
    expect(resolve('development').server.proxy['/api']).toBe('http://localhost:3000');
  });
});
