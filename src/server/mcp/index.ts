/**
 * Kinetiq MCP endpoint: POST /api/kinetiq/mcp (Streamable HTTP, stateless, JSON responses).
 *
 * Lets an MCP client (Claude Code) read the machine state, generate and check simple jobs, load
 * them, and — at `KINETIQ_MCP=motion` with the UI's arm switch on — move the machine. Every tool
 * goes through the same GrblController command table the browser uses, so the UI shows whatever
 * MCP does. The checks live here on the server; they do not depend on an open browser tab.
 *
 *   KINETIQ_MCP=off|read|stage|motion   (default off: 404)
 *   Authorization: Bearer <token>       (npm run mcp:token; only its sha256 is in the rc file)
 *
 * A new McpServer and transport are created per request (the SDK's stateless pattern); state lives
 * in the observer, the arm switch and the draft store, which are process-wide.
 *
 * SERVER-ONLY. See docs/MCP.md.
 */
import type http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import logger from '../logger';
import type { ImmutableStore } from '../store';
import { wireArm } from './arm';
import { checkMcpRequest } from './auth';
import { levelAllows, MAX_MCP_BODY_BYTES, MCP_LEVEL, MCP_PATH } from './config';
import { observer } from './observer';
import { registerCamTools } from './tools/cam';
import { registerJobTools } from './tools/jobs';
import { registerMotionTools, registerStopTools } from './tools/motion';
import { registerStatusTools } from './tools/status';

export { MCP_PATH };

const log = logger('mcp');

const SERVER_INSTRUCTIONS = [
  'Kinetiq controls a real 3-axis CNC router (FluidNC/GRBL). Mistakes break tools, work pieces or the machine.',
  'Always call get_machine_geometry and get_machine_status before planning. Translate the user\'s words about corners and directions with the geometry, and say back what you understood.',
  'All lengths are millimetres. Ask about every ambiguous dimension (spacing centre-to-centre or gap, margins, thickness, through or blind, bit type, clamp positions) before generating anything.',
].join('\n');

let started = false;

/** Starts the observer (once). server.ts calls this at boot so console history is kept from the start. */
export function startMcp(store: ImmutableStore): void {
  if (started || MCP_LEVEL === 'off') return;
  started = true;
  observer.start(store);
  wireArm();
  log.info(`MCP endpoint enabled at ${MCP_PATH} (level: ${MCP_LEVEL})`);
}

function buildServer(): McpServer {
  const server = new McpServer({ name: 'kinetiq', version: '0.1.0' }, { instructions: SERVER_INSTRUCTIONS });
  if (levelAllows('read')) {
    registerStatusTools(server);
    registerCamTools(server);
  }
  if (levelAllows('stage')) {
    registerJobTools(server);
    registerStopTools(server);
  }
  if (levelAllows('motion')) {
    registerMotionTools(server);
  }
  return server;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_MCP_BODY_BYTES) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (MCP_LEVEL === 'off') {
    sendJson(res, 404, { error: 'MCP is off (set KINETIQ_MCP=read, stage or motion)' });
    return;
  }
  const auth = checkMcpRequest(req);
  if (!auth.ok) {
    log.warn(`MCP request refused (${auth.status}): ${auth.error}`);
    sendJson(res, auth.status, { error: auth.error });
    return;
  }
  if (req.method !== 'POST') {
    // Stateless server: no SSE stream to resume (GET) and no session to end (DELETE).
    res.writeHead(405, { Allow: 'POST' }).end();
    return;
  }

  let body: unknown;
  try {
    body = await readJson(req);
  } catch (err) {
    const status = (err as { status?: number }).status ?? 400;
    sendJson(res, status, { jsonrpc: '2.0', error: { code: -32700, message: (err as Error).message }, id: null });
    return;
  }

  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    log.error('MCP request failed:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  }
}
