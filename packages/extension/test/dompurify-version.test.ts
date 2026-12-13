import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Regression für die Dependabot-Alerts 16 (dompurify < 3.4.18) und 17 (< 3.5.0):
// dompurify sanitisiert untrusted LLM-Output in renderMarkdown(). Die Schwelle
// 3.5.0 deckt beide Alerts ab. Lockfile und Range dürfen nicht wieder auf eine
// betroffene Version zurückfallen.
const FIXED = [3, 5, 0] as const;

function parse(v: string): [number, number, number] {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) throw new Error(`keine Version: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function gte(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

function readJson(rel: string): Record<string, any> {
  return JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
}

describe('dompurify-Version', () => {
  it('Lockfile löst dompurify auf >= 3.5.0 auf', () => {
    const lock = readJson('../../../package-lock.json');
    const version = lock.packages['node_modules/dompurify']?.version;
    expect(typeof version).toBe('string');
    expect(gte(parse(version), FIXED)).toBe(true);
  });

  it('Extension-Range lässt keine Version < 3.5.0 zu', () => {
    const pkg = readJson('../package.json');
    const range: string = pkg.dependencies.dompurify;
    expect(range).toMatch(/^[\^~]?\d+\.\d+\.\d+$/);
    expect(gte(parse(range), FIXED)).toBe(true);
  });
});
