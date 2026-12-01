/**
 * Kinetiq travel limits, backend side (src/lib/machine/travel.ts has the envelope and the rules).
 *
 * The backend keeps jogs inside the work-area envelope itself (the limit switches at both ends
 * of X and Y are the hardware layer):
 *
 *   homed     which axes have a known machine position: set when a homing cycle the backend saw
 *             start (`$H`, `$HX`, …) ends in Idle; cleared when FluidNC restarts or raises an
 *             alarm that loses position.
 *   jogs      every `$J=` line (Feeder: jog pad, Go to, macros; and `writeln`: console) goes
 *             through `filterJog`: passed, shortened to the edge of the envelope, or dropped.
 *
 * Program lines are not rewritten: the UI refuses to start a job that does not fit (derive.ts),
 * and the firmware's own soft limits (`soft_limits: true`, `max_travel_mm`) are the last line.
 *
 *   measure   "reverse homing": `travel:measure` sends one slow jog to the far end of a homed axis,
 *             past the envelope, and reads the machine position after the far switch raises the
 *             hard-limit alarm. `travel:apply` saves it as the axis travel (config `kinetiq.travel`)
 *             and rebuilds the envelope. `travel:backoff` then moves the axis off the switch.
 *   Z guard   Z has no switch: `z:setTop` takes the current machine Z as Z top (the person jogged
 *             there), which gives Z a range (`homed.z`); `z:setStock` adds the job floor below the
 *             probed work Z0; `z:setTravel` saves the Z travel (config `kinetiq.zTravel`, coarse
 *             floor only). Z top and the job floor are lost like the homed state; the job floor
 *             also when work Z0 changes. See src/lib/machine/travel.ts, "Z guard".
 *
 * `KINETIQ_TRAVEL_LIMITS=off` turns all of it off (other machines, the fake controller scenarios).
 */
import {
  AXIS_KEYS,
  backoffJogLine,
  coarseFloor,
  stockSetup,
  validZTravel,
  Z_TOP_MARGIN_MM,
  homingAxes,
  limitJog,
  machineEnvelope,
  measureJogLine,
  MEASURE_SEARCH_MM,
  TRAVEL_LIMIT_MM,
  travelFromPosition,
  validTravel,
  type AxisKey,
  type Envelope,
  type Homed,
  type LimitedAxis,
  type MachineLimits,
  type StockInput,
  type StockSetup,
  type TravelMeasure,
  type TravelMm,
  type ZLimits,
} from '../../lib/machine/travel';
import config from '../config/ConfigStore';
import logger from '../logger';
import { WORKFLOW_STATE_IDLE } from '../streaming/Workflow';
import type GrblController from './GrblController';

const log = logger('controller:TravelGuard');

/** Alarms after which the machine position is still valid: soft limit (2), probe fail (4, 5). */
const POSITION_KEPT_ALARMS = new Set([2, 4, 5]);
/** A banner this soon after our own soft reset is that reset, not a restart of the controller. */
const SOFT_RESET_WINDOW_MS = 5000;
/** With no Jog state seen, a queued jog target is dropped this long after the last jog was sent. */
const JOG_TARGET_STALE_MS = 1000;

const enabled = !/^(off|0|false|no)$/i.test(process.env.KINETIQ_TRAVEL_LIMITS ?? '');

/** Config key of the measured travel, `{ x?: number, y?: number }` in mm. */
const TRAVEL_CONFIG_KEY = 'kinetiq.travel';
/** A measuring jog that has not shown the Jog state this long after it was sent did not start. */
const MEASURE_START_MS = 3000;
/** Config key of the Z travel (mm): top stop to the collet nut on the table. */
const Z_TRAVEL_CONFIG_KEY = 'kinetiq.zTravel';
/** A work Z0 that moved by more than this clears the job floor (mm). */
const WORK_Z0_TOLERANCE_MM = 0.01;

function savedZTravel(): number | null {
  const v = config.get<unknown>(Z_TRAVEL_CONFIG_KEY);
  return validZTravel(v) ? v : null;
}

/** Result of a Z guard command: null when done, else why it was refused. */
export type ZCommandResult = string | null;

/** Saved travel values that pass validation. */
function savedTravel(): Partial<TravelMm> {
  const saved = config.get<Record<string, unknown>>(TRAVEL_CONFIG_KEY, {}) ?? {};
  const out: Partial<TravelMm> = {};
  if (validTravel(saved.x)) out.x = saved.x;
  if (validTravel(saved.y)) out.y = saved.y;
  return out;
}

