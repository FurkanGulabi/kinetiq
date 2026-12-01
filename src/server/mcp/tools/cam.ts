/**
 * Kinetiq MCP tier 1: generate and check programs. Nothing here reaches the machine.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { drillGrid } from '../../../lib/cam/drillGrid';
import { MAX_HOLES } from '../config';
import { McpError, settingNumber } from '../machine';
import { getDraft, saveDraft, validateProgram } from '../validate';
import { guarded, json, readOnly } from './util';

const PREVIEW_LINES = 40;

const rect = z.object({ x_min: z.number(), x_max: z.number(), y_min: z.number(), y_max: z.number() });

/** The G-code of a draft or the given text; exactly one must be set. */
export function programFrom(args: { draft_id?: string; gcode?: string }): { name: string | null; gcode: string } {
  if (args.draft_id && args.gcode) throw new McpError('Give draft_id or gcode, not both');
  if (args.draft_id) {
    const d = getDraft(args.draft_id);
    if (!d) throw new McpError(`No draft ${args.draft_id}: drafts are kept 30 minutes; generate it again`);
    return { name: d.name, gcode: d.gcode };
  }
  if (args.gcode && args.gcode.trim()) return { name: null, gcode: args.gcode };
  throw new McpError('Give draft_id (from a generate_* tool) or gcode');
}

