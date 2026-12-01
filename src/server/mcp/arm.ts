/**
 * Kinetiq MCP: the arm switch and the "one mover at a time" flag.
 *
 *   armed   Claude may move the machine. Set only by the person, with the switch in the UI's top bar
 *           (`mcp:arm`), and only at KINETIQ_MCP=motion. Off at every start, when the port closes,
 *           and when the machine goes into Alarm (an alarm that is already there when the switch is
 *           turned on does not count, so Claude can home after a restart).
 *   busy    the label of the motion tool running now ("jogging Z"); the UI blocks its own line
 *           sequences meanwhile (derive.ts busyReason), and a second motion tool is refused.
 *
 * Both go to every attached client as `mcp:state` (and on attach, GrblController.addConnection).
 *
 * SERVER-ONLY. Kept free of controller imports: GrblController and commands.ts import it.
 */
import logger from '../logger';
import type { McpState } from '../protocol';
import { MCP_LEVEL } from './config';
import { observer } from './observer';

const log = logger('mcp');

let armed = false;
let busy: string | null = null;
let lastActive = '';
let wired = false;
/** Until this time an alarm is expected (travel measurement trips the far switch) and does not disarm. */
let alarmExpectedUntil = 0;

/** A tool that trips an alarm on purpose (measure_travel) announces it, so the switch stays on. */
export function expectAlarm(ms: number): void {
  alarmExpectedUntil = Date.now() + ms;
}

export function mcpState(): McpState {
  return { level: MCP_LEVEL, armed, busy };
}

export function isArmed(): boolean {
  return armed;
}

export function busyLabel(): string | null {
  return busy;
}

function broadcast(): void {
  observer.controller?.emit('mcp:state', mcpState());
}

/** The person's switch (or a disarm trigger). Arming is refused below KINETIQ_MCP=motion. */
export function setArmed(next: boolean, why: string): void {
  if (next && MCP_LEVEL !== 'motion') {
    log.warn(`Arm refused: KINETIQ_MCP is ${MCP_LEVEL}, not motion`);
    broadcast();
    return;
  }
  if (armed === next) {
    broadcast();
    return;
  }
  armed = next;
  log.info(`Claude ${armed ? 'may now move' : 'may no longer move'} the machine (${why})`);
  observer.controller?.emit('serialport:read', `[MSG:${armed ? 'INFO' : 'WARN'}: Kinetiq MCP: Claude ${armed ? 'may move the machine' : 'may no longer move the machine'} (${why})]`);
  broadcast();
}

/** Marks a motion tool as running; returns false when another one already is. */
export function beginBusy(label: string): boolean {
  if (busy) return false;
  busy = label;
  broadcast();
  return true;
}

export function updateBusy(label: string): void {
  if (!busy) return;
  busy = label;
  broadcast();
}

export function endBusy(): void {
  if (!busy) return;
  busy = null;
  broadcast();
}

/** Hooks the disarm triggers to the observer. Called once by startMcp. */
export function wireArm(): void {
  if (wired) return;
  wired = true;
  observer.on('attach', () => {
    lastActive = '';
    broadcast();
  });
  observer.on('detach', () => {
    lastActive = '';
    busy = null;
    if (armed) {
      armed = false;
      log.info('Claude may no longer move the machine (the port closed)');
    }
  });
  observer.on('controller:state', (_type: unknown, state: { status?: { activeState?: string } }) => {
    const active = state?.status?.activeState ?? '';
    if (active === 'Alarm' && lastActive !== '' && lastActive !== 'Alarm' && armed && Date.now() > alarmExpectedUntil) {
      setArmed(false, 'the machine went into Alarm');
    }
    if (active) lastActive = active;
  });
}
