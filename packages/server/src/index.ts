import { serve } from '@hono/node-server';
import { createApp } from './app';
import { loadDotEnv, loadEnv } from './env';

loadDotEnv();

let config;
try {
  config = loadEnv();
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const { app, logger, memoryStore, beginShutdown, finishBackgroundWork } = createApp(config);

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  logger.info(`Middleware läuft auf http://localhost:${info.port}`, {
    llmBaseUrl: config.litellmBaseUrl,
    defaultModel: config.defaultModel,
    staticDir: config.serveStaticDir ?? undefined,
  });
});

// Im Container ist node PID 1: Ohne eigenen Handler ignoriert der Kernel SIGTERM bis zum SIGKILL.
let stopping = false;
const shutdown = (signal: NodeJS.Signals) => {
  if (stopping) return;
  stopping = true;
  logger.info('Middleware wird beendet', { signal });
  beginShutdown();
  // Offene Antwort-Streams halten close() auf — nach der Obergrenze trotzdem beenden.
  setTimeout(() => process.exit(0), config.shutdownTimeoutMs).unref();
  // Eine offene Keep-Alive-Verbindung nähme weiter Anfragen an und hielte close() bis zur Obergrenze auf.
  setInterval(() => { if ('closeIdleConnections' in server) server.closeIdleConnections(); }, 250).unref();
  server.close(() => {
    // Laufende Antworten sind fertig; jetzt noch Watch-Zustellung und Fakten-Extraktion abwarten.
    void finishBackgroundWork()
      .then(() => memoryStore?.close())
      .catch((err: unknown) => logger.warn('database close failed', { name: err instanceof Error ? err.name : 'unknown' }))
      .finally(() => process.exit(0));
  });
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
