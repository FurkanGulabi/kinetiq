'use client';

/**
 * Top-bar Claude control (Kinetiq MCP, docs/MCP.md): shows what Claude may do and, at
 * KINETIQ_MCP=motion, the arm switch that lets it move the machine. The backend turns the switch off
 * on any new alarm and when the port closes. Gating lives in derive.claudeView().
 */
import { Bot } from 'lucide-react';
import { setClaudeArmed } from '@/lib/cnc/client';
import { claudeView } from '@/lib/cnc/derive';
import { useMachine } from '@/lib/cnc/store';
import { Button } from '@/components/ui/Button';

export function ClaudeControl() {
  // Only what the control shows: subscribing to the whole store would re-render on every status report.
  const mcp = useMachine((s) => s.mcp);
  const phase = useMachine((s) => s.connection.phase);
  const view = claudeView({ mcp, connection: { phase } });
  if (!view.visible) return null;

  if (!view.canArm) {
    return (
      <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-ink-3" title={view.title}>
        <Bot size={14} aria-hidden />
        {view.label}
      </span>
    );
  }

  return (
    <Button
      variant={view.armed ? 'warn' : 'ghost'}
      role="switch"
      aria-checked={view.armed}
      onClick={() => setClaudeArmed(!view.armed)}
      title={view.title}
      className="shrink-0"
    >
      <Bot size={14} aria-hidden />
      <span className="max-w-[220px] truncate">{view.label}</span>
    </Button>
  );
}
