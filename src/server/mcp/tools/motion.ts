/**
 * Kinetiq MCP tier 3: tools that move the machine or change its state.
 *
 * Registered at KINETIQ_MCP=motion. Every one of them first passes the common gate (`motionGate`):
 *   - the arm switch in the UI is on (the person turned it on; it goes off on any new alarm),
 *   - a browser UI is attached to the port (a person is watching; otherwise the switch goes off),
 *   - travel limits are on (the envelope and the Z guard exist),
 *   - no other Claude motion tool is running.
 * Then its own rules (Idle, homed, Z guard, …), and it writes a console line before the first byte.
 *
 * Tools that only stop motion (pause_job, stop_job, jog_cancel, feed_hold, reset) are registered
 * from KINETIQ_MCP=stage and need no arm switch: stopping must always be possible. Spindle off
 * (`spindle` with off: true) also needs no arm switch, but is registered at motion only: below it,
 * Claude cannot switch the spindle on.
 *
 * Z has no switch (docs/TRAVEL_LIMITS.md, "Z guard"): Claude may not move Z without Z top, may not
 * move Z down without the job floor, and moves X/Y only with Z at a safe height.
 */
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { probeSteps } from '../../../lib/cnc/probeSteps';
import { WCS_P } from '../../../lib/cnc/commands';
import { MEASURE_FEED_MM_PER_MIN, MEASURE_SEARCH_MM, Z_TOP_MARGIN_MM, type AxisKey } from '../../../lib/machine/travel';
import type GrblController from '../../controller/GrblController';
import { MCP_BUSY_TAP } from '../../protocol';
import { beginBusy, busyLabel, endBusy, expectAlarm, isArmed, setArmed, updateBusy } from '../arm';
import {
  activeState,
  activeWcs,
  jobSummary,
  machinePos,
  McpError,
  quietRefusal,
  requireController,
  settingNumber,
  statusSummary,
  workOffset,
  workPos,
} from '../machine';
import { observer } from '../observer';
import { haltMotion, moveTimeout, SequenceError, sendStep, waitIdle } from '../sequencer';
import { validateProgram } from '../validate';
import { announce } from './jobs';
import { guarded, json, moves } from './util';

/** Work Z (above the stock top) X/Y moves need once the job floor is known (mm). */
const SAFE_Z_MM = 5;
/** Claude's Z jogs end at least this far below work Z0 + SAFE_Z_MM run at most this feed (mm/min). */
const NEAR_STOCK_Z_FEED = 300;
/** Longest single jog Claude may send (mm). */
const MAX_JOG_MM = { xy: 1000, z: 50 };
const DEFAULT_FEED = { xy: 1000, z: 300 };

const r3 = (v: number) => (Number.isFinite(v) ? Number(v.toFixed(3)) : null);
const fmt = (v: number) => Number(v.toFixed(3)).toString();
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

function positions() {
  const m = machinePos();
  const w = workPos();
  return { machine: { x: r3(m.x), y: r3(m.y), z: r3(m.z) }, work: { x: r3(w.x), y: r3(w.y), z: r3(w.z) } };
}

/** The common gate of every tool that may move the machine. */
function motionGate(): GrblController {
  const c = requireController();
  if (!isArmed()) {
    throw new McpError('The arm switch is off. Ask the person to turn on "Claude can move" in the Kinetiq top bar (it turns off by itself on any alarm).');
  }
  if (observer.humanSockets() < 1) {
    setArmed(false, 'no Kinetiq UI is open');
    throw new McpError('No Kinetiq UI is open, so nobody is watching the machine. Ask the person to open Kinetiq and turn the arm switch on again.');
  }
  if (!observer.limits?.envelope) throw new McpError('Travel limits are off (KINETIQ_TRAVEL_LIMITS=off): Claude does not move a machine without them');
  const busy = busyLabel();
  if (busy) throw new McpError(`Claude is already ${busy}: wait for it to finish`);
  return c;
}

/** Runs a motion tool with the busy flag set (the UI blocks its own line sequences meanwhile). */
async function withBusy<T>(label: string, task: () => Promise<T>): Promise<T> {
  if (!beginBusy(label)) throw new McpError(`Claude is already ${busyLabel()}: wait for it to finish`);
  try {
    return await task();
  } finally {
    endBusy();
  }
}

