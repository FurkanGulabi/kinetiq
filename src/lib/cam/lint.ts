/**
 * Extra rules for G-code that reaches Kinetiq through MCP (generated, or handed in by Claude).
 *
 * The travel-limit fit check (lib/machine/fit.ts) covers where the program goes. This covers what it
 * may contain: only plain motion in millimetres, nothing the backend would evaluate (`%` lines,
 * `[expr]`: the Feeder/Sender expression sandbox), no system commands (`$`), nothing that changes
 * offsets or homes, no operator stops or tool changes, feeds and spindle speed within the machine's
 * settings, and no cutting below Z0 before the spindle runs.
 *
 * Pure and dependency-free. All values mm, mm/min, rpm.
 */

export interface LintOptions {
  /** `$110`–`$112` (mm/min); NaN when unknown. */
  maxRate: { x: number; y: number; z: number };
  /** `$30` (rpm); NaN when unknown. */
  maxRpm: number;
  maxLines: number;
}

export interface LintResult {
  /** Reasons the program must not be loaded or started. */
  blocks: string[];
  warnings: string[];
  lines: number;
  /** Lowest and highest Z the program sets in absolute work coordinates (NaN if none). */
  minZ: number;
  maxZ: number;
}

const ALLOWED_G = new Set(['0', '1', '2', '3', '4', '17', '18', '19', '21', '40', '49', '54', '55', '56', '57', '58', '59', '80', '90', '91', '91.1', '94']);
const ALLOWED_M = new Set(['2', '3', '4', '5', '7', '8', '9', '30']);
const G_REASON: Record<string, string> = {
  '20': 'G20 (inches): MCP programs must be in millimetres (G21)',
  '28': 'G28 (go to a stored position) moves outside what can be checked',
  '30': 'G30 (go to a stored position) moves outside what can be checked',
  '53': 'G53 (machine coordinates) bypasses the work-zero check',
  '92': 'G92 changes the work offset',
  '10': 'G10 changes stored offsets',
  '43.1': 'G43.1 changes the tool length offset',
  '38.2': 'probing (G38.x) is a separate tool (probe_z), not part of a program',
  '38.3': 'probing (G38.x) is a separate tool (probe_z), not part of a program',
  '38.4': 'probing (G38.x) is a separate tool (probe_z), not part of a program',
  '38.5': 'probing (G38.x) is a separate tool (probe_z), not part of a program',
  '93': 'G93 (inverse time feed) is not supported here',
};
const M_REASON: Record<string, string> = {
  '0': 'M0 (program stop) waits for an operator: not allowed in MCP programs',
  '1': 'M1 (optional stop) waits for an operator: not allowed in MCP programs',
  '6': 'M6 (tool change) needs a person and a new probe: not allowed in MCP programs',
};

/** The line without comments: `( … )` and everything after `;`. */
export function stripComments(line: string): string {
  return line.replace(/\([^)]*\)/g, ' ').replace(/;.*$/, '').trim();
}

