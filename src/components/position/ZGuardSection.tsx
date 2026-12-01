'use client';

/**
 * Z guard (TravelGuard, lib/machine/travel.ts "Z guard"): Z has no limit switch at either end.
 *
 *   Set Z top   the person jogs Z to a safe high point (spindle mount clear of the Z motor) and
 *               confirms; that machine Z becomes the ceiling and Z jogs are held below it.
 *   Job floor   after probing work Z0 on the stock top: stock thickness, spoilboard allowance and
 *               tool stick-out give how far below Z0 the bit may go.
 *   Z travel    top stop to the collet nut on the table, saved once; only caps how far Claude's
 *               probe searches.
 *
 * Claude (Kinetiq MCP) cannot set Z top and may not move Z down until the job floor is set.
 */
import { ArrowUpToLine, Layers, Ruler, X } from 'lucide-react';
import { useState } from 'react';
import { sendZCommand } from '@/lib/cnc/client';
import { reportUnits } from '@/lib/cnc/derive';
import type { MachineState } from '@/lib/cnc/store';
import { STOCK_LIMITS, stockDepth, Z_TOP_MARGIN_MM, Z_TRAVEL_RANGE_MM, type StockInput } from '@/lib/machine/travel';
import { Button } from '@/components/ui/Button';

const FIELDS: { key: keyof StockInput; label: string; help: string }[] = [
  { key: 'thickness', label: 'Stock thickness', help: 'Thickness of the stock under the bit (mm)' },
  { key: 'spoilboardAllowance', label: 'Into spoilboard', help: 'How far the bit may cut below the stock, into the spoilboard (mm). 0 for blind cuts.' },
  { key: 'toolStickout', label: 'Tool stick-out', help: 'Bit length out of the collet nut, nut face to tip (mm). Keeps the nut above the stock.' },
];

const fmt = (v: number) => Number(v.toFixed(3)).toString();
const parse = (t: string) => (t.trim() === '' ? NaN : Number(t.replace(',', '.')));

const inputClass = (invalid: boolean) =>
  `h-8 w-full rounded-md border bg-surface-2 px-2 text-right font-mono text-[12px] tabular-nums text-ink outline-none focus-visible:border-accent disabled:text-ink-3 ${invalid ? 'border-crit' : 'border-line'}`;

