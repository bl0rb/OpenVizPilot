import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/** Geordnetes Beenden (src/index.ts) am echten Prozess — ohne Handler endete er durch das Signal statt mit Code 0. */

const packageDir = path.resolve(import.meta.dirname, '..');
let child: ChildProcess | null = null;
let tmpDir: string | null = null;

afterEach(() => {
  child?.kill('SIGKILL');
  child = null;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = null;
});

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function start(env: Record<string, string> = {}): Promise<{ port: number; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }> }> {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvizpilot-shutdown-'));
  // Leere .env im Arbeitsverzeichnis: Die des Entwicklers im Repo-Root darf hier nicht wirken.
  fs.writeFileSync(path.join(tmpDir, '.env'), '');
  const port = await freePort();
  const proc = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), path.join(packageDir, 'src/index.ts')], {
    cwd: tmpDir,
    env: {
      PATH: process.env.PATH, HOME: tmpDir, TMPDIR: process.env.TMPDIR, PORT: String(port),
      OVP_LLM_BASE_URL: 'http://127.0.0.1:1', OVP_LLM_API_KEY: 'test', OVP_DEFAULT_MODEL: 'test',
      OVP_ADMIN_TOKEN: 'geheim', OVP_AUTH_MODE: 'local', OVP_DATABASE_PATH: path.join(tmpDir, 'memory.db'), OVP_LOG_LEVEL: 'info', ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child = proc;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
  let output = '';
  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('Middleware läuft')) resolve();
    };
    proc.stdout!.on('data', onData);
    proc.stderr!.on('data', onData);
    void exited.then(() => reject(new Error(`Server startete nicht: ${output}`)));
  });
  return { port, exited };
}

describe('shutdown on SIGTERM', () => {
  it('exits cleanly and promptly when nothing is running', async () => {
    const { exited } = await start();
    const started = Date.now();
    child!.kill('SIGTERM');
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 30_000);

  it('lets a running request go on for a while, but ends within the 10 s a container gets', async () => {
    const { port, exited } = await start();
    // Offene Anfrage: Der Rumpf kommt nie vollständig an, die Verbindung hält server.close() auf.
    const request = http.request({ port, host: '127.0.0.1', method: 'POST', path: '/api/auth/login', headers: { 'content-type': 'application/json', 'content-length': '100' } });
    request.on('error', () => undefined);
    request.write('{');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    child!.kill('SIGTERM');
    expect(await exited).toEqual({ code: 0, signal: null });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThan(2_000);
    expect(elapsed).toBeLessThan(10_000);
  }, 40_000);

  it('does not wait for a kept-alive connection that a proxy leaves open after its request', async () => {
    const { port, exited } = await start();
    const agent = new http.Agent({ keepAlive: true });
    // Anfrage läuft beim SIGTERM noch und endet kurz danach; die Verbindung bliebe danach offen.
    const body = '{"username":"a","password":"b"}';
    const request = http.request({ port, host: '127.0.0.1', agent, method: 'POST', path: '/api/auth/login', headers: { 'content-type': 'application/json', 'content-length': String(body.length) } });
    const answered = new Promise<number>((resolve, reject) => { request.on('response', (res) => { res.resume(); resolve(res.statusCode!); }); request.on('error', reject); });
    request.write(body.slice(0, 5));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    child!.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    request.end(body.slice(5));
    expect(await answered).toBe(401);
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(Date.now() - started).toBeLessThan(4_000);
    agent.destroy();
  }, 40_000);

  it('uses the configured limit, so Kubernetes can grant running answers more time than Docker', async () => {
    const { port, exited } = await start({ OVP_SHUTDOWN_TIMEOUT_SECONDS: '1' });
    const request = http.request({ port, host: '127.0.0.1', method: 'POST', path: '/api/auth/login', headers: { 'content-type': 'application/json', 'content-length': '100' } });
    request.on('error', () => undefined);
    request.write('{');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const started = Date.now();
    child!.kill('SIGTERM');
    expect(await exited).toEqual({ code: 0, signal: null });
    expect(Date.now() - started).toBeGreaterThan(700);
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 40_000);
});