export default class TravelGuard {
  private saved: Partial<TravelMm> = enabled ? savedTravel() : {};
  private travel: TravelMm = { ...TRAVEL_LIMIT_MM, ...this.saved };
  envelope: Envelope | null = enabled ? machineEnvelope(this.travel) : null;

  // Z guard
  private zTop: number | null = null;
  private zTravel: number | null = enabled ? savedZTravel() : null;
  private stock: StockSetup | null = null;

  private measure: TravelMeasure | null = null;
  private measureSentAt = 0;
  private sawMeasureJog = false;
  private backoffAxis: LimitedAxis | null = null;
  /** A jog line the guard sent itself (measure, back off): passes filterJog once, unchecked. */
  private passLine: string | null = null;

  private homed: Homed = { x: false, y: false, z: false };
  /** Axes of the homing cycle in progress, and whether the Home state was seen for it. */
  private homing: AxisKey[] | null = null;
  private sawHome = false;
  private lastSoftResetAt = 0;
  /** Where the jogs already sent will end (machine, mm); null when nothing is queued. */
  private jogTarget: Record<AxisKey, number> | null = null;
  private lastJogAt = 0;
  private sawJog = false;

  constructor(private controller: GrblController) {}

  toJSON(): MachineLimits {
    return {
      envelope: this.envelope,
      homed: { ...this.homed },
      travel: { ...this.travel },
      measured: { x: this.saved.x !== undefined, y: this.saved.y !== undefined },
      measure: this.measure ? { ...this.measure } : null,
      backoff: this.backoffAxis,
      z: this.zLimits(),
    };
  }

  zLimits(): ZLimits {
    return {
      top: this.zTop,
      travel: this.zTravel,
      coarseFloor: coarseFloor(this.zTop, this.zTravel),
      stock: this.stock ? { ...this.stock } : null,
    };
  }

  /** Rebuilds the envelope after the travel or the Z guard changed (limits on only). */
  private rebuildEnvelope(): void {
    if (!this.envelope) return;
    this.envelope = machineEnvelope(this.travel, this.zLimits());
    this.homed.z = this.zTop !== null;
  }

  private emitLimits(): void {
    this.controller.emit('machine:limits', this.toJSON());
  }

  private say(level: 'INFO' | 'WARN', text: string): void {
    this.controller.emit('serialport:read', `[MSG:${level}: Kinetiq: ${text}]`);
  }

  private setMeasure(next: TravelMeasure | null): void {
    this.measure = next;
    if (next?.phase === 'failed') {
      log.warn(`Travel measurement of ${next.axis} failed: ${next.message}`);
      this.say('WARN', `travel measurement of ${next.axis.toUpperCase()} failed. ${next.message}`);
    } else if (next?.phase === 'done') {
      log.info(`Travel measured: ${next.axis} = ${next.travelMm} mm`);
      this.say('INFO', `${next.axis.toUpperCase()} travel measured: ${next.travelMm} mm`);
    }
    this.emitLimits();
  }

  /** Machine position of an axis in mm, from the last status report (NaN when unknown). */
  private machineMm(axis: AxisKey): number {
    const runner = this.controller.runner;
    if (!runner) return NaN;
    const scale = runner.settings.settings?.['$13'] === '1' ? 25.4 : 1;
    const v = runner.getMachinePosition()[axis];
    return v === undefined || v === '' ? NaN : Number(v) * scale;
  }

  /** `travel:measure`: slow jog to the far switch of a homed axis. */
  startMeasure(axis: unknown): void {
    if (axis !== 'x' && axis !== 'y') {
      return;
    }
    const refuse = (why: string) => {
      log.warn(`Travel measurement of ${axis} refused: ${why}`);
      this.say('WARN', `travel measurement not started. ${why}`);
    };
    if (!this.envelope) return refuse('Travel limits are off');
    if (this.measure && (this.measure.phase === 'moving' || this.measure.phase === 'tripped')) return refuse('A measurement is already running');
    if (!this.homed[axis]) return refuse(`${axis.toUpperCase()} is not homed: home the machine first`);
    const runner = this.controller.runner;
    if (!runner?.isIdle() || this.controller.workflow?.state !== WORKFLOW_STATE_IDLE) return refuse('The machine must be idle with no job running');

    const line = measureJogLine(axis);
    this.backoffAxis = null;
    this.jogTarget = null;
    this.measureSentAt = Date.now();
    this.sawMeasureJog = false;
    this.passLine = line;
    log.info(`Measuring ${axis} travel: ${line}`);
    this.setMeasure({ axis, phase: 'moving' });
    this.controller.writeln(line);
  }