function requireQuiet(opts: { allowAlarm?: boolean } = {}): void {
  const why = quietRefusal(opts);
  if (why) throw new McpError(why);
}

function zLimits() {
  return observer.limits!.z;
}

/** Why X/Y may not move now (Z not at a safe height), or null. */
function xySafety(confirmZClear: boolean | undefined): string | null {
  const z = zLimits();
  const wz = workPos().z;
  if (z.stock) {
    if (!Number.isFinite(wz)) return 'The Z position is not known yet';
    if (wz < SAFE_Z_MM - 0.01) return `Z is at work Z ${fmt(wz)}: raise it to at least work Z ${SAFE_Z_MM} (${SAFE_Z_MM} mm above the stock top) before moving X/Y`;
    return null;
  }
  if (confirmZClear) return null;
  return 'The job floor is not set, so Kinetiq cannot tell whether the bit is clear of the stock and clamps. Ask the person to confirm the bit is raised clear, then call again with confirm_z_clear: true (or set the Z guard first)';
}

function axisLimit(key: '$110' | '$111' | '$112'): number {
  const v = settingNumber(key);
  return Number.isFinite(v) && v > 0 ? v : 1000;
}

export function registerStopTools(server: McpServer): void {
  server.registerTool(
    'pause_job',
    {
      title: 'Pause the job',
      description: 'Feed hold on the running job (the machine decelerates and holds). Always allowed; resume_job continues.',
      inputSchema: {},
      annotations: moves,
    },
    guarded('pause_job', async () => {
      const c = requireController();
      if (c.workflow?.state !== 'running') throw new McpError('No job is running');
      announce('pausing the job (feed hold)');
      c.command('gcode:pause');
      return json({ paused: true, job: jobSummary() });
    }),
  );

  server.registerTool(
    'stop_job',
    {
      title: 'Stop the job',
      description:
        'Stops the running or paused job the same way the UI\'s Stop does: feed hold, wait for the hold to complete, then stop and soft ' +
        'reset (the position is kept because the machine is standing still). Always allowed.',
      inputSchema: {},
      annotations: moves,
    },
    guarded('stop_job', async () => {
      const c = requireController();
      if (c.workflow?.state === 'idle') throw new McpError('No job is running or paused');
      announce('stopping the job');
      if (c.workflow?.state === 'running') c.command('gcode:pause');
      const workflow = (): string | undefined => c.workflow?.state;
      const started = Date.now();
      for (;;) {
        if (!observer.controller?.isOpen()) throw new McpError('The connection closed while stopping');
        if (workflow() === 'idle') break;
        const st = observer.state?.status;
        const active = st?.activeState;
        const holdComplete = (active === 'Hold' || active === 'Door') && st?.subState === 0;
        const stationary = workflow() === 'paused' && Date.now() - started >= 500 && (active === 'Idle' || active === 'Alarm');
        if (holdComplete || stationary) {
          c.command('gcode:stop', { force: true });
          break;
        }
        if (Date.now() - started > 15000) throw new McpError('The machine did not reach Hold within 15 s. Use Hold, then Reset in the top bar');
        await sleep(100);
      }
      await sleep(600);
      return json({ stopped: true, state: activeState(), job: jobSummary() });
    }),
  );

  server.registerTool(
    'jog_cancel',
    { title: 'Cancel a jog', description: 'Stops a jog in progress (0x85). Always allowed.', inputSchema: {}, annotations: moves },
    guarded('jog_cancel', async () => {
      requireController().command('jogCancel');
      return json({ sent: true });
    }),
  );

  server.registerTool(
    'feed_hold',
    { title: 'Feed hold', description: 'Real-time feed hold (!): any motion decelerates and holds. Always allowed.', inputSchema: {}, annotations: moves },
    guarded('feed_hold', async () => {
      announce('feed hold');
      requireController().command('feedhold');
      return json({ sent: true });
    }),
  );

  server.registerTool(
    'reset',
    {
      title: 'Soft reset',
      description:
        'Soft reset (Ctrl-X): stops everything at once, clears queued lines and stops a job. A reset while moving loses the position ' +
        '(ALARM:3, home again). Always allowed.',
      inputSchema: {},
      annotations: moves,
    },
    guarded('reset', async () => {
      announce('soft reset', 'WARN');
      requireController().command('reset');
      await sleep(800);
      return json({ sent: true, status: statusSummary() });
    }),
  );
}

