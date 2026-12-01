/**
 * Kinetiq MCP: MachineObserver.
 *
 * Attaches to the open controller exactly like a browser socket does (GrblController.addConnection
 * only needs `{ id, emit }`), so it gets the same replay on attach and the same fan-out afterwards.
 * It keeps the latest state of every event plus a ring buffer of console traffic, and lets the MCP
 * sequencer wait for controller replies. The controller code is unchanged by it.
 *
 * It does not count as a person watching: `humanSockets()` leaves it out.
 *
 * SERVER-ONLY.
 */
import { EventEmitter } from 'node:events';
import type { ImmutableStore } from '../store';
import type GrblController from '../controller/GrblController';
import type {
  FeederStatus,
  GrblSettings,
  GrblState,
  MachineLimits,
  SenderStatus,
  ServerEventName,
  ServerEvents,
  WorkflowState,
} from '../protocol';
import { CONSOLE_BUFFER_LINES } from './config';

export const OBSERVER_SOCKET_ID = 'kinetiq-mcp-observer';

export interface ConsoleEntry {
  at: number;
  /** read: from the controller (or a Kinetiq message); write: sent to it. */
  dir: 'read' | 'write';
  line: string;
}

export interface LoadedProgram {
  name: string;
  gcode: string;
  context: Record<string, unknown>;
}

export class MachineObserver extends EventEmitter {
  readonly id = OBSERVER_SOCKET_ID;

  controller: GrblController | null = null;
  port: string | null = null;

  state: GrblState | null = null;
  settings: GrblSettings | null = null;
  sender: SenderStatus | null = null;
  feeder: FeederStatus | null = null;
  workflow: WorkflowState | null = null;
  limits: MachineLimits | null = null;
  program: LoadedProgram | null = null;

  private consoleBuffer: ConsoleEntry[] = [];
  private store: ImmutableStore | null = null;

  /** Watches the store for opened and closed controllers. Called once by the MCP module. */
  start(store: ImmutableStore): void {
    if (this.store) return;
    this.store = store;
    store.on('change', () => this.sync());
    this.sync();
  }

  /** Attaches to the open controller (the first one, as the settings editor does), or detaches. */
  private sync(): void {
    const controllers = this.store?.get<Record<string, GrblController | undefined>>('controllers', {}) ?? {};
    const current = this.controller;
    if (current && Object.values(controllers).includes(current) && current.isOpen()) {
      return;
    }
    if (current) {
      current.removeConnection(this);
      this.reset();
      this.emit('detach');
    }
    const next = Object.values(controllers).find((c) => c && c.isOpen() && c.connection);
    if (next) {
      this.controller = next;
      this.port = next.options.port;
      next.addConnection(this);
      this.emit('attach');
    }
  }

  private reset(): void {
    this.controller = null;
    this.port = null;
    this.state = null;
    this.settings = null;
    this.sender = null;
    this.feeder = null;
    this.workflow = null;
    this.limits = null;
    this.program = null;
  }

  private push(dir: ConsoleEntry['dir'], line: string): void {
    this.consoleBuffer.push({ at: Date.now(), dir, line });
    if (this.consoleBuffer.length > CONSOLE_BUFFER_LINES) {
      this.consoleBuffer.splice(0, this.consoleBuffer.length - CONSOLE_BUFFER_LINES);
    }
  }

  /** ControllerSocket.emit: called by GrblController for every event it fans out. */
  emit<E extends ServerEventName>(eventName: E, ...args: Parameters<ServerEvents[E]>): boolean;
  emit(eventName: string | symbol, ...args: unknown[]): boolean;
  emit(eventName: string | symbol, ...args: unknown[]): boolean {
    switch (eventName) {
      case 'serialport:read': {
        const line = String(args[0] ?? '');
        this.push('read', line);
        super.emit('line', line);
        break;
      }
      case 'serialport:write': {
        const data = String(args[0] ?? '');
        for (const line of data.split('\n')) {
          if (line.trim()) this.push('write', line.trim());
        }
        break;
      }
      case 'controller:state':
        this.state = args[1] as GrblState;
        break;
      case 'controller:settings':
        this.settings = args[1] as GrblSettings;
        break;
      case 'sender:status':
        this.sender = args[0] as SenderStatus;
        break;
      case 'feeder:status':
        this.feeder = args[0] as FeederStatus;
        break;
      case 'workflow:state':
        this.workflow = args[0] as WorkflowState;
        break;
      case 'machine:limits':
        this.limits = args[0] as MachineLimits;
        break;
      case 'gcode:load':
        this.program = { name: String(args[0] ?? ''), gcode: String(args[1] ?? ''), context: (args[2] as Record<string, unknown>) ?? {} };
        break;
      case 'gcode:unload':
        this.program = null;
        break;
      case 'serialport:close':
        // The store change that follows detaches; nothing to keep meanwhile.
        break;
      default:
        break;
    }
    // Internal listeners (the MCP sequencer and arm switch) see every controller event too.
    return super.emit(eventName, ...args);
  }

  /** The last `limit` console entries, oldest first. */
  consoleTail(limit: number): ConsoleEntry[] {
    return this.consoleBuffer.slice(-Math.max(0, limit));
  }

  /** Browser sockets attached to the controller (the observer itself is not counted). */
  humanSockets(): number {
    const c = this.controller;
    if (!c) return 0;
    return Object.keys(c.sockets).filter((id) => id !== OBSERVER_SOCKET_ID).length;
  }
}

/** The process-wide observer (one engine, one observer). */
export const observer = new MachineObserver();