export function lintProgram(gcode: string, opts: LintOptions): LintResult {
  const blocks = new Set<string>();
  const warnings = new Set<string>();
  const rawLines = gcode.split(/\r?\n/);
  let count = 0;
  let unitsSet = false;
  let absolute = true;
  let spindleOn = false;
  let motion = '0';
  let z = NaN;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const maxXY = Math.max(opts.maxRate.x, opts.maxRate.y);
  const at = (n: number, text: string) => `line ${n}: ${text}`;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (!raw.trim()) continue;
    count++;
    const n = i + 1;
    const trimmed = raw.trim();
    if (trimmed.startsWith('%')) {
      blocks.add(at(n, '`%` lines are Kinetiq expressions, not allowed in MCP programs'));
      continue;
    }
    const line = stripComments(raw).toUpperCase();
    if (!line) continue;
    if (line.startsWith('$')) {
      blocks.add(at(n, '`$` system commands are not allowed in programs'));
      continue;
    }
    if (/[[\]]/.test(line)) {
      blocks.add(at(n, '`[ ]` expressions are not allowed in MCP programs'));
      continue;
    }
    if (/[^A-Z0-9.\s+-]/.test(line)) {
      blocks.add(at(n, `unexpected characters in "${trimmed.slice(0, 40)}"`));
      continue;
    }
    const words = Array.from(line.replace(/\s+/g, '').matchAll(/([A-Z])([+-]?(?:\d+\.?\d*|\.\d+))/g), (m) => ({ letter: m[1], value: m[2] }));
    const leftover = line.replace(/\s+/g, '').replace(/([A-Z])([+-]?(?:\d+\.?\d*|\.\d+))/g, '');
    if (leftover) {
      blocks.add(at(n, `cannot read "${trimmed.slice(0, 40)}"`));
      continue;
    }
    let lineMoves = false;
    let hasXY = false;
    let lineZ: number | null = null;
    let feed: number | null = null;
    for (const { letter, value } of words) {
      const v = Number(value);
      const code = String(Number(value));
      switch (letter) {
        case 'G':
          if (code === '21') unitsSet = true;
          if (code === '90') absolute = true;
          if (code === '91') absolute = false;
          if (['0', '1', '2', '3'].includes(code)) motion = code;
          if (G_REASON[code]) blocks.add(at(n, G_REASON[code]));
          else if (!ALLOWED_G.has(code)) blocks.add(at(n, `G${code} is not allowed in MCP programs`));
          break;
        case 'M':
          if (code === '3' || code === '4') spindleOn = true;
          if (code === '5') spindleOn = false;
          if (M_REASON[code]) blocks.add(at(n, M_REASON[code]));
          else if (!ALLOWED_M.has(code)) blocks.add(at(n, `M${code} is not allowed in MCP programs`));
          break;
        case 'T':
          blocks.add(at(n, 'tool changes (T) are not allowed in MCP programs'));
          break;
        case 'X':
        case 'Y':
          lineMoves = true;
          hasXY = true;
          break;
        case 'Z':
          lineMoves = true;
          lineZ = v;
          break;
        case 'I':
        case 'J':
        case 'K':
        case 'R':
        case 'P':
        case 'N':
          break;
        case 'F':
          feed = v;
          break;
        case 'S':
          if (Number.isFinite(opts.maxRpm) && v > opts.maxRpm) blocks.add(at(n, `S${value} is above the spindle maximum ($30 = ${opts.maxRpm} rpm)`));
          break;
        default:
          blocks.add(at(n, `${letter} words are not allowed in MCP programs`));
      }
    }
    if (feed !== null) {
      const zOnly = lineZ !== null && !hasXY;
      const limit = zOnly ? opts.maxRate.z : maxXY;
      if (Number.isFinite(limit) && feed > limit) blocks.add(at(n, `F${feed} is above the machine's max rate (${zOnly ? '$112' : '$110/$111'} = ${limit} mm/min)`));
    }
    if (lineMoves && !unitsSet) blocks.add(at(n, 'motion before G21: MCP programs must set millimetres (G21) first'));
    if (lineZ !== null) {
      if (absolute) {
        z = lineZ;
      } else if (Number.isFinite(z)) {
        z += lineZ;
      } else {
        warnings.add('relative Z moves before any absolute Z: the depth check cannot follow them');
      }
      if (Number.isFinite(z)) {
        minZ = Math.min(minZ, z);
        maxZ = Math.max(maxZ, z);
        if (z < 0 && motion !== '0' && !spindleOn) blocks.add(at(n, 'cutting below Z0 before the spindle is on (M3)'));
        if (z < 0 && motion === '0') warnings.add('rapid (G0) moves below Z0: fine inside an already drilled hole (pecking), dangerous anywhere else');
      }
    }
  }
  if (count > opts.maxLines) blocks.add(`the program has ${count} lines, more than the ${opts.maxLines} allowed`);
  if (count === 0) blocks.add('the program is empty');
  if (!Number.isFinite(opts.maxRate.x) || !Number.isFinite(opts.maxRate.y) || !Number.isFinite(opts.maxRate.z)) warnings.add('the max rates ($110–$112) are not known yet, so feeds were not checked');
  if (!Number.isFinite(opts.maxRpm)) warnings.add('the spindle maximum ($30) is not known yet, so S was not checked');
  return {
    blocks: [...blocks].slice(0, 50),
    warnings: [...warnings].slice(0, 20),
    lines: count,
    minZ: Number.isFinite(minZ) ? minZ : NaN,
    maxZ: Number.isFinite(maxZ) ? maxZ : NaN,
  };
}
