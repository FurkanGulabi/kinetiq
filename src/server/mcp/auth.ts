/**
 * Kinetiq MCP: request checks.
 *
 * A local HTTP endpoint that can move a machine is a target for DNS rebinding and for requests
 * from web pages, so every request must:
 *   1. name a loopback Host (`isLoopbackHost`, same rule as the other Kinetiq HTTP APIs),
 *   2. carry no `Origin` header (browsers always send one on cross-origin and on POST requests;
 *      MCP clients such as Claude Code do not),
 *   3. carry `Authorization: Bearer <token>` whose sha256 equals `kinetiq.mcp.tokenHash` in the rc
 *      file (created by `npm run mcp:token`). The token itself is never stored.
 *
 * SERVER-ONLY.
 */
import crypto from 'node:crypto';
import type http from 'node:http';
import config from '../config/ConfigStore';
import { isLoopbackHost } from '../session';
import { MCP_TOKEN_HASH_KEY } from './config';

export type AuthResult = { ok: true } | { ok: false; status: 401 | 403; error: string };

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function checkMcpRequest(req: http.IncomingMessage): AuthResult {
  if (!isLoopbackHost(req.headers.host)) {
    return { ok: false, status: 403, error: 'forbidden host' };
  }
  if (req.headers.origin !== undefined) {
    return { ok: false, status: 403, error: 'browser requests are not accepted' };
  }
  const stored = config.get<unknown>(MCP_TOKEN_HASH_KEY);
  if (typeof stored !== 'string' || !/^[a-f0-9]{64}$/.test(stored)) {
    return { ok: false, status: 401, error: 'no MCP token is configured: run `npm run mcp:token`' };
  }
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) {
    return { ok: false, status: 401, error: 'missing bearer token' };
  }
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(stored, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, error: 'invalid token' };
  }
  return { ok: true };
}
