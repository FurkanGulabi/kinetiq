/**
 * Kinetiq MCP: step-by-step line sending on the server (the backend twin of lib/cnc/lineSequence.ts).
 *
 * Each line goes through the Feeder on its own (`command('gcode')`, so the feeder filter and
 * TravelGuard apply exactly as for the UI) and the next is sent only after its `ok`. A step fails
 * on `error:N`, `ALARM:N`, a probe report without contact, a jog TravelGuard refused, a timeout or
 * a closed port. Queueing several lines at once would be unsafe: the Feeder keeps sending after an
 * `error:`, so a refused move would not stop the rest.
 *
 * SERVER-ONLY.
 */
import { McpError, requireController } from './machine';
import { observer } from './observer';

export const MCP_SENDER = 'kinetiq-mcp';

export interface StepResult {
  /** Contact point from `[PRB:x,y,z:1]` (machine, as reported), when the step probed. */
  contact: { x: number; y: number; z: number } | null;
  /** Kinetiq messages seen while the step ran (e.g. "Jog shortened to the travel limit (…)"). */
  notes: string[];
}

export class SequenceError extends McpError {
  constructor(message: string, readonly hint: string | null = null) {
    super(hint ? `${message}. ${hint}` : message);
  }
}

export function hintFor(line: string): string | null {
  if (/^ALARM:5/.test(line)) return 'No contact within the allowed travel: check the clip and the plate, or start closer to the surface';
  if (/^ALARM:4/.test(line)) return 'The probe was already touching when the move started: check the clip';
  if (/^ALARM:1/.test(line)) return 'A limit switch was hit: the position is lost. Reset, Unlock, move off the switch and Home';
  if (/^error:9\b/.test(line)) return 'The controller is locked (Alarm): Home or Unlock first';
  if (/^error:15\b/.test(line)) return 'The firmware refused the jog: it would exceed its soft limits';
  if (/^ALARM:/.test(line)) return 'The controller is in Alarm and the position may be lost';
  return null;
}

/** Time allowance for a feed move of `mm` at `feed` mm/min: 1.5× the nominal time plus 5 s. */
export function moveTimeout(mm: number, feed: number): number {
  return Math.ceil((Math.abs(mm) / Math.max(feed, 1)) * 60000 * 1.5) + 5000;
}

/** Sends one line through the Feeder and resolves on its `ok`. */
export function sendStep(line: string, opts: { timeoutMs: number; probe?: boolean; label?: string }): Promise<StepResult> {
  const controller = requireController();
  const label = opts.label ?? line;
  return new Promise((resolve, reject) => {
    let contact: StepResult['contact'] = null;
    let touched = false;
    const notes: string[] = [];
    const finish = (err: Error | null) => {
      clearTimeout(timer);
      observer.off('line', onLine);
      observer.off('detach', onDetach);
      if (err) reject(err);
      else resolve({ contact, notes });
    };
    const onDetach = () => finish(new SequenceError(`${label}: the connection to the controller was lost`));
    const onLine = (raw: string) => {
      const l = raw.trim();
      const prb = /^\[PRB:([^:\]]+):(\d)\]/.exec(l);
      if (prb) {
        touched = prb[2] === '1';
        const [x, y, z] = prb[1].split(',').map(Number);
        contact = [x, y, z].every(Number.isFinite) ? { x, y, z } : null;
        if (!touched) finish(new SequenceError(`${label}: the probe did not touch`, hintFor('ALARM:5')));
        return;
      }
      if (/^\[MSG:WARN: Kinetiq: jog not sent\./.test(l)) {
        finish(new SequenceError(`${label}: ${l.replace(/^\[MSG:WARN: Kinetiq: /, '').replace(/\]$/, '')}`));
        return;
      }
      if (/^\[MSG:INFO: Kinetiq: Jog shortened/.test(l)) {
        notes.push(l.replace(/^\[MSG:INFO: Kinetiq: /, '').replace(/\]$/, ''));
        return;
      }
      if (l === 'ok') {
        if (opts.probe && (!touched || !contact)) finish(new SequenceError(`${label}: no contact was reported`, hintFor('ALARM:5')));
        else finish(null);
        return;
      }
      if (/^error:/i.test(l) || /^ALARM:/i.test(l)) {
        finish(new SequenceError(`${label} failed: ${l}`, hintFor(l)));
      }
    };
    const timer = setTimeout(
      () => finish(new SequenceError(`${label}: no reply from the controller in time`, 'The move may still be running: use Hold or Reset if needed')),
      opts.timeoutMs,
    );
    observer.on('line', onLine);
    observer.on('detach', onDetach);
    controller.command('gcode', line, { __sender__: MCP_SENDER });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits until the machine has been seen moving (or `settleMs` passed) and is Idle again. Rejects on
 * Alarm, a closed port or the timeout.
 */
export async function waitIdle(
  timeoutMs: number,
  opts: { settleMs?: number; moving?: string[]; alarmGraceMs?: number } = {},
): Promise<void> {
  const moving = opts.moving ?? ['Run', 'Jog', 'Home', 'Hold'];
  const settle = opts.settleMs ?? 600;
  const start = Date.now();
  let sawMotion = false;
  for (;;) {
    if (!observer.controller?.isOpen()) throw new SequenceError('The connection to the controller was lost');
    const active = observer.state?.status?.activeState ?? '';
    if (moving.includes(active)) sawMotion = true;
    // Kinetiq: a command sent from Alarm (homing) leaves the status at Alarm until the controller
    // reports the new state. That Alarm is the old one: tolerate it until motion is seen or the
    // grace time has passed.
    const oldAlarm = !sawMotion && Date.now() - start < (opts.alarmGraceMs ?? 0);
    if (active === 'Alarm' && !oldAlarm) {
      const tail = observer.consoleTail(20).reverse().find((e) => /^ALARM:/.test(e.line));
      throw new SequenceError(`The machine went into Alarm${tail ? ` (${tail.line})` : ''}`, tail ? hintFor(tail.line) : null);
    }
    if (active === 'Idle' && (sawMotion || Date.now() - start >= settle)) return;
    if (Date.now() - start > timeoutMs) throw new SequenceError('The move did not finish in time', 'Use Hold or Reset if the machine is still moving');
    await sleep(100);
  }
}

/** Stops whatever is moving: feed hold, then a soft reset (as the UI's probe cancel does). */
export async function haltMotion(): Promise<void> {
  const c = observer.controller;
  if (!c?.isOpen()) return;
  c.command('feedhold');
  await sleep(400);
  c.command('reset');
}
