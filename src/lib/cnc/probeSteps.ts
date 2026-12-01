/**
 * The Z probe's line list, shared by the Probe Z widget (probe.ts) and Kinetiq MCP `probe_z`
 * (src/server/mcp), so both send exactly the same lines. Pure and dependency-free apart from the
 * command builders (no browser imports: the server build uses it).
 *
 *   1. G21 G91                     millimetres, relative moves
 *   2. G38.2 Z-<maxTravel> F<fast> probe down until the plate is touched (must report contact)
 *   3. G0 Z<backoff>               lift off the plate
 *   4. G38.2 Z-<backoff+1> F<slow> probe again slowly for accuracy (must report contact)
 *   5. G90                         absolute
 *   6. G10 L20 P<wcs> Z<thickness> work Z = plate thickness here, so Z0 is the stock surface
 *   7. G91 G0 Z<retract>           lift so the plate can be removed
 *   8. <restore distance + units>  back to the modal state from before
 *
 * scripts/protocol-scenarios/record.mts mirrors this list (07-probe-z, 09-leveling).
 */
import { WCS_P } from './commands';

export interface SequenceStep {
  line: string;
  label: string;
  /** G38.x: a `[PRB:…:1]` report must arrive before the `ok`. */
  probe?: boolean;
  timeoutMs: number;
}

export interface ProbeStepSettings {
  /** Touch plate thickness, mm (null is treated as 0). */
  thickness: number | null;
  maxTravel: number;
  fastFeed: number;
  slowFeed: number;
  backoff: number;
  retract: number;
}

/** Time allowance for a feed move of `mm` at `feed` mm/min: 1.5× the nominal time plus 5 s. */
export function moveTimeout(mm: number, feed: number): number {
  return Math.ceil((Math.abs(mm) / feed) * 60000 * 1.5) + 5000;
}

/** G90/G91 + G20/G21 line that restores the modal state captured before a sequence. */
export function restoreModalLine(distance: string | undefined, units: string | undefined): string {
  return `${distance === 'G91' ? 'G91' : 'G90'}${units === 'G20' ? ' G20' : ' G21'}`;
}

const n = (v: number) => Number(v.toFixed(3)).toString();

export function probeSteps(s: ProbeStepSettings, wcs: string, distance: string, units: string): SequenceStep[] {
  return [
    { line: 'G21 G91', label: 'Preparing', timeoutMs: 5000 },
    { line: `G38.2 Z-${n(s.maxTravel)} F${n(s.fastFeed)}`, label: 'Probing down (fast)', probe: true, timeoutMs: moveTimeout(s.maxTravel, s.fastFeed) },
    { line: `G0 Z${n(s.backoff)}`, label: 'Backing off', timeoutMs: 10000 },
    { line: `G38.2 Z-${n(s.backoff + 1)} F${n(s.slowFeed)}`, label: 'Probing again (slow)', probe: true, timeoutMs: moveTimeout(s.backoff + 1, s.slowFeed) },
    { line: 'G90', label: 'Setting work Z', timeoutMs: 5000 },
    { line: `G10 L20 P${WCS_P[wcs] ?? 1} Z${n(s.thickness ?? 0)}`, label: 'Setting work Z', timeoutMs: 5000 },
    { line: `G91 G0 Z${n(s.retract)}`, label: 'Lifting', timeoutMs: 10000 },
    { line: restoreModalLine(distance, units), label: 'Finishing', timeoutMs: 5000 },
  ];
}
