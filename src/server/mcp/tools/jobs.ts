/**
 * Kinetiq MCP tier 2: load a checked program into Kinetiq (job library + controller). No motion.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { sanitizeName, saveJob } from '../../jobs';
import logger from '../../logger';
import { jobSummary, McpError, quietRefusal, requireController } from '../machine';
import { observer } from '../observer';
import { validateProgram } from '../validate';
import { programFrom } from './cam';
import { guarded, json, stages } from './util';

const log = logger('mcp');

/** A console line every attached client sees: what Claude did, before or as it happens. */
export function announce(text: string, level: 'INFO' | 'WARN' = 'INFO'): void {
  const c = observer.controller;
  log.info(`announce: ${text}`);
  c?.emit('serialport:read', `[MSG:${level}: Kinetiq MCP: ${text}]`);
}

function loadOnController(name: string, gcode: string, context: Record<string, unknown>): Promise<void> {
  const c = requireController();
  return new Promise((resolve, reject) => {
    c.command('gcode:load', name, gcode, context, (err: unknown) => (err ? reject(new McpError(`The controller refused the program: ${String((err as Error)?.message ?? err)}`)) : resolve()));
  });
}

export function registerJobTools(server: McpServer): void {
  server.registerTool(
    'stage_job',
    {
      title: 'Load a job',
      description:
        'Saves a checked draft (or G-code) in the Kinetiq job library and loads it on the controller, so it shows in the UI\'s ' +
        'Job widget and 3D view. Does NOT start it and does not move the machine. Refused while a job runs, when the program fails ' +
        'validate_gcode, or when another program is loaded (unless replace is true).',
      inputSchema: {
        draft_id: z.string().optional(),
        gcode: z.string().max(2_000_000).optional(),
        name: z.string().min(1).max(80).optional().describe('Job name (default: the draft name)'),
        replace: z.boolean().default(false).describe('Unload a program that is already loaded'),
      },
      annotations: stages,
    },
    guarded('stage_job', async (a) => {
      const program = programFrom(a);
      const c = requireController();
      const busy = quietRefusal({ allowAlarm: true });
      if (busy) throw new McpError(busy);
      if (observer.program && !a.replace) {
        throw new McpError(`"${observer.program.name}" is already loaded. Ask the user, then call again with replace: true`);
      }
      const v = validateProgram(program.gcode, 'stage');
      if (!v.ok) {
        return json({ staged: false, blocks: v.blocks, warnings: v.warnings, fit: v.fit });
      }
      // Slashes in the name would make sanitizeName's basename drop the prefix: replace them first.
      const base = `Claude - ${sanitizeName((a.name ?? program.name ?? 'job').replace(/[\\/]/g, '-')) || 'job'}`;
      const name = /\.(nc|gcode|gc|ngc|tap|cnc|txt)$/i.test(base) ? base : `${base}.nc`;
      const record = await saveJob(name, Buffer.from(program.gcode, 'utf8'));
      if (observer.program && a.replace) c.command('gcode:unload');
      await loadOnController(name, program.gcode, { kinetiqJobId: record.id, kinetiqSource: 'mcp' });
      announce(`loaded "${name}" (${v.lines} lines${v.estimate ? `, about ${v.estimate.text}` : ''}). Nothing moves until a job start.`);
      return json({
        staged: true,
        name,
        job_id: record.id,
        lines: v.lines,
        estimate: v.estimate,
        fit: v.fit.status,
        warnings: v.warnings,
        checklist: [
          'Work X0 Y0 is where the program expects it (check the work position in the Position widget)',
          'Work Z0 is on the stock top (probe_z), and the job floor is set (set_stock)',
          'A spoilboard is under the stock for through cuts',
          'Clamps are outside the toolpath (check the 3D view)',
          'The right bit is in the collet; dust extraction is on; a hand is near the e-stop',
        ],
        job: jobSummary(),
      });
    }),
  );

  server.registerTool(
    'unload_job',
    {
      title: 'Unload the job',
      description: 'Unloads the program from the controller (no job may be running). The job library keeps it.',
      inputSchema: {},
      annotations: stages,
    },
    guarded('unload_job', async () => {
      const c = requireController();
      if (c.workflow?.state !== 'idle') throw new McpError('A job is running or paused: stop it first');
      if (!observer.program) return json({ unloaded: false, reason: 'No program is loaded' });
      const name = observer.program.name;
      c.command('gcode:unload');
      announce(`unloaded "${name}"`);
      return json({ unloaded: true, name });
    }),
  );
}
