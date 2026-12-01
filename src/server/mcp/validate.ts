/**
 * Kinetiq MCP: checks a program before it is loaded or started, and keeps generated drafts.
 *
 *   fit       lib/machine/fit.ts (the Job widget's rule) with the backend's limits, work offset,
 *             machine position and WCS
 *   lint      lib/cam/lint.ts (what an MCP program may contain)
 *   Z guard   for start: Z top and job floor set, lowest Z above the job floor, highest below the ceiling
 *   estimate  lib/gcode/estimate.ts
 *
 * SERVER-ONLY.
 */
import crypto from 'node:crypto';
import { lintProgram } from '../../lib/cam/lint';
import { buildTimeModel, motionLimits, timeTotal, withOverrides } from '../../lib/gcode/estimate';
import { toolpathFor } from '../../lib/gcode/toolpath';
import { programFit, type ProgramFit } from '../../lib/machine/fit';
import { LIMIT_EPSILON_MM, Z_TOP_MARGIN_MM } from '../../lib/machine/travel';
import { MAX_PROGRAM_LINES } from './config';
import { activeWcs, machinePos, settingNumber, workOffset } from './machine';
import { observer } from './observer';

export type ValidationPurpose = 'check' | 'stage' | 'start';

export interface Validation {
  ok: boolean;
  /** Reasons the program must not be loaded (stage) or started (start). */
  blocks: string[];
  warnings: string[];
  fit: ProgramFit;
  lines: number;
  /** Work coordinates (mm), from the toolpath. */
  bounds: { min: [number, number, number]; max: [number, number, number] } | null;
  minZ: number | null;
  maxZ: number | null;
  estimate: { seconds: number; text: string } | null;
}

function duration(sec: number): string {
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h} h ${m} min` : m ? `${m} min ${s % 60} s` : `${s} s`;
}

const r3 = (v: number) => Number(v.toFixed(3));

export function validateProgram(gcode: string, purpose: ValidationPurpose): Validation {
  const blocks: string[] = [];
  const warnings: string[] = [];
  const connected = !!observer.controller?.isOpen();

  const lint = lintProgram(gcode, {
    maxRate: { x: settingNumber('$110'), y: settingNumber('$111'), z: settingNumber('$112') },
    maxRpm: settingNumber('$30'),
    maxLines: MAX_PROGRAM_LINES,
  });
  blocks.push(...lint.blocks);
  warnings.push(...lint.warnings);

  let fit: ProgramFit = { blocks: null, status: 'off', overflows: [], unchecked: [] };
  let bounds: Validation['bounds'] = null;
  let estimate: Validation['estimate'] = null;
  if (lint.lines > 0 && lint.lines <= MAX_PROGRAM_LINES) {
    const tp = toolpathFor(gcode);
    bounds = tp.bounds ? { min: tp.bounds.min.map(r3) as [number, number, number], max: tp.bounds.max.map(r3) as [number, number, number] } : null;
    warnings.push(...tp.warnings.slice(0, 5));
    const model = buildTimeModel(tp, motionLimits(observer.settings?.settings));
    const sec = withOverrides(timeTotal(model), 100, 100);
    estimate = { seconds: Math.round(sec), text: duration(sec) };

    const wco = workOffset();
    const mpos = machinePos();
    fit = programFit({
      gcode,
      limits: observer.limits,
      wco: [wco.x, wco.y, wco.z].every(Number.isFinite) ? wco : null,
      machinePos: [mpos.x, mpos.y, mpos.z].every(Number.isFinite) ? mpos : null,
      wcs: activeWcs(),
    });
    fit.unchecked.forEach((u) => warnings.push(`not checked: ${u}`));
  }

  const limits = observer.limits;
  if (!connected) {
    (purpose === 'check' ? warnings : blocks).push('Kinetiq is not connected to the controller: the travel limits were not checked');
  } else if (!limits?.envelope) {
    (purpose === 'start' ? blocks : warnings).push('Travel limits are off (KINETIQ_TRAVEL_LIMITS=off): the program was not checked against the work area');
  } else if (fit.status === 'overflow') {
    blocks.push(fit.blocks!);
  } else if (fit.status === 'unknown') {
    (purpose === 'start' ? blocks : warnings).push(fit.blocks!);
  }

  if (connected && limits?.envelope) {
    const z = limits.z;
    const wcoZ = workOffset().z;
    const zProblem = (text: string) => (purpose === 'start' ? blocks : warnings).push(text);
    if (z.top === null) {
      zProblem('Z top is not set: the person must jog Z to a safe high point and press "Set Z top" in the Work area box');
    } else if (!z.stock) {
      zProblem('The job floor is not set: probe work Z0 on the stock top (probe_z), then set_stock');
    } else if (Number.isFinite(wcoZ)) {
      if (Number.isFinite(lint.minZ) && lint.minZ + wcoZ < z.stock.floor - LIMIT_EPSILON_MM * 2) {
        blocks.push(`The program goes down to work Z ${r3(lint.minZ)}, below the job floor (work Z ${r3(z.stock.floor - wcoZ)}: ${z.stock.depth} mm below Z0)`);
      }
      const ceiling = z.top - Z_TOP_MARGIN_MM;
      if (Number.isFinite(lint.maxZ) && lint.maxZ + wcoZ > ceiling + LIMIT_EPSILON_MM * 2) {
        blocks.push(`The program goes up to work Z ${r3(lint.maxZ)}, above the Z ceiling (work Z ${r3(ceiling - wcoZ)})`);
      }
    }
  }

  return {
    ok: blocks.length === 0,
    blocks: [...new Set(blocks)],
    warnings: [...new Set(warnings)],
    fit,
    lines: lint.lines,
    bounds,
    minZ: Number.isFinite(lint.minZ) ? lint.minZ : null,
    maxZ: Number.isFinite(lint.maxZ) ? lint.maxZ : null,
    estimate,
  };
}

/* ------------------------------------------------------------------------------------------------
 * Drafts: generated programs kept on the server, so large G-code does not travel through the model.
 * ---------------------------------------------------------------------------------------------- */

export interface Draft {
  id: string;
  name: string;
  gcode: string;
  createdAt: number;
  summary: Record<string, unknown>;
}

const DRAFT_TTL_MS = 30 * 60 * 1000;
const MAX_DRAFTS = 20;
const drafts = new Map<string, Draft>();

function prune(): void {
  const now = Date.now();
  for (const [id, d] of drafts) if (now - d.createdAt > DRAFT_TTL_MS) drafts.delete(id);
  while (drafts.size > MAX_DRAFTS) drafts.delete(drafts.keys().next().value as string);
}

export function saveDraft(name: string, gcode: string, summary: Record<string, unknown>): Draft {
  prune();
  const draft: Draft = { id: `draft_${crypto.randomBytes(6).toString('hex')}`, name, gcode, createdAt: Date.now(), summary };
  drafts.set(draft.id, draft);
  return draft;
}

export function getDraft(id: string): Draft | null {
  prune();
  return drafts.get(id) ?? null;
}
