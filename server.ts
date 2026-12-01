/**
 * Kinetiq — single-process custom server.
 *
 *   http.Server (127.0.0.1:8000)
 *    ├── GET /api/kinetiq/session → JWT for the Socket.IO handshake
 *    ├── /api/kinetiq/jobs/*     → job library (uploaded G-code + recent runs)
 *    ├── /api/kinetiq/machine-config → FluidNC config read (settings editor)
 *    ├── /api/kinetiq/macros/*   → saved macros (list, create, update, delete)
 *    ├── /api/kinetiq/mcp        → Kinetiq MCP endpoint (off unless KINETIQ_MCP is set, docs/MCP.md)
 *    ├── /socket.io/*            → SocketEngine (src/server/engine, Socket.IO 4)
 *    └── everything else         → Next.js
 *
 * See docs/BACKEND_INTEGRATION.md §5 for the boot order and shutdown behaviour.
 */
import http from 'node:http';
import { parse } from 'node:url';

const dev = process.env.NODE_ENV !== 'production';
// The backend evaluates its settings on first require, so NODE_ENV must be set before loadBackend().
(process.env as Record<string, string>).NODE_ENV = dev ? 'development' : 'production';

const hostname = process.env.KINETIQ_HOST || '127.0.0.1';
const port = Number(process.env.KINETIQ_PORT || process.env.PORT || 8000);
// KINETIQ_HEADLESS=1: backend and HTTP APIs only, no Next.js UI (answers 503). Used by the protocol
// scenario recorder (scripts/protocol-scenarios) so it starts fast and never shares .next with `npm run dev`.
const headless = process.env.KINETIQ_HEADLESS === '1';

const log = (msg: string) => console.log(`[kinetiq] ${msg}`);

async function main() {
  // Imported lazily so NODE_ENV above is in effect when the backend loads.
  const { loadBackend, closeAllControllers } = await import('./src/server/backend');
  const { handleSession, SESSION_PATH } = await import('./src/server/session');
  const { handleJobs, JOBS_PATH } = await import('./src/server/jobs');
  const { handleMachineConfig, MACHINE_CONFIG_PATH } = await import('./src/server/fluidnc/machineConfig');
  const { handleMacros, MACROS_PATH } = await import('./src/server/macros');
  const { handleMcp, startMcp, MCP_PATH } = await import('./src/server/mcp');

  const { settings, engine, store } = await loadBackend();
  log(`CNC backend loaded (config: ${settings.rcfile})`);
  startMcp(store);

  let handle: ((req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) | null = null;

  const server = http.createServer((req, res) => {
    const url = parse(req.url || '/', true);

    if (url.pathname === SESSION_PATH) {
      handleSession(req, res, settings);
      return;
    }
    if (url.pathname === JOBS_PATH || url.pathname?.startsWith(`${JOBS_PATH}/`)) {
      void handleJobs(req, res, settings);
      return;
    }
    if (url.pathname === MACHINE_CONFIG_PATH || url.pathname?.startsWith(`${MACHINE_CONFIG_PATH}/`)) {
      void handleMachineConfig(req, res, settings, store);
      return;
    }
    if (url.pathname === MACROS_PATH || url.pathname?.startsWith(`${MACROS_PATH}/`)) {
      void handleMacros(req, res, settings);
      return;
    }
    if (url.pathname === MCP_PATH) {
      void handleMcp(req, res);
      return;
    }
    // Socket.IO requests never reach this handler: Engine.IO (attached by SocketEngine) wraps the
    // server's 'request' listeners and answers /socket.io/* itself.
    if (!handle) {
      res.writeHead(503).end(headless ? 'Kinetiq is running headless (no UI)' : 'Kinetiq is starting');
      return;
    }
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) {
        res.writeHead(500).end('Internal Server Error');
      }
    });
  });

  // Only the GRBL controller is registered (FluidNC speaks GRBL-compatible serial).
  engine.start(server, 'Grbl');

  let app: { close?: () => Promise<void> } | null = null;
  if (!headless) {
    const next = (await import('next')).default;
    const nextApp = next({ dev, hostname, port, httpServer: server });
    await nextApp.prepare();
    const requestHandler = nextApp.getRequestHandler();
    handle = (req, res) => requestHandler(req, res);
    app = nextApp;
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => resolve());
  });
  log(`Kinetiq ready on http://${hostname}:${port} (${dev ? 'development' : 'production'}${headless ? ', headless: no UI' : ''})`);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log(`${signal} received — closing serial ports`);
    server.close();
    await closeAllControllers(store, log);
    engine.stop();
    await app?.close?.();
    log('Shutdown complete');
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(`[kinetiq] Failed to start:\n${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