  /** `travel:apply`: save the measured travel and use it for the envelope. */
  applyMeasure(): void {
    const m = this.measure;
    if (!this.envelope || !m || m.phase !== 'done' || !validTravel(m.travelMm)) {
      return;
    }
    this.saved = { ...this.saved, [m.axis]: m.travelMm };
    config.set(TRAVEL_CONFIG_KEY, { ...this.saved });
    this.travel = { ...TRAVEL_LIMIT_MM, ...this.saved };
    this.rebuildEnvelope();
    log.info(`Travel saved: ${m.axis} = ${m.travelMm} mm`);
    this.say('INFO', `${m.axis.toUpperCase()} travel set to ${m.travelMm} mm`);
    this.measure = null;
    this.emitLimits();
  }

  /** `travel:dismiss`: forget a finished or failed measurement. */
  dismissMeasure(): void {
    if (this.measure && (this.measure.phase === 'done' || this.measure.phase === 'failed')) {
      this.measure = null;
      this.emitLimits();
    }
  }

  /** `travel:backoff`: move the axis a few mm off its far switch, toward home (it is not homed after the alarm). */
  backoff(): void {
    const axis = this.backoffAxis;
    if (!this.envelope || !axis) {
      return;
    }
    const runner = this.controller.runner;
    if (!runner?.isIdle() || this.controller.workflow?.state !== WORKFLOW_STATE_IDLE) {
      this.say('WARN', 'back off not sent. Reset and Unlock first, so the machine is Idle');
      return;
    }
    const line = backoffJogLine(axis);
    this.passLine = line;
    log.info(`Backing ${axis} off the far switch: ${line}`);
    this.controller.writeln(line);
  }

  /** Machine Z of work Z0 (the work offset), mm; NaN when unknown. */
  private workZ0(): number {
    const runner = this.controller.runner;
    if (!runner) return NaN;
    const scale = runner.settings.settings?.['$13'] === '1' ? 25.4 : 1;
    const m = runner.getMachinePosition().z;
    const w = runner.getWorkPosition().z;
    if (m === undefined || m === '' || w === undefined || w === '') return NaN;
    return (Number(m) - Number(w)) * scale;
  }

  private zIdleRefusal(): string | null {
    if (!this.envelope) return 'Travel limits are off';
    const runner = this.controller.runner;
    if (!runner?.isIdle() || this.controller.workflow?.state !== WORKFLOW_STATE_IDLE) return 'The machine must be Idle with no job running';
    return null;
  }

  private zDone(message: string): ZCommandResult {
    log.info(message);
    this.say('INFO', message);
    this.emitLimits();
    return null;
  }

  private zRefuse(what: string, why: string): ZCommandResult {
    log.warn(`${what} refused: ${why}`);
    this.say('WARN', `${what} refused. ${why}`);
    return why;
  }

  /** `z:setTop`: the current machine Z becomes Z top. The person jogged Z to a safe high point. */
  setZTop(): ZCommandResult {
    const busy = this.zIdleRefusal();
    if (busy) return this.zRefuse('Set Z top', busy);
    const z = this.machineMm('z');
    if (!Number.isFinite(z)) return this.zRefuse('Set Z top', 'The Z position is not known yet');
    this.zTop = Number(z.toFixed(3));
    // The job floor is in machine coordinates and stays valid unless it is no longer below the ceiling.
    if (this.stock && this.stock.workZ0 >= this.zTop - Z_TOP_MARGIN_MM) this.stock = null;
    this.rebuildEnvelope();
    return this.zDone(`Z top set at machine Z ${this.zTop}: Z is limited to ${Z_TOP_MARGIN_MM} mm below it`);
  }

  /** `z:clearTop`: forget Z top (and the job floor with it). */
  clearZTop(): ZCommandResult {
    if (this.zTop === null) return null;
    this.zTop = null;
    this.stock = null;
    this.rebuildEnvelope();
    return this.zDone('Z top cleared: Z is not limited');
  }

