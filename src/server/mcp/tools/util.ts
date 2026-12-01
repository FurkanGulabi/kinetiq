/**
 * Kinetiq MCP: small helpers shared by the tool modules.
 */
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import logger from '../../logger';
import { McpError } from '../machine';

const log = logger('mcp');

export const readOnly: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
/** Writes to Kinetiq (job library, loaded program) but does not move the machine. */
export const stages: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
/** Moves the machine or changes its state. */
export const moves: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

export function json(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

export function text(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }] };
}

export function refused(message: string): CallToolResult {
  return { content: [{ type: 'text', text: `Refused: ${message}` }], isError: true };
}

/**
 * Wraps a tool handler: logs the call, turns an McpError into a refusal and any other error into a
 * failure message (the stack goes to the server log only).
 */
export function guarded<A>(name: string, handler: (args: A) => Promise<CallToolResult>): (args: A) => Promise<CallToolResult> {
  return async (args: A) => {
    log.info(`tool ${name} ${JSON.stringify(args).slice(0, 400)}`);
    try {
      return await handler(args);
    } catch (err) {
      if (err instanceof McpError) {
        log.warn(`tool ${name} refused: ${err.message}`);
        return refused(err.message);
      }
      log.error(`tool ${name} failed:`, err);
      return { content: [{ type: 'text', text: `Failed: ${err instanceof Error ? err.message : String(err)}` }], isError: true };
    }
  };
}
