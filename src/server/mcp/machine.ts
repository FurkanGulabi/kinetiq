/**
 * Kinetiq MCP: read-side facade over the observer and the open controller.
 *
 * Everything here is reported in millimetres (positions are converted from inches when the
 * controller reports in inches, `$13=1`). Nothing here writes to the controller.
 *
 * SERVER-ONLY.
 */
import { HOME_END, SAFETY_MARGIN_MM, type AxisKey } from '../../lib/machine/travel';
import type GrblController from '../controller/GrblController';
import { isExchangeBusy } from '../fluidnc/exchange';
import { observer } from './observer';

export const AXES: readonly AxisKey[] = ['x', 'y', 'z'];

export class McpError extends Error {}

/** The attached controller, or an McpError explaining that nothing is connected. */
export function requireController(): GrblController {
  const c = observer.controller;
  if (!c || !c.isOpen()) {
    throw new McpError('Kinetiq is not connected to the controller. Open the port in the Kinetiq UI first.');
  }
  return c;
}

/** 25.4 when the controller reports in inches (`$13=1`), else 1. */
export function reportScale(): number {
  return observer.settings?.settings?.['$13'] === '1' ? 25.4 : 1;
}

const num = (v: string | undefined, scale: number): number => (v === undefined || v === '' ? NaN : Number(v) * scale);

export type Xyz = Record<AxisKey, number>;

/** Machine position (mm); NaN per axis until reported. */
export function machinePos(): Xyz {
  const s = reportScale();
  const m = observer.state?.status?.mpos ?? {};
  return { x: num(m.x, s), y: num(m.y, s), z: num(m.z, s) };
}

/** Work position (mm). */
export function workPos(): Xyz {
  const s = reportScale();
  const w = observer.state?.status?.wpos ?? {};
  return { x: num(w.x, s), y: num(w.y, s), z: num(w.z, s) };
}

/** Work coordinate offset = machine − work (mm). */
export function workOffset(): Xyz {
  const m = machinePos();
  const w = workPos();
  return { x: m.x - w.x, y: m.y - w.y, z: m.z - w.z };
}

export function activeState(): string {
  return observer.state?.status?.activeState || '';
}

export function activeWcs(): string {
  return observer.state?.parserstate?.modal?.wcs || 'G54';
}

const round = (v: number, d = 3): number | null => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const roundXyz = (p: Xyz) => ({ x: round(p.x), y: round(p.y), z: round(p.z) });

/** A `$n` setting as a number (NaN when absent). */
export function settingNumber(key: string): number {
  const v = observer.settings?.settings?.[key];
  return v === undefined ? NaN : Number(v);
}

/** Last alarm code seen in the console since the last Idle report, if the machine is in Alarm. */
export function lastAlarm(): string | null {
  if (activeState() !== 'Alarm') return null;
  const tail = observer.consoleTail(200);
  for (let i = tail.length - 1; i >= 0; i--) {
    if (tail[i].dir === 'read' && /^ALARM:/.test(tail[i].line)) return tail[i].line;
  }
  return 'Alarm (no ALARM:N line seen since Kinetiq attached)';
}

export function statusSummary() {
  const c = observer.controller;
  if (!c || !c.isOpen()) {
    return { connected: false, message: 'Kinetiq is not connected to the controller. Open the port in the Kinetiq UI.' };
  }
  const st = observer.state?.status;
  const ps = observer.state?.parserstate;
  const limits = observer.limits;
  const sender = observer.sender;
  return {
    connected: true,
    port: observer.port,
    firmware: observer.settings?.version ? `Grbl ${observer.settings.version}` : null,
    activeState: st?.activeState || 'unknown (waiting for the first status report)',
    subState: st?.subState ?? null,
    alarm: lastAlarm(),
    workflow: observer.workflow,
    units: 'mm',
    machinePosition: roundXyz(machinePos()),
    workPosition: roundXyz(workPos()),
    workOffset: roundXyz(workOffset()),
    wcs: activeWcs(),
    modal: ps?.modal ?? null,
    tool: ps?.tool ?? null,
    spindle: { state: ps?.modal?.spindle ?? null, programmedRpm: ps?.spindle ? Number(ps.spindle) : null, liveRpm: st?.spindle ?? null },
    feed: { programmed: ps?.feedrate ? Number(ps.feedrate) * reportScale() : null, live: st?.feedrate !== undefined ? st.feedrate * reportScale() : null },
    overrides: st?.ov?.length ? { feed: st.ov[0], rapid: st.ov[1], spindle: st.ov[2] } : null,
    pins: st?.pinState ?? null,
    homed: limits?.homed ?? null,
    zTopSet: limits?.z ? limits.z.top !== null : null,
    jobFloorSet: limits?.z ? limits.z.stock !== null : null,
    feederBusy: !!(observer.feeder && (observer.feeder.pending || observer.feeder.queue > 0)),
    feederHold: observer.feeder?.hold ? observer.feeder.holdReason ?? true : false,
    program: observer.program ? { name: observer.program.name, lines: sender?.total ?? null } : null,
    settingsOperationRunning: isExchangeBusy(),
    browserUisAttached: observer.humanSockets(),
  };
}

