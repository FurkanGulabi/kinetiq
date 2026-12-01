/**
 * Does a program fit inside the travel limits with the current work zero?
 *
 * The pure core of the Job widget's check (derive.ts `programFitView`) and of Kinetiq MCP's
 * `validate_gcode` / `start_job` (src/server/mcp). One rule, two callers: the UI and the backend
 * pass the same values and get the same answer.
 *
 * Pure and dependency-free apart from the toolpath parser and the travel module (relative imports,
 * so the server build can use it). All values are millimetres; positions are machine coordinates.
 */
import { toolpathFor } from '../gcode/toolpath';
import { AXIS_KEYS, checkFit, type AxisKey, type MachineLimits } from './travel';

export interface ProgramFit {
  /** Set when the job must not start: not homed, or it does not fit. */
  blocks: string | null;
  /** 'off' = travel limits off or no program. */
  status: 'off' | 'unknown' | 'fits' | 'overflow';
  /** Sides the program exceeds, e.g. "X− by 12.5 mm". */
  overflows: string[];
  /** Parts of the program the check cannot cover (not blocking; the firmware's soft limits still apply). */
  unchecked: string[];
}

export interface FitInput {
  gcode: string | null | undefined;
  limits: Pick<MachineLimits, 'envelope' | 'homed' | 'z'> | null | undefined;
  /** Work offset, machine − work (mm); null while unknown. */
  wco: Record<AxisKey, number> | null;
  /** Machine position (mm), for relative moves at the start of a program; null while unknown. */
  machinePos: Record<AxisKey, number> | null;
  /** Active work coordinate system, e.g. 'G54'. */
  wcs: string;
}

export const NO_FIT: ProgramFit = { blocks: null, status: 'off', overflows: [], unchecked: [] };

/** Says which Z limit a Z overflow crosses (the envelope's Z range is the Z guard). */
function explainZ(overflow: string, limits: FitInput['limits']): string {
  if (overflow.startsWith('Z+')) return `${overflow} (above the Z ceiling under Z top)`;
  if (overflow.startsWith('Z−')) return limits?.z?.stock ? `${overflow} (below the job floor)` : `${overflow} (below the Z range)`;
  return overflow;
}

export function programFit(input: FitInput): ProgramFit {
  const envelope = input.limits?.envelope;
  const gcode = input.gcode;
  if (!envelope || !gcode) return NO_FIT;

  const limited = AXIS_KEYS.filter((a) => envelope[a] !== null);
  const notHomed = limited.filter((a) => !input.limits?.homed[a]);
  if (notHomed.length) {
    const names = notHomed.map((a) => a.toUpperCase()).join(' and ');
    return { blocks: `Home the machine first: ${names} is not homed, so the job cannot be checked against the travel limits`, status: 'unknown', overflows: [], unchecked: [] };
  }
  const wco = input.wco;
  if (!wco || !limited.every((a) => Number.isFinite(wco[a]))) {
    return { blocks: 'Waiting for the work position', status: 'unknown', overflows: [], unchecked: [] };
  }

  const tp = toolpathFor(gcode);
  // A program with relative moves from its start is checked from where the machine is now.
  const start = tp.startBounds ? input.machinePos : null;
  const fit = checkFit({ ...tp, bounds: tp.fitBounds }, envelope, wco, input.wcs, start ?? undefined);
  const overflows = fit.overflows.map((o) => explainZ(o, input.limits));
  return {
    blocks: fit.fits ? null : `Does not fit in the travel limits: ${overflows.join(', ')}. Move the work zero or the job.`,
    status: fit.fits ? 'fits' : 'overflow',
    overflows,
    unchecked: fit.unchecked,
  };
}

/** Cache key for the inputs that change the answer (the G-code is compared separately, by identity). */
export function fitKey(input: FitInput): string {
  const envelope = input.limits?.envelope;
  if (!envelope) return 'off';
  const limited = AXIS_KEYS.filter((a) => envelope[a] !== null);
  const r = (v: number | undefined) => (v === undefined || !Number.isFinite(v) ? 'n' : v.toFixed(3));
  const homed = limited.map((a) => (input.limits?.homed[a] ? 1 : 0)).join('');
  const env = limited.map((a) => `${r(envelope[a]?.min)}:${r(envelope[a]?.max)}`).join(',');
  const wco = input.wco ? limited.map((a) => r(input.wco![a])).join(',') : '';
  const start = input.machinePos ? limited.map((a) => r(input.machinePos![a])).join(',') : '';
  return `${input.wcs}|${homed}|${env}|${wco}|${start}`;
}
