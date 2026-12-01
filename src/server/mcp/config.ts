/**
 * Kinetiq MCP: access level (`KINETIQ_MCP`) and limits.
 *
 *   off     the endpoint answers 404 (default)
 *   read    tier 0–1: read state, generate and check G-code; nothing reaches the machine
 *   stage   + tier 2: load a checked program into the UI (no motion)
 *   motion  + tier 3: home, jog, zero, probe, spindle, start/pause/resume/stop; also needs the
 *           arm switch in the UI and an attached UI (src/server/mcp/arm.ts)
 *
 * SERVER-ONLY. See docs/MCP.md.
 */

import type { McpLevel } from '../protocol';

export type { McpLevel };

const LEVELS: readonly McpLevel[] = ['off', 'read', 'stage', 'motion'];

function parseLevel(raw: string | undefined): McpLevel {
  const v = (raw ?? '').trim().toLowerCase();
  return (LEVELS as readonly string[]).includes(v) ? (v as McpLevel) : 'off';
}

/** Read once at startup, like the other KINETIQ_* settings. */
export const MCP_LEVEL: McpLevel = parseLevel(process.env.KINETIQ_MCP);

/** True when the configured level includes `level`. */
export function levelAllows(level: Exclude<McpLevel, 'off'>): boolean {
  return LEVELS.indexOf(MCP_LEVEL) >= LEVELS.indexOf(level);
}

export const MCP_PATH = '/api/kinetiq/mcp';

/** rc key holding the sha256 (hex) of the MCP token. Written by scripts/mcp-token.mjs. */
export const MCP_TOKEN_HASH_KEY = 'kinetiq.mcp.tokenHash';

/** Largest MCP request body (JSON-RPC). */
export const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;
/** Largest program MCP accepts or generates (non-empty lines). */
export const MAX_PROGRAM_LINES = 200_000;
/** Most holes in one generated pattern. */
export const MAX_HOLES = 5_000;
/** Console lines kept for get_console. */
export const CONSOLE_BUFFER_LINES = 500;