export function geometrySummary() {
  const limits = observer.limits;
  const env = limits?.envelope ?? null;
  const travel = limits?.travel;
  const maxRate = { x: settingNumber('$110'), y: settingNumber('$111'), z: settingNumber('$112') };
  const z = limits?.z ?? null;
  const lines: string[] = [];
  lines.push(
    `Home is the ${HOME_END.x === 'max' ? 'right' : 'left'}-${HOME_END.y === 'min' ? 'front (bottom, seen from above)' : 'back (top, seen from above)'} corner, which is machine X0 Y0.`,
    `From home, X runs ${HOME_END.x === 'max' ? 'NEGATIVE to the left' : 'positive to the right'} and Y runs ${HOME_END.y === 'min' ? 'POSITIVE toward the back (up, seen from above)' : 'negative toward the front'}.`,
    'Work coordinates have the same directions as machine coordinates; only the zero point moves (G54 offset).',
    'X and Y have limit switches at both ends (hard limits): hitting one raises ALARM:1 and loses the position, so stay inside the envelope.',
    'Z has NO limit switch at either end and is never homed: too high, the spindle mount hits the Z motor; too low, the ER11 collet nut hits the table or the stock. Kinetiq only lets Claude move Z inside the Z guard: Z top (set by the person) and the job floor (from probe_z + set_stock).',
  );
  if (!env) {
    lines.push('Travel limits are OFF (KINETIQ_TRAVEL_LIMITS=off): Kinetiq does not limit jogs, and Claude motion tools are refused.');
  } else {
    lines.push(
      `Allowed X ${env.x?.min}…${env.x?.max} mm and Y ${env.y?.min}…${env.y?.max} mm machine (travel X ${travel?.x} mm ${limits?.measured.x ? 'measured' : 'DEFAULT, not measured'}, Y ${travel?.y} mm ${limits?.measured.y ? 'measured' : 'DEFAULT, not measured'}, ${SAFETY_MARGIN_MM} mm safety margin).`,
    );
    if (!limits?.measured.x || !limits?.measured.y) {
      lines.push('The default travel is a placeholder: measure the real travel (measure_travel) before relying on the work area size.');
    }
    if (z?.top == null) {
      lines.push('Z top is NOT set: Claude may not move Z. Ask the person to jog Z up to a safe high point (spindle mount clear of the Z motor) and press "Set Z top" in the Work area box.');
    } else {
      lines.push(`Z top is set at machine Z ${z.top} (ceiling ${env.z?.max} mm machine).`);
    }
    if (z?.stock) {
      lines.push(`Job floor: the bit may go ${z.stock.depth} mm below work Z0 (machine Z ${z.stock.floor}); stock ${z.stock.thickness} mm, spoilboard allowance ${z.stock.spoilboardAllowance} mm, tool stick-out ${z.stock.toolStickout} mm.`);
    } else {
      lines.push('Job floor is NOT set: Claude may not move Z down and may not start a job (probe_z on the stock top, then set_stock).');
    }
    if (z?.travel != null) lines.push(`Z travel (top stop to the collet nut on the table) is ${z.travel} mm: it only caps how far probe_z searches.`);
  }
  return {
    description: lines.join('\n'),
    homeCorner: { x: HOME_END.x === 'max' ? 'right' : 'left', y: HOME_END.y === 'min' ? 'front' : 'back' },
    directions: { xPositive: HOME_END.x === 'max' ? 'right (toward home)' : 'right', yPositive: 'back (away from the operator)' },
    envelope: env,
    homed: limits?.homed ?? null,
    travel: travel ?? null,
    travelMeasured: limits?.measured ?? null,
    z,
    maxRateMmPerMin: maxRate,
    maxSpindleRpm: settingNumber('$30'),
    minSpindleRpm: settingNumber('$31'),
    spindle: 'PWM spindle, switched with M3 S<rpm> / M5 (FluidNC waits spinup_ms itself)',
  };
}

export function jobSummary() {
  const p = observer.program;
  const s = observer.sender;
  if (!p) return { loaded: false };
  return {
    loaded: true,
    name: p.name,
    source: p.context?.kinetiqSource === 'mcp' ? 'claude (mcp)' : 'ui',
    lines: s?.total ?? null,
    sent: s?.sent ?? null,
    received: s?.received ?? null,
    workflow: observer.workflow,
    hold: s?.hold ?? false,
    holdReason: s?.holdReason ?? null,
    startedAt: s?.startTime ? new Date(s.startTime).toISOString() : null,
    finishedAt: s?.finishTime ? new Date(s.finishTime).toISOString() : null,
    elapsedSeconds: s?.elapsedTime ? Math.round(s.elapsedTime / 1000) : 0,
    remainingSeconds: s?.remainingTime ? Math.round(s.remainingTime / 1000) : null,
  };
}

/** Why the controller is not free for a new command, or null. Same family as macroRunRefusal. */
export function quietRefusal(opts: { allowAlarm?: boolean } = {}): string | null {
  const c = requireController();
  if (c.workflow?.state !== 'idle') return 'A job is running or paused';
  if (c.exclusive || isExchangeBusy()) return 'A settings operation is using the serial port';
  const feeder = c.feeder!;
  if (feeder.state.hold) return 'Earlier commands are held (M0/M1/M6): Reset clears them';
  if (feeder.size() > 0 || feeder.isPending()) return 'Earlier commands are still being sent: wait for them to finish';
  const runner = c.runner!;
  const active = runner.state.status?.activeState || '';
  if (!active) return 'Waiting for controller status';
  if (runner.isAlarm()) return opts.allowAlarm ? null : 'The machine is in Alarm: Home or Unlock first';
  if (!runner.isIdle()) return `The machine is ${active}: wait until it is Idle`;
  return null;
}