export function ZGuardSection({ machine }: { machine: MachineState }) {
  const [confirmTop, setConfirmTop] = useState(false);
  const [travelText, setTravelText] = useState('');
  const [stockText, setStockText] = useState<Record<keyof StockInput, string>>({ thickness: '', spoilboardAllowance: '0.5', toolStickout: '' });
  const limits = machine.limits;
  if (!limits?.envelope || !limits.z || machine.connection.phase !== 'open') return null;

  const z = limits.z;
  const status = machine.controller.state?.status;
  const active = status?.activeState ?? '';
  const idle = active === 'Idle' && machine.workflow === 'idle';
  const scale = reportUnits(machine) === 'in' ? 25.4 : 1;
  const mposZ = status?.mpos?.z === undefined || status.mpos.z === '' ? NaN : Number(status.mpos.z) * scale;
  const topReason = !idle ? 'The machine must be Idle with no job running' : !Number.isFinite(mposZ) ? 'Waiting for the Z position' : undefined;

  const travel = parse(travelText);
  const travelInvalid = travelText !== '' && !(travel >= Z_TRAVEL_RANGE_MM.min && travel <= Z_TRAVEL_RANGE_MM.max);

  const stock = Object.fromEntries(FIELDS.map(({ key }) => [key, parse(stockText[key])])) as unknown as StockInput;
  const stockInvalid = (key: keyof StockInput) => stockText[key] !== '' && !(stock[key] >= STOCK_LIMITS[key].min && stock[key] <= STOCK_LIMITS[key].max);
  const stockComplete = FIELDS.every(({ key }) => stockText[key] !== '' && !stockInvalid(key));
  const stockReason = z.top === null ? 'Set Z top first' : !idle ? 'The machine must be Idle with no job running' : !stockComplete ? 'Fill in all three values' : undefined;

  return (
    <div className="mt-3 border-t border-line pt-2.5">
      <div className="flex items-center justify-between gap-3">
        <h4 className="text-[12px] text-ink-2">Z guard (no Z switch)</h4>
        <span className="font-mono text-[11px] tabular-nums text-ink-3">
          {z.top === null ? 'Z top not set' : `Z top ${fmt(z.top)} · ceiling ${fmt(z.top - Z_TOP_MARGIN_MM)}`}
        </span>
      </div>

      {/* Z top */}
      {z.top === null && !confirmTop ? (
        <Button variant="secondary" className="mt-2 w-full" disabled={!!topReason} disabledReason={topReason} onClick={() => setConfirmTop(true)}>
          <ArrowUpToLine size={14} aria-hidden />
          Set Z top
        </Button>
      ) : null}
      {z.top === null && confirmTop ? (
        <div className="mt-2 space-y-2 text-[12px] text-ink-2">
          <p>
            Jog Z up to a safe high point first: the spindle mount must stay clear of the Z motor. The current machine Z
            {Number.isFinite(mposZ) ? <span className="font-mono"> ({fmt(mposZ)})</span> : null} becomes Z top, and Z is then kept {Z_TOP_MARGIN_MM} mm below it.
            Z top is lost when the controller restarts or raises an alarm.
          </p>
          <div className="flex gap-2">
            <Button
              variant="primary"
              className="flex-1"
              disabled={!!topReason}
              disabledReason={topReason}
              onClick={() => {
                setConfirmTop(false);
                sendZCommand('z:setTop');
              }}
            >
              Z is at a safe top: set Z top
            </Button>
            <Button variant="ghost" onClick={() => setConfirmTop(false)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {z.top !== null ? (
        <div className="mt-1 flex justify-end">
          <Button variant="ghost" onClick={() => sendZCommand('z:clearTop')} title="Forget Z top (Z is no longer limited)">
            <X size={12} aria-hidden />
            Clear Z top
          </Button>
        </div>
      ) : null}

      {/* Job floor */}
      {z.stock ? (
        <div className="mt-2 flex items-start justify-between gap-3 text-[12px]">
          <p className="text-ink-2" role="status">
            <Layers size={12} className="mr-1 inline" aria-hidden />
            Job floor: <span className="font-mono tabular-nums">{fmt(z.stock.depth)} mm</span> below work Z0
            <span className="text-ink-3">
              {' '}
              (stock {fmt(z.stock.thickness)} + {fmt(z.stock.spoilboardAllowance)}, stick-out {fmt(z.stock.toolStickout)})
            </span>
          </p>
          <Button variant="ghost" onClick={() => sendZCommand('z:clearStock')} title="Forget the job floor">
            <X size={12} aria-hidden />
            Clear
          </Button>
        </div>
      ) : (
        <div className="mt-2">
          <p className="text-[12px] text-ink-3">Probe work Z0 on the stock top, then set the job floor.</p>
          <div className="mt-1.5 grid grid-cols-3 gap-2">
            {FIELDS.map(({ key, label, help }) => (
              <label key={key} className="block" title={help}>
                <span className="text-[11px] text-ink-2">{label}</span>
                <input
                  inputMode="decimal"
                  value={stockText[key]}
                  onChange={(e) => setStockText((t) => ({ ...t, [key]: e.target.value }))}
                  aria-invalid={stockInvalid(key) || undefined}
                  className={`mt-0.5 ${inputClass(stockInvalid(key))}`}
                />
              </label>
            ))}
          </div>
          <Button
            variant="secondary"
            className="mt-2 w-full"
            disabled={!!stockReason}
            disabledReason={stockReason}
            onClick={() => sendZCommand('z:setStock', stock)}
            title="The bit may then go this far below work Z0, and no further"
          >
            Set job floor{stockComplete ? ` (${fmt(stockDepth(stock))} mm below Z0)` : ''}
          </Button>
        </div>
      )}

      {/* Z travel */}
      <div className="mt-2 flex items-end gap-2">
        <label className="block flex-1" title="Top stop to the collet nut touching the table, no bit (mm). Only caps how far Claude's probe searches.">
          <span className="text-[11px] text-ink-2">
            <Ruler size={11} className="mr-1 inline" aria-hidden />
            Z travel {z.travel !== null ? <span className="font-mono">({fmt(z.travel)} mm saved)</span> : '(not saved)'}
          </span>
          <input
            inputMode="decimal"
            value={travelText}
            placeholder={z.travel !== null ? fmt(z.travel) : 'mm'}
            onChange={(e) => setTravelText(e.target.value)}
            aria-invalid={travelInvalid || undefined}
            className={`mt-0.5 ${inputClass(travelInvalid)}`}
          />
        </label>
        <Button
          variant="secondary"
          disabled={travelText === '' || travelInvalid}
          disabledReason={travelText === '' ? 'Enter the Z travel' : `${Z_TRAVEL_RANGE_MM.min}–${Z_TRAVEL_RANGE_MM.max} mm`}
          onClick={() => {
            sendZCommand('z:setTravel', travel);
            setTravelText('');
          }}
        >
          Save
        </Button>
      </div>
    </div>
  );
}
