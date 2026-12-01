/**
 * Kinetiq MCP tier 0: read-only tools and resources. Nothing here writes to the controller.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { listJobs } from '../../jobs';
import { listMacros } from '../../macros';
import { geometrySummary, jobSummary, statusSummary } from '../machine';
import { observer } from '../observer';
import { guarded, json, readOnly } from './util';

export function registerStatusTools(server: McpServer): void {
  server.registerTool(
    'get_machine_status',
    {
      title: 'Machine status',
      description:
        'Current state of the CNC machine: connection, state (Idle/Run/Hold/Jog/Alarm…), alarm, machine and work position (mm), ' +
        'work offset, active WCS, spindle, feed, overrides, homed axes, Z guard state, loaded program and whether a person has the Kinetiq UI open.',
      inputSchema: {},
      annotations: readOnly,
    },
    guarded('get_machine_status', async () => json(statusSummary())),
  );

  server.registerTool(
    'get_machine_geometry',
    {
      title: 'Machine geometry',
      description:
        'How the machine is oriented, in words and numbers: where home is, which way X and Y run, the allowed work area (mm, machine ' +
        'coordinates), whether the travel was measured, the Z limits, max rates and spindle range. READ THIS FIRST before planning any job ' +
        'or move, and translate the user\'s words (e.g. "bottom-right corner") with it.',
      inputSchema: {},
      annotations: readOnly,
    },
    guarded('get_machine_geometry', async () => json(geometrySummary())),
  );

  server.registerTool(
    'get_job',
    {
      title: 'Loaded job',
      description: 'The program loaded on the controller: name, who loaded it, lines sent/acknowledged, workflow, hold reason, elapsed and remaining time.',
      inputSchema: {},
      annotations: readOnly,
    },
    guarded('get_job', async () => json(jobSummary())),
  );

  server.registerTool(
    'get_console',
    {
      title: 'Console',
      description:
        'The last console lines exchanged with the controller (dir "write" = sent, "read" = received, including Kinetiq [MSG:…] lines). ' +
        'Use it to explain error:N and ALARM:N replies.',
      inputSchema: {
        limit: z.number().int().min(1).max(500).default(50).describe('How many lines (newest last)'),
        filter: z.enum(['all', 'errors', 'messages']).default('all').describe('errors: error:/ALARM: lines; messages: [MSG:…] lines'),
      },
      annotations: readOnly,
    },
    guarded('get_console', async ({ limit, filter }: { limit: number; filter: 'all' | 'errors' | 'messages' }) => {
      let lines = observer.consoleTail(500);
      if (filter === 'errors') lines = lines.filter((e) => /^(error:|ALARM:)/i.test(e.line));
      if (filter === 'messages') lines = lines.filter((e) => /^\[MSG:/i.test(e.line));
      return json(lines.slice(-limit).map((e) => ({ at: new Date(e.at).toISOString(), dir: e.dir, line: e.line })));
    }),
  );

  server.registerTool(
    'list_jobs',
    {
      title: 'Job library',
      description: 'Programs saved in the Kinetiq job library (most recent first), with size, line count and last run.',
      inputSchema: {},
      annotations: readOnly,
    },
    guarded('list_jobs', async () => json(await listJobs())),
  );

  server.registerTool(
    'list_macros',
    {
      title: 'Macros',
      description: 'Macros saved in Kinetiq (name and G-code). Claude cannot run macros; this is for reference.',
      inputSchema: {},
      annotations: readOnly,
    },
    guarded('list_macros', async () => json(listMacros())),
  );

  const resource = (name: string, uri: string, description: string, read: () => unknown) =>
    server.registerResource(name, uri, { description, mimeType: 'application/json' }, async (u) => ({
      contents: [{ uri: u.href, mimeType: 'application/json', text: JSON.stringify(read(), null, 2) }],
    }));
  resource('machine-status', 'kinetiq://machine/status', 'Current machine status (same as get_machine_status)', statusSummary);
  resource('machine-geometry', 'kinetiq://machine/geometry', 'Machine orientation and limits (same as get_machine_geometry)', geometrySummary);
  resource('current-job', 'kinetiq://job/current', 'The loaded job (same as get_job)', jobSummary);
}
