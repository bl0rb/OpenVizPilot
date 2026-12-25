import preact from '@preact/preset-vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// Proxy-Ziel folgt der Middleware (packages/server/src/env.ts): OVP_PORT vor PORT, Umgebung vor Root-.env, Default 3000.
function serverPort(): string {
  let file = '';
  try {
    file = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../.env'), 'utf8');
  } catch {
    // keine .env — Umgebung oder Default verwenden
  }
  const read = (name: string) => process.env[name] ?? new RegExp(`^${name}\\s*=\\s*["']?(\\d+)`, 'm').exec(file)?.[1];
  return read('OVP_PORT') || read('PORT') || '3000';
}

export default defineConfig(({ mode }) => ({
  plugins: [preact()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // Dev: Same-Origin über den Vite-Proxy — kein CORS nötig.
      '/api': `http://localhost:${serverPort()}`,
      // SSO: Callback-Seite und Desktop-Relay (ee/server/src/auth-routes.ts) am Origin der Extension —
      // sie nimmt nur Redirect-URIs ihres eigenen Backends an (OVP_PUBLIC_URL=http://localhost:5173).
      '/auth/callback': `http://localhost:${serverPort()}`,
    },
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
    // Die Demo liegt auf öffentlichem Static-Hosting: Source-Maps enthielten dort den Originalquelltext, auch den von ee/.
    // Im Server-Image entfernt sie das Dockerfile.
    sourcemap: mode !== 'demo',
  },
}));