export function registerCamTools(server: McpServer): void {
  server.registerTool(
    'generate_drill_grid',
    {
      title: 'Generate a drill grid',
      description:
        'Generates G-code for a rectangular grid of holes in a rectangular stock and checks it (fit in the travel limits with the ' +
        'current work zero, Z guard, feeds, spindle, time). All lengths mm, feeds mm/min. Work X0 Y0 is at origin_corner of the ' +
        'stock and work Z0 on the stock top. "bottom" is the front edge (Y−), "right" the X+ edge. Holes are centred between the ' +
        'margins; leftover space is split evenly. Returns a draft_id for validate_gcode / stage_job and a short preview; nothing is ' +
        'sent to the machine. Ask the user about every value you are not sure of before calling it.',
      inputSchema: {
        name: z.string().min(1).max(80).describe('Short job name, e.g. "MDF 300x400 drill grid"'),
        stock_width: z.number().positive().describe('Stock size along X (left-right), mm'),
        stock_height: z.number().positive().describe('Stock size along Y (front-back), mm'),
        stock_thickness: z.number().positive().describe('Stock thickness, mm'),
        origin_corner: z.enum(['bottom-right', 'bottom-left', 'top-right', 'top-left', 'center']).describe('Where work X0 Y0 is on the stock'),
        margin: z.number().min(0).optional().describe('Stock edge to the first hole centre, both axes, mm'),
        margin_x: z.number().min(0).optional(),
        margin_y: z.number().min(0).optional(),
        pitch: z.number().positive().optional().describe('Spacing for both axes, mm (meaning set by spacing_mode)'),
        pitch_x: z.number().positive().optional(),
        pitch_y: z.number().positive().optional(),
        count_x: z.number().int().min(1).optional().describe('Number of holes along X instead of a pitch'),
        count_y: z.number().int().min(1).optional(),
        spacing_mode: z.enum(['center_to_center', 'edge_gap']).default('center_to_center').describe('center_to_center: pitch = hole centre to centre; edge_gap: pitch = material between holes'),
        hole_diameter: z.number().positive(),
        tool_diameter: z.number().positive().describe('Bit diameter; equal to the hole → peck drilling, smaller → helical'),
        through: z.boolean().default(false).describe('Drill through the stock (depth = thickness + breakthrough)'),
        breakthrough: z.number().min(0).max(5).default(0.5).describe('How far below the stock bottom for through holes, mm'),
        depth: z.number().positive().optional().describe('Blind hole depth below the stock top, mm (when not through)'),
        peck_depth: z.number().positive().default(3).describe('Depth per peck / per helix turn, mm'),
        safe_z: z.number().positive().default(5).describe('Height above the stock top for moves between holes, mm'),
        retract_z: z.number().positive().default(1).describe('Lift between pecks, mm above the stock top'),
        plunge_feed: z.number().positive().default(200).describe('Plunge feed, mm/min'),
        feed: z.number().positive().default(600).describe('XY feed for helical holes, mm/min'),
        spindle_rpm: z.number().positive().describe('Spindle speed (M3 S…), rpm'),
        spindle_dwell: z.number().min(0).max(30).default(0).describe('Extra wait after M3, s (FluidNC already waits its spin-up time)'),
        order: z.enum(['serpentine', 'rows']).default('serpentine'),
        keepout: z.array(rect).max(20).default([]).describe('Clamp/screw areas in WORK coordinates (mm): holes reaching into them are skipped'),
      },
      annotations: readOnly,
    },
    guarded('generate_drill_grid', async (a) => {
      let result;
      try {
        result = drillGrid({
          stock: { width: a.stock_width, height: a.stock_height, thickness: a.stock_thickness },
          originCorner: a.origin_corner,
          margin: a.margin,
          marginX: a.margin_x,
          marginY: a.margin_y,
          pitch: a.pitch,
          pitchX: a.pitch_x,
          pitchY: a.pitch_y,
          countX: a.count_x,
          countY: a.count_y,
          spacingMode: a.spacing_mode,
          holeDiameter: a.hole_diameter,
          toolDiameter: a.tool_diameter,
          through: a.through,
          breakthrough: a.breakthrough,
          depth: a.depth,
          peckDepth: a.peck_depth,
          safeZ: a.safe_z,
          retractZ: a.retract_z,
          plungeFeed: a.plunge_feed,
          feed: a.feed,
          spindleRpm: a.spindle_rpm,
          spindleDwell: a.spindle_dwell,
          order: a.order,
          keepout: a.keepout.map((k) => ({ xMin: k.x_min, xMax: k.x_max, yMin: k.y_min, yMax: k.y_max })),
        });
      } catch (err) {
        throw new McpError(err instanceof Error ? err.message : String(err));
      }
      if (result.holes > MAX_HOLES) throw new McpError(`${result.holes} holes is more than the ${MAX_HOLES} allowed in one pattern: use a larger pitch or split the job`);
      const maxRpm = settingNumber('$30');
      const summary = {
        holes: result.holes,
        grid: `${result.cols} x ${result.rows}`,
        skipped: result.skipped,
        method: result.method,
        pitch_mm: { x: result.pitchX, y: result.pitchY },
        depth_mm: result.depth,
        hole_centres_work_mm: result.centers,
        stock_work_mm: result.stock,
        first_hole: result.firstHole,
        last_hole: result.lastHole,
      };
      const draft = saveDraft(a.name, result.gcode, summary);
      const check = validateProgram(result.gcode, 'check');
      return json({
        draft_id: draft.id,
        ...summary,
        warnings: [...result.warnings, ...(Number.isFinite(maxRpm) && a.spindle_rpm > maxRpm ? [`spindle_rpm is above $30 (${maxRpm})`] : [])],
        check: { ok: check.ok, blocks: check.blocks, warnings: check.warnings, fit: check.fit.status, estimate: check.estimate },
        preview: result.gcode.split('\n').slice(0, PREVIEW_LINES).join('\n'),
        next: check.ok
          ? 'Show the user the summary (holes, grid, where the first and last holes are, time). Then stage_job with this draft_id.'
          : 'Explain the blocks to the user and fix them (smaller pattern, other work zero, measure the travel, set the Z guard) before staging.',
      });
    }),
  );

  server.registerTool(
    'validate_gcode',
    {
      title: 'Check a program',
      description:
        'Checks a draft or G-code text against the travel limits with the current work zero (X/Y and the Z guard), and against what MCP ' +
        'programs may contain (mm only, no $/%/[] lines, no G28/G30/G53/G92/G10, no M0/M1/M6/T, feeds ≤ $110–$112, S ≤ $30, no cutting ' +
        'below Z0 before M3). Returns blocks (must be fixed), warnings and a time estimate. Nothing is sent to the machine.',
      inputSchema: {
        draft_id: z.string().optional(),
        gcode: z.string().max(2_000_000).optional(),
        purpose: z.enum(['check', 'stage', 'start']).default('start').describe('start applies every rule start_job will apply'),
      },
      annotations: readOnly,
    },
    guarded('validate_gcode', async (a) => {
      const program = programFrom(a);
      const v = validateProgram(program.gcode, a.purpose);
      return json(v);
    }),
  );
}