  /** `z:setTravel`: save the Z travel (mm), or forget it with null. */
  setZTravel(mm: unknown): ZCommandResult {
    if (!this.envelope) return this.zRefuse('Z travel', 'Travel limits are off');
    if (mm === null) {
      this.zTravel = null;
      config.unset(Z_TRAVEL_CONFIG_KEY);
      return this.zDone('Z travel cleared');
    }
    if (!validZTravel(mm)) return this.zRefuse('Z travel', 'It must be a number from 10 to 500 mm');
    this.zTravel = Number(mm.toFixed(1));
    config.set(Z_TRAVEL_CONFIG_KEY, this.zTravel);
    return this.zDone(`Z travel set to ${this.zTravel} mm`);
  }

  /** `z:setStock`: the job floor below the current work Z0 (probe the stock top first). */
  setStock(input: unknown): ZCommandResult {
    const busy = this.zIdleRefusal();
    if (busy) return this.zRefuse('Job floor', busy);
    const raw = (input && typeof input === 'object' ? input : {}) as Partial<StockInput>;
    const setup = stockSetup(
      { thickness: Number(raw.thickness), spoilboardAllowance: Number(raw.spoilboardAllowance), toolStickout: Number(raw.toolStickout) },
      this.zLimits(),
      this.workZ0(),
    );
    if (typeof setup === 'string') return this.zRefuse('Job floor', setup);
    this.stock = setup;
    this.rebuildEnvelope();
    return this.zDone(`Job floor set: the bit may go ${setup.depth} mm below work Z0 (machine Z ${setup.floor})`);
  }

  /** `z:clearStock`: forget the job floor. */
  clearStock(): ZCommandResult {
    if (!this.stock) return null;
    this.stock = null;
    this.rebuildEnvelope();
    return this.zDone('Job floor cleared');
  }

  /** Position lost (restart, alarm): Z top and the job floor go with it. */
  private loseZ(why: string): void {
    if (this.zTop === null && !this.stock) return;
    this.zTop = null;
    this.stock = null;
    this.rebuildEnvelope();
    log.warn(`Z top cleared: ${why}`);
    this.say('WARN', `Z top and job floor cleared (${why}). Set Z top again before moving Z`);
    this.emitLimits();
  }

  private setHomed(axes: readonly AxisKey[], value: boolean): void {
    let changed = false;
    for (const a of axes) {
      if (this.homed[a] !== value) {
        this.homed[a] = value;
        changed = true;
      }
    }
    if (changed) {
      this.controller.emit('machine:limits', this.toJSON());
    }
  }

  /** Every line or real-time byte on its way to the port (SerialConnection writeFilter). */
  onWrite(data: string): void {
    if (!this.envelope) {
      return;
    }
    if (data.includes('\x18')) {
      this.lastSoftResetAt = Date.now();
      this.jogTarget = null;
      return;
    }
    const axes = homingAxes(data, this.envelope);
    if (axes) {
      // The position of these axes is undefined until the cycle has finished.
      this.setHomed(axes, false);
      if (this.backoffAxis && axes.includes(this.backoffAxis)) {
        this.backoffAxis = null;
        this.emitLimits();
      }
      this.homing = axes;
      this.sawHome = false;
      this.jogTarget = null;
    }
  }

  onStatus(activeState: string | undefined): void {
    if (!this.envelope || !activeState) {
      return;
    }

    if (this.stock) {
      const workZ0 = this.workZ0();
      if (Number.isFinite(workZ0) && Math.abs(workZ0 - this.stock.workZ0) > WORK_Z0_TOLERANCE_MM) {
        this.stock = null;
        this.rebuildEnvelope();
        log.info('Job floor cleared: work Z0 changed');
        this.say('INFO', 'job floor cleared because work Z0 changed. Set the stock again');
        this.emitLimits();
      }
    }

    const m = this.measure;
    if (m?.phase === 'tripped') {
      // The first report after the hard-limit alarm: where the far switch stopped the axis.
      const pos = this.machineMm(m.axis);
      const travel = Number.isFinite(pos) ? travelFromPosition(m.axis, pos) : NaN;
      if (validTravel(travel)) {
        this.setMeasure({ ...m, phase: 'done', travelMm: travel });
      } else {
        this.setMeasure({ ...m, phase: 'failed', message: `The position after the stop (${pos} mm) is not a plausible travel` });
      }
    } else if (m?.phase === 'moving') {
      if (activeState === 'Jog') {
        this.sawMeasureJog = true;
      } else if (activeState === 'Idle' && (this.sawMeasureJog || Date.now() - this.measureSentAt > MEASURE_START_MS)) {
        this.setMeasure({
          ...m,
          phase: 'failed',
          message: this.sawMeasureJog
            ? `The move ended without hitting a limit switch (stopped, or no switch within ${MEASURE_SEARCH_MM} mm)`
            : 'The controller did not start the move',
        });
      }
    }

    if (this.homing) {
      if (activeState === 'Home') {
        this.sawHome = true;
      } else if (activeState === 'Alarm') {
        this.homing = null;
      } else if (activeState === 'Idle' && this.sawHome) {
        const axes = this.homing;
        this.homing = null;
        log.info(`Homed: ${axes.join(', ')}`);
        this.setHomed(axes, true);
      }
    }

    if (this.jogTarget) {
      if (activeState === 'Jog') {
        this.sawJog = true;
      } else if (this.sawJog || Date.now() - this.lastJogAt > JOG_TARGET_STALE_MS) {
        // The queued jogs have finished or were cancelled: the reported position is the truth again.
        this.jogTarget = null;
      }
    }
  }

