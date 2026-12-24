import { describe, expect, it } from 'vitest';
import { isSecureIssuerUrl } from '../src/auth';

describe('isSecureIssuerUrl', () => {
  it.each([
    'https://idp.example/realm',
    'http://localhost',
    'http://localhost:8080/realms/dev',
    'http://127.0.0.1:9000',
    'http://[::1]:9000/realm',
    'http://localhost:8080/realm/@dev?login_hint=a@b.example',
  ])('accepts %s', (url) => {
    expect(isSecureIssuerUrl(url)).toBe(true);
  });

  it.each([
    'http://idp.example',
    'http://localhost.evil.example',
    'http://localhost@evil.example',
    'http://localhost:x@evil.example/realm',
    'HTTP://LOCALHOST:x@evil.example/realm',
    'http://127.0.0.1:80@evil.example',
    'http://[::1]:x@evil.example',
    'http://localhost:x@localhost',
    'ftp://localhost',
  ])('rejects %s', (url) => {
    expect(isSecureIssuerUrl(url)).toBe(false);
  });
});