export function registerMotionTools(server: McpServer): void {
  server.registerTool(
    'home',
    {
      title: 'Home X and Y',
      description:
        'Runs the homing cycle ($H, or $HX / $HY) and waits for it to finish. X and Y move to their home switches at the CURRENT Z. ' +
        'If Z top is set, Z is first raised to the ceiling. Otherwise ask the person to make sure the bit is raised clear of the stock ' +
        'and clamps and pass confirm_z_clear: true. Z itself is never homed (no switch).',
      inputSchema: {
        axes: z.enum(['xy', 'x', 'y']).default('xy'),
        confirm_z_clear: z.boolean().optional().describe('The person confirmed the bit is raised clear of everything (needed when Z top is not set)'),
      },
      annotations: moves,
    },
    guarded('home', async ({ axes, confirm_z_clear }: { axes: 'xy' | 'x' | 'y'; confirm_z_clear?: boolean }) => {
      const c = motionGate();
      requireQuiet({ allowAlarm: true });
      const zl = zLimits();
      return withBusy('homing', async () => {
        if (zl.top !== null && activeState() === 'Idle') {
          const ceiling = zl.top - Z_TOP_MARGIN_MM;
          if (machinePos().z < ceiling - 0.5) {
            announce(`raising Z to the ceiling (machine Z ${fmt(ceiling)}) before homing`);
            await sendStep(`$J=G53 G90 G21 Z${fmt(ceiling)} F${fmt(axisLimit('$112'))}`, { timeoutMs: 5000, label: 'Raising Z' });
            await waitIdle(moveTimeout(ceiling - machinePos().z, axisLimit('$112')));
          }
        } else if (!confirm_z_clear) {
          throw new McpError('Z top is not set, so Z cannot be raised automatically. Ask the person to raise the bit clear of the stock and clamps, then call again with confirm_z_clear: true');
        }
        const line = axes === 'xy' ? '$H' : `$H${axes.toUpperCase()}`;
        // Homing from Alarm: the status reads Alarm until the cycle starts, which is not a new alarm.
        const fromAlarm = activeState() === 'Alarm';
        announce(`homing (${line})`);
        if (line === '$H') c.command('homing');
        else c.writeln(line);
        await waitIdle(120000, { moving: ['Home'], settleMs: 3000, alarmGraceMs: fromAlarm ? 3000 : 0 });
        return json({ homed: observer.limits?.homed ?? null, position: positions() });
      });
    }),
  );

  server.registerTool(
    'unlock',
    {
      title: 'Unlock ($X)',
      description:
        'Clears an Alarm without homing ($X). Only in Alarm. The position may be wrong afterwards: after a hard-limit or reset alarm, ' +
        'home instead when possible. Reports the alarm that was active.',
      inputSchema: {},
      annotations: moves,
    },
    guarded('unlock', async () => {
      const c = motionGate();
      if (c.workflow?.state !== 'idle') throw new McpError('A job is running or paused');
      if (activeState() !== 'Alarm') throw new McpError('The machine is not in Alarm');
      const alarm = statusSummary();
      announce('unlock ($X)', 'WARN');
      c.command('unlock');
      await sleep(1000);
      return json({ was: (alarm as { alarm?: string | null }).alarm ?? null, now: activeState(), homed: observer.limits?.homed ?? null });
    }),
  );

  server.registerTool(
    'jog',
    {
      title: 'Jog',
      description:
        'Moves X/Y or Z with one GRBL jog ($J=) and waits until it ends. mode: relative (distances from here), work (work coordinates) ' +
        'or machine (machine coordinates). Move X/Y OR Z in one call, not both. Kinetiq holds every jog to the travel limits ' +
        '(shortened to the edge) and adds for Claude: no Z move without Z top; no downward Z without the job floor and never below it; ' +
        `X/Y only with Z at least ${SAFE_Z_MM} mm above the stock top (or, before the job floor exists, after the person confirmed the bit ` +
        `is clear: confirm_z_clear). Z near the stock moves at most ${NEAR_STOCK_Z_FEED} mm/min. Units mm, feed mm/min.`,
      inputSchema: {
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        mode: z.enum(['relative', 'work', 'machine']).default('relative'),
        feed: z.number().positive().optional().describe(`mm/min (default ${DEFAULT_FEED.xy} for X/Y, ${DEFAULT_FEED.z} for Z; capped at the max rates)`),
        confirm_z_clear: z.boolean().optional().describe('X/Y before the job floor exists: the person confirmed the bit is raised clear'),
      },
      annotations: moves,
    },
    guarded('jog', async (a: { x?: number; y?: number; z?: number; mode: 'relative' | 'work' | 'machine'; feed?: number; confirm_z_clear?: boolean }) => {
      const c = motionGate();
      requireQuiet();
      const hasXY = a.x !== undefined || a.y !== undefined;
      const hasZ = a.z !== undefined;
      if (!hasXY && !hasZ) throw new McpError('Give x, y or z');
      if (hasXY && hasZ) throw new McpError('Move X/Y or Z in one call, not both (raise Z first, then move X/Y)');

      const m = machinePos();
      const wco = workOffset();
      const target = (axis: AxisKey, v: number) => (a.mode === 'relative' ? m[axis] + v : a.mode === 'work' ? v + wco[axis] : v);
      const axes = (['x', 'y', 'z'] as AxisKey[]).filter((k) => a[k] !== undefined);
      for (const k of axes) {
        if (!Number.isFinite(m[k]) || (a.mode === 'work' && !Number.isFinite(wco[k]))) throw new McpError(`The ${k.toUpperCase()} position is not known yet`);
      }
      const limits = observer.limits!;
      let feed: number;
      let distance: number;
      if (hasXY) {
        if (!limits.homed.x || !limits.homed.y) throw new McpError('X and Y are not homed: home first');
        const why = xySafety(a.confirm_z_clear);
        if (why) throw new McpError(why);
        distance = Math.hypot(...axes.map((k) => target(k, a[k]!) - m[k]));
        if (distance > MAX_JOG_MM.xy) throw new McpError(`A single jog may move at most ${MAX_JOG_MM.xy} mm`);
        feed = Math.min(a.feed ?? DEFAULT_FEED.xy, axisLimit('$110'), axisLimit('$111'));
      } else {
        const zl = limits.z;
        if (zl.top === null) throw new McpError('Z top is not set: Claude may not move Z. Ask the person to jog Z to a safe high point and press "Set Z top"');
        const to = target('z', a.z!);
        distance = Math.abs(to - m.z);
        if (distance > MAX_JOG_MM.z) throw new McpError(`A single Z jog may move at most ${MAX_JOG_MM.z} mm`);
        feed = Math.min(a.feed ?? DEFAULT_FEED.z, axisLimit('$112'));
        if (to < m.z - 0.001) {
          if (!zl.stock) throw new McpError('The job floor is not set: Claude may not move Z down. Use probe_z on the stock top, then set_stock');
          if (to < zl.stock.floor - 0.001) {
            throw new McpError(`That is below the job floor (work Z ${fmt(zl.stock.floor - wco.z)}, ${zl.stock.depth} mm below Z0)`);
          }
          if (to - wco.z < SAFE_Z_MM) feed = Math.min(feed, NEAR_STOCK_Z_FEED);
        }
      }
      const words = axes.map((k) => `${k.toUpperCase()}${fmt(a[k]!)}`).join(' ');
      const prefix = a.mode === 'relative' ? '$J=G91 G21' : a.mode === 'work' ? '$J=G90 G21' : '$J=G53 G90 G21';
      const line = `${prefix} ${words} F${fmt(feed)}`;
      return withBusy(`jogging ${hasXY ? 'X/Y' : 'Z'}`, async () => {
        announce(`jog ${line.slice(3)}`);
        const step = await sendStep(line, { timeoutMs: 5000, label: 'Jog' });
        try {
          await waitIdle(moveTimeout(distance, feed));
        } catch (err) {
          c.command('jogCancel');
          throw err;
        }
        return json({ sent: line, notes: step.notes, position: positions() });
      });
    }),
  );

  server.registerTool(
    'set_work_zero',
    {
      title: 'Set work zero',
      description:
        'Makes the current position work zero for the given axes in the active WCS (G10 L20 P<n> X0 …), like the Zero buttons in the UI. ' +
        'For Z prefer probe_z; zeroing Z by hand needs confirm_bit_on_surface (the person confirmed the tip touches the stock top). ' +
        'Changing work Z clears the job floor.',
      inputSchema: {
        axes: z.array(z.enum(['x', 'y', 'z'])).min(1).max(3),
        confirm_bit_on_surface: z.boolean().optional(),
      },
      annotations: moves,
    },
    guarded('set_work_zero', async ({ axes, confirm_bit_on_surface }: { axes: ('x' | 'y' | 'z')[]; confirm_bit_on_surface?: boolean }) => {
      motionGate();
      requireQuiet();
      if (axes.includes('z') && !confirm_bit_on_surface) throw new McpError('Zeroing Z by hand needs confirm_bit_on_surface: true (or use probe_z)');
      const unique = [...new Set(axes)];
      const line = `G10 L20 P${WCS_P[activeWcs()] ?? 1} ${unique.map((k) => `${k.toUpperCase()}0`).join(' ')}`;
      return withBusy('setting work zero', async () => {
        announce(`work zero ${unique.map((k) => k.toUpperCase()).join(' ')} here (${line})`);
        await sendStep(line, { timeoutMs: 5000, label: 'Set work zero' });
        await sleep(600);
        return json({ sent: line, position: positions() });
      });
    }),
  );

  server.registerTool(
    'probe_z',
    {
      title: 'Probe Z (touch plate)',
      description:
        'Finds the stock top with the touch plate and sets work Z0 there (same lines as the UI\'s Probe Z). Needs Z top. Before it ' +
        'moves, the person must place the plate on the stock under the bit, attach the clip, and TAP the plate against the bit once: ' +
        'Kinetiq waits up to tap_timeout_s for the probe input to switch on and off (continuity check), so a loose clip cannot drive ' +
        'the bit into the table. The search depth is capped by the coarse floor (Z travel). Tell the person what to do before calling.',
      inputSchema: {
        plate_thickness: z.number().min(0).max(100).describe('Touch plate thickness, mm'),
        max_travel: z.number().min(1).max(100).default(25).describe('Furthest the first probe may go down, mm'),
        fast_feed: z.number().min(10).max(500).default(100),
        slow_feed: z.number().min(5).max(100).default(25),
        backoff: z.number().min(0.5).max(10).default(2),
        retract: z.number().min(1).max(50).default(5).describe('Lift at the end, mm'),
        tap_timeout_s: z.number().min(5).max(180).default(60),
      },
      annotations: moves,
    },
    guarded('probe_z', async (a: { plate_thickness: number; max_travel: number; fast_feed: number; slow_feed: number; backoff: number; retract: number; tap_timeout_s: number }) => {
      const c = motionGate();
      requireQuiet();
      const zl = zLimits();
      if (zl.top === null) throw new McpError('Z top is not set: ask the person to set it first');
      const pins = () => observer.state?.status?.pinState ?? '';
      if (pins().includes('P')) throw new McpError('The probe input is already on: check that the clip is not touching the plate');
      const mz = machinePos().z;
      const ceiling = zl.top - Z_TOP_MARGIN_MM;
      if (mz > ceiling - Math.max(a.retract, a.backoff)) {
        throw new McpError(`Z is too close to the ceiling for the lifts of the probe: lower Z by ${fmt(mz - (ceiling - Math.max(a.retract, a.backoff)))} mm first, or use a smaller retract`);
      }
      let maxTravel = a.max_travel;
      const notes: string[] = [];
      if (zl.coarseFloor !== null) {
        const room = mz - zl.coarseFloor;
        if (room < 1) throw new McpError('Z is already at the coarse floor from the Z travel: check Z top and the Z travel');
        if (room < maxTravel) {
          maxTravel = Number(room.toFixed(2));
          notes.push(`search depth cut to ${maxTravel} mm by the coarse floor (Z travel)`);
        }
      } else {
        notes.push('no Z travel saved, so the search depth is not capped by a floor: only max_travel limits it');
      }
      return withBusy(MCP_BUSY_TAP, async () => {
        announce(`probe Z: touch the plate against the bit once (continuity check, ${a.tap_timeout_s} s)`);
        const deadline = Date.now() + a.tap_timeout_s * 1000;
        let sawOn = false;
        for (;;) {
          if (!observer.controller?.isOpen()) throw new McpError('The connection closed');
          if (!isArmed()) throw new McpError('The arm switch was turned off');
          const on = pins().includes('P');
          if (on) sawOn = true;
          if (sawOn && !on) break;
          if (Date.now() > deadline) {
            throw new McpError(sawOn ? 'The probe input stayed on: the clip may be touching the plate' : 'No tap seen on the probe input: check the clip and the plate wire, then try again');
          }
          await sleep(50);
        }
        await sleep(500);
        if (pins().includes('P')) throw new McpError('The probe input is on again: keep the plate away from the bit until probing starts');
        // The console is open during the tap wait (consoleView, MCP_BUSY_TAP): check again that no
        // line is in flight, since sendStep takes the next `ok` as its own, and that Z did not move
        // (the search depth was capped from the earlier position).
        requireQuiet();
        if (!isArmed()) throw new McpError('The arm switch was turned off');
        if (!(Math.abs(machinePos().z - mz) <= 0.01)) throw new McpError('Z moved while waiting for the tap: call probe_z again');
        updateBusy('probing Z');
        const modal = observer.state?.parserstate?.modal;
        const steps = probeSteps(
          { thickness: a.plate_thickness, maxTravel, fastFeed: a.fast_feed, slowFeed: a.slow_feed, backoff: a.backoff, retract: a.retract },
          modal?.wcs || 'G54',
          modal?.distance || 'G90',
          modal?.units || 'G21',
        );
        announce(`probing Z down up to ${fmt(maxTravel)} mm at ${a.fast_feed} mm/min`);
        let contactZ: number | null = null;
        for (let i = 0; i < steps.length; i++) {
          try {
            const res = await sendStep(steps[i].line, { timeoutMs: steps[i].timeoutMs, probe: steps[i].probe, label: steps[i].label });
            if (steps[i].probe && res.contact) contactZ = res.contact.z;
          } catch (err) {
            if (i > 0 && observer.controller?.isOpen() && activeState() !== 'Alarm') c.command('gcode', steps[steps.length - 1].line, {});
            throw err;
          }
        }
        await sleep(600);
        return json({
          probed: true,
          contact_machine_z: contactZ,
          work_z0_machine: r3(workOffset().z),
          notes,
          position: positions(),
          next: 'Ask the person to remove the plate. Then set_stock with the stock thickness, the spoilboard allowance and the tool stick-out.',
        });
      });
    }),
  );

  server.registerTool(
    'set_stock',
    {
      title: 'Set the job floor',
      description:
        'Sets the job floor below the current work Z0 (probe the stock top first): the bit may go down by ' +
        'min(thickness + spoilboard_allowance, tool_stickout − 3 mm) below Z0 and no further. Ask the person for the tool stick-out ' +
        '(collet nut face to the tip). Needs Z top. Cleared automatically when work Z0 changes.',
      inputSchema: {
        thickness: z.number().min(0.1).max(200),
        spoilboard_allowance: z.number().min(0).max(5).describe('How far into the spoilboard below the stock, mm (0 for blind cuts)'),
        tool_stickout: z.number().min(4).max(150).describe('Bit length out of the collet nut, nut face to tip, mm'),
      },
      annotations: moves,
    },
    guarded('set_stock', async (a: { thickness: number; spoilboard_allowance: number; tool_stickout: number }) => {
      const c = motionGate();
      requireQuiet();
      const why = c.travel.setStock({ thickness: a.thickness, spoilboardAllowance: a.spoilboard_allowance, toolStickout: a.tool_stickout });
      if (why) throw new McpError(why);
      return json({ z: observer.limits?.z ?? c.travel.zLimits() });
    }),
  );

  server.registerTool(
    'spindle',
    {
      title: 'Spindle on/off',
      description: `Switches the spindle: on with rpm (M3 S…, at most $30) or off (M5). On needs the job floor and the bit at least 1 mm above the stock top. Off needs no arm switch.`,
      inputSchema: {
        rpm: z.number().positive().optional(),
        off: z.boolean().optional(),
      },
      annotations: moves,
    },
    guarded('spindle', async (a: { rpm?: number; off?: boolean }) => {
      if (a.off) {
        const c = requireController();
        if (c.workflow?.state !== 'idle') throw new McpError('A job is running: the program controls the spindle');
        if (activeState() === 'Alarm') throw new McpError('The machine is in Alarm, where lines are dropped; an alarm already stops the spindle (reset if in doubt)');
        // sendStep takes the next `ok` as its own: M5 must not run beside another Claude sequence or
        // queued lines. To stop at once meanwhile, use feed_hold or reset.
        const running = busyLabel();
        if (running) throw new McpError(`Claude is ${running}: wait for it to finish, or use feed_hold / reset to stop now`);
        const feeder = c.feeder;
        if (feeder && (feeder.size() > 0 || feeder.isPending())) throw new McpError('Earlier commands are still being sent: wait for them, or use feed_hold / reset to stop now');
        return withBusy('switching the spindle off', async () => {
          announce('spindle off (M5)');
          await sendStep('M5', { timeoutMs: 15000, label: 'Spindle off' });
          return json({ spindle: 'off' });
        });
      }
      if (!a.rpm) throw new McpError('Give rpm, or off: true');
      motionGate();
      requireQuiet();
      const maxRpm = settingNumber('$30');
      if (Number.isFinite(maxRpm) && a.rpm > maxRpm) throw new McpError(`${a.rpm} rpm is above the spindle maximum ($30 = ${maxRpm})`);
      if (!zLimits().stock) throw new McpError('Set the job floor first (probe_z, set_stock)');
      if (!(workPos().z >= 1)) throw new McpError('Raise the bit at least 1 mm above the stock top first');
      return withBusy('starting the spindle', async () => {
        announce(`spindle on (M3 S${fmt(a.rpm!)})`);
        await sendStep(`M3 S${fmt(a.rpm!)}`, { timeoutMs: 15000, label: 'Spindle on' });
        return json({ spindle: 'on', rpm: a.rpm });
      });
    }),
  );

  server.registerTool(
    'start_job',
    {
      title: 'Start the job',
      description:
        'Starts the loaded program. The server applies the same gate as the UI\'s Start, plus the MCP rules: X/Y homed, the program fits ' +
        'the travel limits with the current work zero, Z top and job floor set and respected, program content allowed (validate_gcode ' +
        'with purpose "start" shows the same result), machine Idle. Before calling, go through the stage_job checklist with the person ' +
        'and get their explicit go; then pass checklist_confirmed_by_user: true.',
      inputSchema: {
        checklist_confirmed_by_user: z.literal(true).describe('The person confirmed work zero, Z0, spoilboard, clamps, bit and dust extraction'),
      },
      annotations: moves,
    },
    guarded('start_job', async () => {
      const c = motionGate();
      requireQuiet();
      const program = observer.program;
      if (!program) throw new McpError('No program is loaded');
      if (program.context?.kinetiqLeveling) throw new McpError('This is a height-map leveled program: start it from the Kinetiq UI, which checks the map');
      const gcode = program.gcode.replace(/\n%wait[^\n]*\s*$/, '\n');
      const v = validateProgram(gcode, 'start');
      if (!v.ok) return json({ started: false, blocks: v.blocks, warnings: v.warnings });
      announce(`starting "${program.name}"${v.estimate ? ` (about ${v.estimate.text})` : ''}`);
      c.command('gcode:start');
      await sleep(800);
      return json({ started: c.workflow?.state === 'running', estimate: v.estimate, warnings: v.warnings, job: jobSummary() });
    }),
  );

  server.registerTool(
    'resume_job',
    {
      title: 'Resume the job',
      description: 'Resumes a paused job (cycle start). Refused while decelerating, with the door open or in Alarm.',
      inputSchema: {},
      annotations: moves,
    },
    guarded('resume_job', async () => {
      const c = motionGate();
      const st = observer.state?.status;
      if (c.workflow?.state !== 'paused') throw new McpError('No job is paused');
      if (st?.activeState === 'Hold' && st.subState === 1) throw new McpError('Still decelerating: wait for the hold to complete');
      if (st?.activeState === 'Door' && st.subState === 1) throw new McpError('The door is open');
      if (st?.activeState === 'Alarm') throw new McpError('Alarm: stop the job, then home');
      const reason = observer.sender?.holdReason;
      announce(`resuming the job${reason?.msg ? ` (held at: ${reason.msg})` : ''}`);
      c.command('gcode:resume');
      await sleep(500);
      return json({ resumed: true, job: jobSummary() });
    }),
  );

  server.registerTool(
    'measure_travel',
    {
      title: 'Measure X or Y travel',
      description:
        `Measures the real travel of a homed axis (docs/TRAVEL_LIMITS.md): it moves slowly (${MEASURE_FEED_MM_PER_MIN} mm/min, up to ` +
        `${MEASURE_SEARCH_MM} mm) to the far limit switch, which raises ALARM:1 on purpose. Returns the measured travel. Afterwards: ` +
        'apply_travel (or dismiss_travel), then reset, unlock, backoff_travel, home. The alarm clears Z top: the person sets it again. ' +
        'Raise the bit clear first (the person confirms with confirm_z_clear when the job floor is not set).',
      inputSchema: {
        axis: z.enum(['x', 'y']),
        confirm_z_clear: z.boolean().optional(),
      },
      annotations: moves,
    },
    guarded('measure_travel', async ({ axis, confirm_z_clear }: { axis: 'x' | 'y'; confirm_z_clear?: boolean }) => {
      const c = motionGate();
      requireQuiet();
      if (!observer.limits!.homed[axis]) throw new McpError(`${axis.toUpperCase()} is not homed: home first`);
      const why = xySafety(confirm_z_clear);
      if (why) throw new McpError(why);
      return withBusy(`measuring ${axis.toUpperCase()} travel`, async () => {
        const timeout = moveTimeout(MEASURE_SEARCH_MM, MEASURE_FEED_MM_PER_MIN);
        expectAlarm(timeout);
        try {
          announce(`measuring ${axis.toUpperCase()} travel: slow move to the far switch, ALARM:1 expected`);
          c.command('travel:measure', axis);
          const deadline = Date.now() + timeout;
          await sleep(300);
          for (;;) {
            const m = observer.limits?.measure;
            if (!m) throw new SequenceError('The measurement did not start (see get_console)');
            if (m.phase === 'done' || m.phase === 'failed') {
              return json({
                measure: m,
                travel_in_use: observer.limits?.travel ?? null,
                next: m.phase === 'done'
                  ? 'apply_travel to use it (or dismiss_travel). Then reset, unlock, backoff_travel and home. Ask the person to set Z top again.'
                  : 'dismiss_travel. If the machine is in Alarm: reset, unlock, backoff_travel (if offered) and home.',
              });
            }
            if (Date.now() > deadline) {
              await haltMotion();
              throw new SequenceError('The measurement did not finish in time; the machine was stopped');
            }
            await sleep(200);
          }
        } finally {
          // Give the alarm report a moment to arrive, then any further alarm disarms again.
          setTimeout(() => expectAlarm(0), 1500);
        }
      });
    }),
  );

  server.registerTool(
    'apply_travel',
    { title: 'Use the measured travel', description: 'Saves the finished measurement as the axis travel and rebuilds the work area.', inputSchema: {}, annotations: moves },
    guarded('apply_travel', async () => {
      const c = requireController();
      if (observer.limits?.measure?.phase !== 'done') throw new McpError('No finished measurement to apply');
      c.command('travel:apply');
      await sleep(200);
      return json({ travel: observer.limits?.travel ?? null, measured: observer.limits?.measured ?? null });
    }),
  );

  server.registerTool(
    'dismiss_travel',
    { title: 'Discard the measurement', description: 'Forgets a finished or failed measurement.', inputSchema: {}, annotations: moves },
    guarded('dismiss_travel', async () => {
      requireController().command('travel:dismiss');
      return json({ dismissed: true });
    }),
  );

  server.registerTool(
    'backoff_travel',
    {
      title: 'Back off the far switch',
      description: 'After a measurement tripped the far switch (reset and unlock first, so the machine is Idle): moves the axis 5 mm toward home, off the switch.',
      inputSchema: {},
      annotations: moves,
    },
    guarded('backoff_travel', async () => {
      const c = motionGate();
      requireQuiet();
      const axis = observer.limits?.backoff;
      if (!axis) throw new McpError('No axis needs backing off');
      return withBusy(`backing ${axis.toUpperCase()} off the switch`, async () => {
        announce(`backing ${axis.toUpperCase()} off the far switch`);
        c.command('travel:backoff');
        await waitIdle(moveTimeout(5, MEASURE_FEED_MM_PER_MIN));
        return json({ position: positions(), next: 'home' });
      });
    }),
  );
}

export type { CallToolResult };