  onAlarm(code: number | undefined): void {
    this.jogTarget = null;
    if (this.measure?.phase === 'moving') {
      if (code === 1) {
        // The far switch: the position is read from the next status report (onStatus).
        this.backoffAxis = this.measure.axis;
        this.measure = { ...this.measure, phase: 'tripped' };
        this.emitLimits();
      } else {
        this.setMeasure({ ...this.measure, phase: 'failed', message: `ALARM:${code ?? '?'} instead of the hard limit` });
      }
    }
    if (code !== undefined && POSITION_KEPT_ALARMS.has(code)) {
      return;
    }
    this.homing = null;
    this.loseZ(`ALARM:${code ?? '?'}`);
    this.setHomed(AXIS_KEYS, false);
  }

  /** The startup banner: after our own soft reset the position is kept, after a restart it is not. */
  onStartup(): void {
    this.jogTarget = null;
    this.homing = null;
    if (Date.now() - this.lastSoftResetAt > SOFT_RESET_WINDOW_MS) {
      this.loseZ('the controller restarted');
      this.setHomed(AXIS_KEYS, false);
    }
  }

  /**
   * A line about to be sent. Returns it unchanged when it is not a jog or stays inside the
   * envelope, a shortened jog when it would leave it, or null when it must not be sent (the reason
   * goes to the clients as a `[MSG:…]` line in the console).
   */
  filterJog(line: string): string | null {
    if (!this.envelope) {
      return line;
    }
    if (this.passLine !== null && line.trim() === this.passLine) {
      this.passLine = null;
      return line;
    }
    if (this.measure?.phase === 'moving' && /^\$J\s*=/i.test(line.trim())) {
      this.say('WARN', 'jog not sent. A travel measurement is running: stop it first');
      return null;
    }
    const runner = this.controller.runner;
    if (!runner) {
      return line;
    }

    const reportScale = runner.settings.settings?.['$13'] === '1' ? 25.4 : 1;
    const mpos = runner.getMachinePosition();
    const wpos = runner.getWorkPosition();
    const from = {} as Record<AxisKey, number>;
    const wco = {} as Record<AxisKey, number>;
    for (const a of AXIS_KEYS) {
      const m = mpos[a] === undefined || mpos[a] === '' ? NaN : Number(mpos[a]) * reportScale;
      const w = wpos[a] === undefined || wpos[a] === '' ? NaN : Number(wpos[a]) * reportScale;
      from[a] = this.jogTarget ? this.jogTarget[a] : m;
      wco[a] = m - w;
    }
    const modal = runner.getModalGroup();

    const decision = limitJog(line, {
      envelope: this.envelope,
      homed: this.homed,
      from,
      wco,
      modalInches: modal.units === 'G20',
      modalRelative: modal.distance === 'G91',
    });
    if (!decision) {
      return line;
    }
    if (decision.action === 'block') {
      log.warn(`Jog blocked: ${decision.message}: ${line}`);
      this.controller.emit('serialport:read', `[MSG:WARN: Kinetiq: jog not sent. ${decision.message}]`);
      return null;
    }

    this.jogTarget = decision.target;
    this.lastJogAt = Date.now();
    this.sawJog = false;
    if (decision.action === 'shorten') {
      log.info(`${decision.message}: ${line} -> ${decision.line}`);
      this.controller.emit('serialport:read', `[MSG:INFO: Kinetiq: ${decision.message}]`);
      return decision.line;
    }
    return line;
  }
}
