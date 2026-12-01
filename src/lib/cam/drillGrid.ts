/**
 * Drill grid: a rectangular pattern of holes in a rectangular stock, as G-code.
 *
 * Pure and dependency-free (used by Kinetiq MCP `generate_drill_grid`; a UI widget could use it
 * too). All lengths in mm, feeds in mm/min. The caller describes the stock and where work X0 Y0 is
 * on it (`originCorner`); this module does the coordinate maths, so a model never has to work out
 * signs itself.
 *
 * Orientation (the machine Kinetiq is built for, docs/TRAVEL_LIMITS.md): X+ is to the right, Y+ is
 * toward the back ("up" seen from above). "bottom" = front edge, "right" = X+ edge.
 *
 * Holes are drilled by pecking with plain G0/G1 when the hole is the tool's size, or by a helix
 * (G2, descending `peckDepth` per turn) when the hole is larger. No canned cycles (G81–G83): GRBL
 * and FluidNC do not support them. The program never uses G28/G30/G53/G92/G10, `$`, `%` or `[]`.
 */

export type OriginCorner = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left' | 'center';
export type SpacingMode = 'center_to_center' | 'edge_gap';

export interface Rect {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface DrillGridInput {
  stock: { width: number; height: number; thickness: number };
  originCorner: OriginCorner;
  /** Stock edge to the first hole centre; marginX/marginY override it per axis. */
  margin?: number;
  marginX?: number;
  marginY?: number;
  /** Spacing; pitchX/pitchY override it per axis. Meaning set by spacingMode. */
  pitch?: number;
  pitchX?: number;
  pitchY?: number;
  /** Number of holes instead of a pitch (spread evenly between the margins). */
  countX?: number;
  countY?: number;
  /** center_to_center (default): pitch is hole centre to hole centre; edge_gap: material left between holes. */
  spacingMode?: SpacingMode;
  holeDiameter: number;
  toolDiameter: number;
  /** Blind depth below the stock top (work Z0 on the stock top). Ignored when `through`. */
  depth?: number;
  /** Drill through the stock: depth = thickness + breakthrough. */
  through?: boolean;
  breakthrough?: number;
  peckDepth: number;
  /** Height for moves between holes, above the stock top. */
  safeZ: number;
  /** Height the bit lifts to between pecks. */
  retractZ: number;
  plungeFeed: number;
  /** Feed for helical holes (XY moves while cutting). */
  feed: number;
  spindleRpm: number;
  /** Extra wait after M3, seconds (FluidNC already waits its spinup_ms). */
  spindleDwell?: number;
  order?: 'serpentine' | 'rows';
  /** Areas to leave alone (clamps, screws), in work coordinates: holes whose edge reaches into one are skipped. */
  keepout?: Rect[];
}

export interface DrillGridResult {
  gcode: string;
  method: 'peck' | 'helical';
  holes: number;
  cols: number;
  rows: number;
  /** Centre-to-centre spacing actually used (mm). */
  pitchX: number;
  pitchY: number;
  skipped: number;
  depth: number;
  /** Hole centres' extent in work coordinates. */
  centers: Rect;
  /** The stock's extent in work coordinates. */
  stock: Rect;
  firstHole: { x: number; y: number } | null;
  lastHole: { x: number; y: number } | null;
  warnings: string[];
}

/** Largest radial step between the rings of a wide helical hole, as a fraction of the tool diameter. */
const HELIX_STEPOVER = 0.4;

const f = (v: number) => {
  const r = Number(v.toFixed(3));
  return (Object.is(r, -0) ? 0 : r).toString();
};

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const nonNegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Work X/Y of a point given in stock coordinates (u from the left edge, v from the front edge). */
function toWork(corner: OriginCorner, w: number, h: number, u: number, v: number): { x: number; y: number } {
  const dx = corner === 'bottom-left' || corner === 'top-left' ? 0 : corner === 'center' ? w / 2 : w;
  const dy = corner === 'bottom-left' || corner === 'bottom-right' ? 0 : corner === 'center' ? h / 2 : h;
  return { x: u - dx, y: v - dy };
}

/** Positions along one axis: count and pitch from the inputs, the grid centred between the margins. */
function axisLayout(length: number, margin: number, pitch: number | undefined, count: number | undefined, mode: SpacingMode, hole: number, name: string) {
  const usable = length - 2 * margin;
  if (usable < -1e-9) throw new Error(`The ${name} margins (2 × ${f(margin)} mm) are larger than the stock (${f(length)} mm)`);
  let c2c: number;
  let n: number;
  if (count !== undefined) {
    if (!Number.isInteger(count) || count < 1) throw new Error(`count${name.toUpperCase()} must be a whole number ≥ 1`);
    n = count;
    c2c = n > 1 ? usable / (n - 1) : 0;
    if (pitch !== undefined) throw new Error(`Give either a pitch or a count for ${name}, not both`);
  } else {
    if (!positive(pitch)) throw new Error(`A pitch (or a count) for ${name} is required`);
    c2c = mode === 'edge_gap' ? pitch + hole : pitch;
    n = Math.floor(usable / c2c + 1e-9) + 1;
  }
  if (n > 1 && c2c < hole + 0.5) {
    throw new Error(`Holes ${f(hole)} mm wide at ${f(c2c)} mm centre to centre along ${name} would leave less than 0.5 mm between them`);
  }
  const span = (n - 1) * c2c;
  const start = margin + (usable - span) / 2;
  return { n, c2c, start, leftover: usable - span };
}

export function drillGridError(input: DrillGridInput): string | null {
  try {
    validate(input);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function validate(input: DrillGridInput): void {
  const { stock } = input;
  if (!stock || !positive(stock.width) || !positive(stock.height) || !positive(stock.thickness)) throw new Error('stock width, height and thickness must be positive');
  for (const [k, v] of [['holeDiameter', input.holeDiameter], ['toolDiameter', input.toolDiameter], ['peckDepth', input.peckDepth], ['safeZ', input.safeZ], ['retractZ', input.retractZ], ['plungeFeed', input.plungeFeed], ['feed', input.feed], ['spindleRpm', input.spindleRpm]] as const) {
    if (!positive(v)) throw new Error(`${k} must be a positive number`);
  }
  if (input.toolDiameter > input.holeDiameter + 1e-9) throw new Error(`The tool (${f(input.toolDiameter)} mm) is wider than the hole (${f(input.holeDiameter)} mm)`);
  if (input.retractZ > input.safeZ) throw new Error('retractZ must not be above safeZ');
  if (input.through) {
    if (input.breakthrough !== undefined && !nonNegative(input.breakthrough)) throw new Error('breakthrough must be ≥ 0');
  } else if (!positive(input.depth)) {
    throw new Error('Give a depth, or through: true');
  }
  if (input.spindleDwell !== undefined && !nonNegative(input.spindleDwell)) throw new Error('spindleDwell must be ≥ 0');
  const margin = (v: number | undefined) => v ?? input.margin;
  for (const [axis, m] of [['X', margin(input.marginX)], ['Y', margin(input.marginY)]] as const) {
    if (!nonNegative(m)) throw new Error(`A margin for ${axis} is required (stock edge to the first hole centre, mm)`);
    if (m < input.holeDiameter / 2) throw new Error(`The ${axis} margin (${f(m)} mm) is less than the hole radius: the holes would break the edge`);
  }
}

export function drillGrid(input: DrillGridInput): DrillGridResult {
  validate(input);
  const warnings: string[] = [];
  const mode = input.spacingMode ?? 'center_to_center';
  const { width, height, thickness } = input.stock;
  const marginX = input.marginX ?? input.margin!;
  const marginY = input.marginY ?? input.margin!;
  const lx = axisLayout(width, marginX, input.pitchX ?? (input.countX === undefined ? input.pitch : undefined), input.countX, mode, input.holeDiameter, 'x');
  const ly = axisLayout(height, marginY, input.pitchY ?? (input.countY === undefined ? input.pitch : undefined), input.countY, mode, input.holeDiameter, 'y');
  if (lx.leftover > 1e-6 && input.countX === undefined) warnings.push(`X: ${f(lx.leftover)} mm left over, split evenly between the two margins`);
  if (ly.leftover > 1e-6 && input.countY === undefined) warnings.push(`Y: ${f(ly.leftover)} mm left over, split evenly between the two margins`);

  const depth = input.through ? thickness + (input.breakthrough ?? 0) : input.depth!;
  if (!input.through && depth > thickness) warnings.push(`Depth ${f(depth)} mm is more than the stock thickness (${f(thickness)} mm): the bit goes into the spoilboard`);
  if (input.through && (input.breakthrough ?? 0) === 0) warnings.push('Through holes with no breakthrough may leave a skin at the bottom');

  const helical = input.holeDiameter - input.toolDiameter > 0.05;
  const r = (input.holeDiameter - input.toolDiameter) / 2;
  const radius = input.holeDiameter / 2;
  const keepout = input.keepout ?? [];
  // Circles the tool centre follows in a helical hole, innermost first. One circle of radius r cuts
  // a ring from r − toolR to r + toolR, so it clears the centre only while r ≤ toolR. Otherwise the
  // inner ring sits at toolR / 2 and the rings step out by at most HELIX_STEPOVER of the tool.
  const toolR = input.toolDiameter / 2;
  const rings: number[] = [];
  if (r <= toolR + 1e-9) {
    rings.push(r);
  } else {
    const inner = toolR / 2;
    const n = Math.ceil((r - inner) / (input.toolDiameter * HELIX_STEPOVER) - 1e-9);
    for (let k = 0; k <= n; k++) rings.push(inner + ((r - inner) * k) / n);
    warnings.push(`The hole is more than twice the tool: each hole is cleared with ${rings.length} rings per depth (slower than a single helix)`);
  }

  // Hole centres row by row, starting at the origin corner (nearest row and column first);
  // serpentine reverses every other row.
  const fromRight = input.originCorner === 'bottom-right' || input.originCorner === 'top-right';
  const fromBack = input.originCorner === 'top-right' || input.originCorner === 'top-left';
  const centers: { x: number; y: number }[] = [];
  let skipped = 0;
  for (let jj = 0; jj < ly.n; jj++) {
    const j = fromBack ? ly.n - 1 - jj : jj;
    const row: { x: number; y: number }[] = [];
    for (let ii = 0; ii < lx.n; ii++) {
      const i = fromRight ? lx.n - 1 - ii : ii;
      const p = toWork(input.originCorner, width, height, lx.start + i * lx.c2c, ly.start + j * ly.c2c);
      const blocked = keepout.some((k) => p.x + radius > k.xMin && p.x - radius < k.xMax && p.y + radius > k.yMin && p.y - radius < k.yMax);
      if (blocked) skipped++;
      else row.push(p);
    }
    if ((input.order ?? 'serpentine') === 'serpentine' && jj % 2 === 1) row.reverse();
    centers.push(...row);
  }
  if (centers.length === 0) throw new Error('No holes left: the pattern is empty or every hole is in a keep-out area');

  const s0 = toWork(input.originCorner, width, height, 0, 0);
  const s1 = toWork(input.originCorner, width, height, width, height);
  const c0 = toWork(input.originCorner, width, height, lx.start, ly.start);
  const c1 = toWork(input.originCorner, width, height, lx.start + (lx.n - 1) * lx.c2c, ly.start + (ly.n - 1) * ly.c2c);

  const out: string[] = [];
  out.push(
    `; Kinetiq drill grid: stock ${f(width)} x ${f(height)} x ${f(thickness)} mm, work X0 Y0 at the ${input.originCorner} corner, Z0 on the stock top`,
    `; ${lx.n} x ${ly.n} grid, ${centers.length} holes${skipped ? ` (${skipped} skipped for keep-out areas)` : ''}, D${f(input.holeDiameter)} with a D${f(input.toolDiameter)} tool (${helical ? 'helical' : 'peck'})`,
    `; pitch ${f(lx.c2c)} x ${f(ly.c2c)} mm centre to centre, depth ${f(depth)} mm${input.through ? ' (through)' : ''}, peck ${f(input.peckDepth)} mm`,
    '; Generated by Kinetiq MCP',
    'G21 G90 G17 G94',
    `G0 Z${f(input.safeZ)}`,
    `M3 S${f(input.spindleRpm)}`,
  );
  if (input.spindleDwell) out.push(`G4 P${f(input.spindleDwell)}`);

  const pecks: number[] = [];
  for (let d = Math.min(input.peckDepth, depth); ; d = Math.min(d + input.peckDepth, depth)) {
    pecks.push(d);
    if (d >= depth - 1e-9) break;
  }

  for (const c of centers) {
    if (!helical) {
      out.push(`G0 X${f(c.x)} Y${f(c.y)}`, `G0 Z${f(input.retractZ)}`);
      let prev = 0;
      for (const d of pecks) {
        if (prev > 0.5) out.push(`G0 Z${f(-prev + 0.5)}`);
        out.push(`G1 Z${f(-d)} F${f(input.plungeFeed)}`);
        out.push(`G0 Z${f(input.retractZ)}`);
        prev = d;
      }
      out.push(`G0 Z${f(input.safeZ)}`);
    } else if (rings.length === 1) {
      // r ≤ tool radius: one circle clears the whole hole, centre included.
      // Start on the circle the tool centre follows, descend one peck per full turn, finish with a flat turn.
      const sx = c.x + r;
      out.push(`G0 X${f(sx)} Y${f(c.y)}`, `G0 Z${f(input.retractZ)}`, `G1 Z0 F${f(input.plungeFeed)}`);
      for (const d of pecks) out.push(`G2 X${f(sx)} Y${f(c.y)} I${f(-r)} J0 Z${f(-d)} F${f(input.feed)}`);
      out.push(`G2 X${f(sx)} Y${f(c.y)} I${f(-r)} J0 F${f(input.feed)}`, `G1 X${f(c.x)} Y${f(c.y)} F${f(input.feed)}`, `G0 Z${f(input.safeZ)}`);
    } else {
      // Hole wider than twice the tool: one circle would leave a solid core. At every depth, descend
      // on the inner ring (it covers the centre), then step out ring by ring (step ≤ the stepover)
      // to the outer one, and come back in over the cleared floor before the next level.
      const r0 = rings[0];
      const sx = c.x + r0;
      out.push(`G0 X${f(sx)} Y${f(c.y)}`, `G0 Z${f(input.retractZ)}`, `G1 Z0 F${f(input.plungeFeed)}`);
      for (const d of pecks) {
        out.push(`G2 X${f(sx)} Y${f(c.y)} I${f(-r0)} J0 Z${f(-d)} F${f(input.feed)}`, `G2 X${f(sx)} Y${f(c.y)} I${f(-r0)} J0 F${f(input.feed)}`);
        for (const rk of rings.slice(1)) {
          out.push(`G1 X${f(c.x + rk)} Y${f(c.y)} F${f(input.feed)}`, `G2 X${f(c.x + rk)} Y${f(c.y)} I${f(-rk)} J0 F${f(input.feed)}`);
        }
        out.push(`G1 X${f(sx)} Y${f(c.y)} F${f(input.feed)}`);
      }
      out.push(`G1 X${f(c.x)} Y${f(c.y)} F${f(input.feed)}`, `G0 Z${f(input.safeZ)}`);
    }
  }
  out.push(`G0 Z${f(input.safeZ)}`, 'M5');

  return {
    gcode: out.join('\n') + '\n',
    method: helical ? 'helical' : 'peck',
    holes: centers.length,
    cols: lx.n,
    rows: ly.n,
    pitchX: Number(lx.c2c.toFixed(3)),
    pitchY: Number(ly.c2c.toFixed(3)),
    skipped,
    depth,
    centers: { xMin: Math.min(c0.x, c1.x), xMax: Math.max(c0.x, c1.x), yMin: Math.min(c0.y, c1.y), yMax: Math.max(c0.y, c1.y) },
    stock: { xMin: Math.min(s0.x, s1.x), xMax: Math.max(s0.x, s1.x), yMin: Math.min(s0.y, s1.y), yMax: Math.max(s0.y, s1.y) },
    firstHole: centers[0] ?? null,
    lastHole: centers[centers.length - 1] ?? null,
    warnings,
  };
}
