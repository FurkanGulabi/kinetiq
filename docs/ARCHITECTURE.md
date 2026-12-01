# Kinetiq Architecture

**Kinetiq: Advanced Motion Control.** A modern, minimal and reliable control interface for GRBL-compatible CNC machines. The initial target is FluidNC on an ESP32-WROOM-32U driving NEMA 23 steppers through TB6600 drivers.

**Status:** Decisions D1–D4 approved 2026-11-08 (`BACKEND_INTEGRATION.md` §9). Milestones M1–M5b are implemented (M1 connection, M2 workspace layout and design system, M3 console, M4 coordinates and jog, M5 job status and controls, M5b toolpath in the 3D view), plus Probe Z, bed leveling, the machine settings editor, travel limits and macros.

---

## 1. Principles

1. **One application.** A single Next.js project and a single Node.js process.
2. **CNCjs does the machine work.** Serial, streaming, buffering, parsing and safety logic come from the CNCjs backend unchanged. Kinetiq adds a UI and about 40 lines of bootstrap.
3. **The server is the source of truth.** The UI renders the state the backend broadcasts. It never guesses machine state and never acts optimistically on motion.
4. **Minimal surface.** A handful of widgets, one page, few dependencies, no speculative abstractions.
5. **Safety first.** Every control is gated by verified backend state. Real-time hold and reset are always reachable. Software controls never claim to be an emergency stop.

---

## 2. Design guidance

The UI follows a small set of interaction and visual rules. §9 has the details.

| Area | Rules |
|---|---|
| Motion | No animation on high-frequency actions (jog, console, readouts). `scale(0.97)` press feedback at 100–160 ms. Transitions on transform and opacity only, with a custom ease-out curve; exit is faster than enter. Hover behaviour is gated behind `(hover:hover)`, and `prefers-reduced-motion` is respected. |
| Interaction | Respond on pointer-down. Grouping and mapping: the jog pad mirrors the machine axes. Four kinds of feedback (status, completion, warning, error). Confirm only irreversible actions (Stop job). Simplicity, not minimalism. System typography with size-specific tracking. |
| Data display | Job progress is a number and a meter, not a chart. Status colours are kept separate from the accent and always pair with an icon and a label. The palette was checked for contrast and for colour-vision deficiencies (§9.3). Tabular figures are used only in aligned columns. |

---

## 3. Technology stack

| Layer | Choice | Why |
|---|---|---|
| Framework | **Next.js 16** (App Router) + **React 19** + **TypeScript** | As required |
| Process host | **Next.js custom server** (`server.ts`) | Hosts the backend's Socket.IO engine on the same `http.Server` (D1) |
| Machine backend | **Built-in CNCjs GRBL backend**, carried over from CNCjs 1.11.5 and rewritten into TypeScript (`src/server/`) | Same logic as CNCjs, no external fork (D2, revised 2026-11-08; `BACKEND_INTEGRATION.md` §7.1) |
| Realtime client | **`socket.io-client@4.x`** | Protocol lock-step with the backend's Socket.IO 4 server (D3, revised: was 2.x with Socket.IO 2.2) |
| Styling | **Tailwind CSS v4** with CSS-variable design tokens (`@theme`) | As required; tokens are defined once |
| Primitives | **Radix UI**, only `@radix-ui/react-select` and `@radix-ui/react-dialog` | Accessible select and confirmation dialog without a full component library |
| 3D view | **three.js** (plain, no React wrapper) | Live machine visualisation; imperative updates avoid React re-renders at 4 Hz |
| Icons | `lucide-react` | Consistent stroke icons, tree-shaken |
| YAML | `yaml` | Syntax check and parsing of the FluidNC config (settings editor) |
| State | React `useSyncExternalStore` over one small module store | Native; no state library |
| Server runner | `tsx` (dev), `tsc` build of `server.ts` (prod) | Minimal |
| Fonts | System stacks only (no web-font download) | Works offline on a shop PC; system fonts ship optical sizing |

**Explicitly not used:** state libraries (Redux, Zustand), data-fetching libraries, ORMs or databases, a REST layer, i18n (English only for v1), animation libraries, charting libraries, React three.js wrappers, and any testing tooling (out of scope by policy).

---

## 4. Directory structure (`kinetiq/`)

```
kinetiq/
├── package.json                 name: "kinetiq"; scripts: dev / build / start / typecheck / fake-controller / dev:fake / mcp:token
├── server.ts                    custom server: http.Server + Kinetiq HTTP APIs + Next handler + SocketEngine + shutdown
├── tsconfig.json                app (Next)
├── tsconfig.server.json         server.ts → dist/server.js (CommonJS, Node target)
├── next.config.ts
├── postcss.config.mjs           @tailwindcss/postcss
├── public/favicon.svg
├── scripts/
│   ├── start.mjs                npm start: dist/server.js in production mode, on any shell
│   ├── dev-fake.mjs             npm run dev:fake: npm run dev with the fake controller's rc file
│   ├── mcp-token.mjs            npm run mcp:token: create/rotate the Kinetiq MCP token (hash in the rc file, MCP.md)
│   ├── fake-controller.py       fake FluidNC on a pseudo-terminal (FAKE_CONTROLLER.md)
│   ├── protocol-scenarios/      protocol diff: record.mts, compare.mjs, baseline/ (its own README.md)
│   └── build-fluidnc-schema.mjs generates src/lib/fluidnc/schema.json (SETTINGS_EDITOR.md)
├── docs/                        ← this documentation
└── src/
    ├── server/                  SERVER-ONLY. Imported by server.ts, never by src/app, src/components or src/lib.
    │   ├── backend.ts           loads the backend (rc file, secret, SocketEngine); closeAllControllers() for shutdown
    │   ├── session.ts           GET /api/kinetiq/session (JWT mint, Host check); isAuthorized() for the HTTP APIs;
    │   │                        socket handshake checks authorizeIPAddress() / validateUser()
    │   ├── jobs.ts              /api/kinetiq/jobs (job library)
    │   ├── macros.ts            /api/kinetiq/macros (saved macros, rc key kinetiq.macros; macro:run lookup)
    │   ├── fluidnc/             /api/kinetiq/machine-config (settings editor): exchange.ts, xmodem.ts, machineConfig.ts
    │   ├── mcp/                 /api/kinetiq/mcp (Kinetiq MCP, MCP.md): endpoint, auth, observer, arm switch,
    │   │                        sequencer, validation, tools/ (status, cam, jobs, motion)
    │   │   — the CNCjs GRBL backend, rewritten into TypeScript (BACKEND_INTEGRATION.md §7) —
    │   ├── protocol.ts          socket event/command names + payload types, shared with src/lib/cnc
    │   ├── engine/SocketEngine.ts  Socket.IO 4 server: handshake, list/open/close/command/write/writeln (was CNCEngine)
    │   ├── controller/          GrblController (coordinator, socket fan-out), StatusPoller, JobRunner, filters, commands
    │   ├── streaming/           Sender, Feeder, Workflow, MessageSlot, expressions ([expr] / %var=), builtins
    │   ├── serial/SerialConnection.ts  serialport v10 + ReadlineParser
    │   ├── grbl/                constants, parser/ (line parsers), GrblRunner (state + settings)
    │   ├── config/              settings.ts, ConfigStore.ts (rc file)
    │   ├── events/              EventTrigger, TaskRunner (rc `events` only; BACKEND_INTEGRATION.md §7.2)
    │   ├── store.ts, logger.ts, constants.ts, util/
    │   └── CNCJS_LICENSE        CNCjs MIT licence (provenance: BACKEND_INTEGRATION.md §7.1)
    ├── types/                   server-only typings referenced by src/server
    │                            (range_check, spawn-default-shell, gcode-parser); socket.io ships its own
    ├── app/
    │   ├── layout.tsx           <html>, fonts, metadata ("Kinetiq")
    │   ├── page.tsx             renders <Workspace/> (static shell)
    │   └── globals.css          Tailwind import, design tokens (@theme), glass material and motion
    ├── lib/
    │   ├── cnc/
    │   │   ├── protocol.ts      typed event maps, mirroring API_REFERENCE.md §2–4; baud rates
    │   │   ├── client.ts        socket singleton: startClient, listPorts, openPort, closePort, sendCommand,
    │   │   │                    sendGcode (Feeder), sendLine (writeln), sendOverride, loadProgram, stopJob
    │   │   ├── store.ts         machine store + useMachine(selector) + subscribe()
    │   │   ├── console-store.ts ring buffer (2,000 lines), per-frame batching, useConsole(), command history
    │   │   ├── derive.ts        pure views and gating: connectionView, machineStateView, jogView, axisControlsView,
    │   │   │                    jobView, overridesView, consoleView, settingsView, probeView, levelingView, macroView, …
    │   │   ├── commands.ts      line builders: jogLine, moveAxisLine, zeroAxisLine, homeAxisLine, goToZeroLines
    │   │   ├── lineSequence.ts  one-line-at-a-time sequences with stop rules (Probe Z, height map)
    │   │   └── probe.ts         Z probe with a touch plate
    │   ├── gcode/toolpath.ts    G-code → 3D toolpath (M5b)
    │   ├── jobs/library.ts      job library client
    │   ├── macros/              macro.ts (type, limits, validation; shared with the server), library.ts (API client + store)
    │   ├── leveling/            heightmap.ts, run.ts (probing), compensate.ts (BED_LEVELING.md)
    │   ├── fluidnc/             settings editor client: machineConfig.ts, configText.ts, schema.json
    │   └── ui/                  layout.ts (widget positions, kinetiq.layout.v1), spring.ts (drag/throw physics), keyboardJog.ts (keyboard jog key map and focus/dialog checks)
    └── components/
        ├── ui/                  design-system primitives (§9.6), incl. FloatingWidget
        ├── workspace/Workspace.tsx     page: 3D background, top bar, alert cards, widgets; mounts the socket
        ├── connection/ConnectionBar.tsx
        ├── safety/MachineControls.tsx  Home, Unlock, Hold/Resume, Reset (D4)
        ├── position/                   PositionPanel (readout, jog, Go to zero), AxisRow, ProbeSection (Probe Z widget)
        ├── job/                        JobPanel, Overrides, UploadDialog, RecentJobs
        ├── console/ConsoleWidget.tsx   log list + input (floating widget, §10.8)
        ├── macros/                     MacrosWidget, MacroDialog (floating widget, §10.10)
        ├── visualisation/              VisualisationPanel + MachineScene (three.js)
        ├── leveling/                   LevelingPanel (sheet), LevelingWorkspace, HeightMapView
        └── settings/                   SettingsPanel (sheet), SettingsEditor
```

**Import boundary (safety-relevant):** nothing under `src/app`, `src/components` or `src/lib` may import `src/server/**`. This keeps serialport and the Socket.IO engine out of Next's bundles and HMR, so the process can never hold two engines or two handles on the port.

---

## 5. Component responsibilities

| Unit | Responsibility | Talks to |
|---|---|---|
| `server.ts` | Boot order (`BACKEND_INTEGRATION.md` §5.1), routes `/api/kinetiq/{session,jobs,machine-config}`, shutdown | CNCjs modules, Next |
| `lib/cnc/client.ts` | Owns the **only** socket. Fetches a token, connects with `auth: { token }` (function form, so a reconnect sends the current token), refetches the token once if the handshake rejects it (`connect_error`), and exposes typed emitters. Never decides policy. | Socket.IO |
| `lib/cnc/store.ts` | Reduces server events into one immutable `MachineState`. Holds client flags: `connection.phase === 'opening'`, `userRequestedClose`, `stopSequence`, `jobErrors`, `configBusy`, `probe`, `leveling`. | client |
| `lib/cnc/derive.ts` | Pure functions from `MachineState` to UI state (connection, job, guards, times). **All gating rules live here.** | — |
| `lib/ui/layout.ts` | Widget positions, collapsed state and stacking order; live widget rectangles for the 3D view's Fit | localStorage |
| `ConnectionBar` | Widget 1 (top bar) | store, client |
| `VisualisationPanel` | Widget 2: full-window 3D view and its toolbar (§10.3) | store, layout |
| `PositionPanel` | Widget 3 | store, client |
| `JobPanel` | Widget 4 | store, client, job library |
| `ProbeSection` | Probe Z widget (§10.9) | store, `lib/cnc/probe.ts` |
| `ConsoleWidget` | §10.8 | console-store, client |
| `MachineControls` | Home, Unlock, Hold/Resume, Reset (D4, §10.6) | store, client |
| `ClaudeControl` | Kinetiq MCP level and the "Claude can move" arm switch (§10.6, `MCP.md`) | store, client |
| `ZGuardSection` | Z top, job floor and Z travel in the Work area box (`TRAVEL_LIMITS.md`) | store, client |
| `server/mcp` | Kinetiq MCP endpoint: tools over the same controller commands; all MCP checks run here, not in the browser | GrblController, `lib/machine/fit.ts`, `lib/cam` |
| `LevelingPanel`, `SettingsPanel` | Top-bar sheets (§10.9) | store, `lib/leveling`, `lib/fluidnc` |

---

## 6. State management

```ts
interface MachineState {
  backend: 'connecting' | 'online' | 'offline';       // socket lifecycle
  backendError: string | null;
  baudrates: number[];                                // extra rates from startup (rc file)
  ports: { port: string; manufacturer?: string; inuse: boolean }[];
  portsLoaded: boolean;
  connection: {
    port: string | null; baudrate: number | null;
    phase: 'closed' | 'opening' | 'open';           // client flag + verified events
    userRequestedClose: boolean;
    error: { kind: 'open-failed' | 'lost' | 'backend'; port: string | null; message?: string } | null;
  };
  controller: { type: string | null; state: GrblState | null; settings: GrblSettings | null; firmware: string | null };
  workflow: 'idle' | 'running' | 'paused';
  sender: SenderStatus | null;
  feeder: FeederStatus | null;
  program: { name: string; gcode: string; jobId: string | null; leveling: ProgramLeveling | null } | null; // gcode:load / unload
  stopSequence: { phase: 'idle' } | { phase: 'stopping'; startedAt: number } | { phase: 'failed'; message: string }; // Kinetiq Stop (API_REFERENCE §7.1)
  jobErrors: { startTime: number; messages: string[] } | null; // controller errors seen this run (API_REFERENCE §7.2)
  configBusy: boolean;                                // settings editor talking to the controller
  probe: ProbeRun;                                    // Z probe sequence (lib/cnc/probe.ts)
  leveling: LevelingRun;                              // height-map probing (lib/leveling/run.ts)
}
```

- **One store, selector hooks.** `useMachine(s => s.controller.state?.status.wpos)` re-renders only when the selected slice changes, compared with `Object.is`. Imperative consumers (the 3D view) use `subscribe()` and never re-render React.
- **The console is a separate store.** Line traffic (hundreds of lines per second when running `$$` or `$CD`) must not re-render the readouts. It is a ring buffer of 2,000 entries, each `{ id, kind, text, time, origin?, level? }`.
- **Program text is kept** (`program.gcode`, including the backend's appended `%wait` line) because the 3D view draws the toolpath from it (§10.3) and bed leveling compensates it.
- **Persistence is per browser and limited to preferences:** `localStorage` keys `kinetiq.connection` (last port and baud), `kinetiq.jog` (step and feed per unit system), `kinetiq.goZeroIncludeZ`, `kinetiq.keyboardJog` (keyboard jog on/off, off by default), `kinetiq.layout.v1` (widgets), `kinetiq.probe` (Probe Z settings), `kinetiq.leveling.settings` and `kinetiq.heightmap` (last height map); `sessionStorage` `kinetiq.consoleHistory` (last 50 console commands). Machine state is never persisted.

---

## 7. Data flow and synchronisation

```
server event ──▶ client.ts ──▶ store.reduce(event) ──▶ derive.* ──▶ widgets (render)
widget action ──▶ guard (derive.can*) ──▶ client.emit(...) ──▶ backend ──▶ server event ──▶ …
```

- **No optimistic machine state.** Clicking Jog changes nothing in the store. The new position arrives through `controller:state` within about 250 ms.
- **Attach on (re)connect.** After `startup`, emit `list`. If a port is `inuse`, emit `open(port, {baudrate: last or 115200})`. The backend attaches without reopening and replays the full state. The same path covers a page reload, a second tab, and backend reconnects.
- **Socket loss.** `backend: 'offline'`, an alert card under the top bar reads "Connection to the Kinetiq server was lost — machine state unknown. Reconnecting…", and every machine control is disabled. Socket.IO reconnects on its own and the attach step runs again (`connect` → `startup` → `list` → `open`). A handshake the server rejects is not retried by Socket.IO 4: an invalid or expired token is refetched once, after which the alert shows the server's reason.
- **Token failure** (`connect_error` / `error` with an auth message): fetch a new token once, then report the error.

---

## 8. Error handling strategy

| Layer | Strategy |
|---|---|
| Firmware errors and alarms | Shown in the console (classified and colored); alarm state appears in the header badge. During a job, pause-on-error is backend behaviour, and the Job widget shows **Error** with `holdReason.msg`. |
| Connection | Open failure and connection loss are distinct messages in an alert card under the top bar. They stay until dismissed (×) or the next successful open. No toasts. |
| Invalid user input | Validated before emitting: numeric baud, a finite feed above 0, an allowed jog step, a non-empty console line. Errors are shown inline. |
| Disallowed actions | Controls are **disabled with a stated reason** (tooltip and helper text) instead of failing silently. |
| Server startup failures | `server.ts` logs `[kinetiq] Failed to start` and exits non-zero if the backend cannot load, Next cannot prepare or the port cannot bind. Starting with a half-working backend is never allowed. |
| Client exceptions | Planned: a React error boundary per widget, so a rendering bug in one widget cannot blank the safety controls. **Not implemented yet**: there is no error boundary in `src/components` today. |

---

## 9. Design system: Kinetiq visual identity

### 9.1 Identity

**Kinetiq = precision in motion.** The interface should feel like a well-made instrument: dark, quiet, exact. Motion is implied by **alignment, rhythm and live numbers**, not by decoration.

- **Wordmark:** `KINETIQ` in the system sans, semibold, uppercase, tracked +0.12em, at 13 px in the top bar. The **Q tail** is the single brand flourish, drawn as a short vector stroke in the accent color, read as a toolpath leaving the letter. It is used only in the wordmark and favicon.
- **Tagline (metadata and about only):** "Advanced Motion Control".
- **Voice:** short, literal, machine-accurate. Write "Alarm: hard limit X", not "Oops!".

### 9.2 Principles applied

| Principle | Concrete rule |
|---|---|
| Simplicity, not minimalism | Every widget shows exactly its required fields, with the most important value largest. Nothing is hidden behind menus. |
| One accent | A single interactive color. Status colors are reserved for state. Everything else is neutral graphite. |
| No card soup | Panels are flat regions separated by 1 px hairlines on a single surface. No shadows, no gradients, no nested cards. |
| Mapping | Jog buttons sit where the axis moves. Work and machine coordinates are aligned columns. |
| Feedback | Press feedback on pointer-down. State is visible in exactly one place (the header badge for machine state). |
| Density without clutter | 4 px grid, 13 px base UI text, monospace numerals, labels in muted ink. |

### 9.3 Color tokens (dark theme only in v1)

| Token | Value | Use |
|---|---|---|
| `--bg` | `#0d0e10` | App background and gaps between panels |
| `--surface` | `#15171a` | Panels |
| `--surface-2` | `#1c1f23` | Inputs, buttons, segmented controls |
| `--line` | `#262a2f` | Hairlines and dividers |
| `--ink` | `#e7e9ec` | Primary text and readouts |
| `--ink-2` | `#a1a7af` | Secondary text (machine coordinates, metadata) |
| `--ink-3` | `#6b727b` | Labels and units |
| `--accent` | `#5ab8ff` | **Kinetiq Signal**: primary action, focus ring, selected segment, meter fill |
| `--accent-track` | `#1b3245` | Darker step of the accent hue: leveling progress track, pressed view toggles, drop-zone highlight (the Job `Meter` track is `--surface-2`) |
| `--ok` | `#0ca30c` | Connected, Completed |
| `--warn` | `#fab219` | Paused, Hold, Door, Waiting for controller |
| `--crit` | `#d03b3b` | Alarm, Error, Connection error/lost, Reset button outline |

**Validation (palette checker, dark, surface `#16181b`):** all five non-neutral colors pass **contrast ≥ 3:1** and the chroma floor. As expected, `--ok` and `--crit` are **not** separable under deuteranopia (ΔE 4.1), and an amber "serious" step was too close to `--warn` (ΔE 13.6). So:

1. Kinetiq uses **three** status levels, not four.
2. **Every status always pairs an icon with a text label.** Color is never the only signal.

Axis identity uses **letters, not colors**. The common X-red/Y-green/Z-blue scheme would collide with the status colors.

### 9.4 Typography

| Role | Font | Size / weight | Notes |
|---|---|---|---|
| UI text | `system-ui, -apple-system, "Segoe UI", sans-serif` | 13 px / 400, labels 11 px / 500 uppercase +0.06em | — |
| Panel titles | same | 11 px / 600 uppercase +0.08em, `--ink-3` | Quiet section labels, not headings |
| Work coordinates | `ui-monospace, "SF Mono", "Cascadia Mono", Menlo, monospace` | 34–40 px / 500, tracking −0.02em, `tabular-nums` | Aligned column of live values: tabular figures prevent jitter |
| Machine coordinates | mono | 15 px / 400, `--ink-2`, tabular | — |
| Job percentage | system sans | 28 px / 600, proportional figures | Standalone value (dataviz hero/stat rule) |
| Console | mono | 12.5 px / 1.5 line-height | — |

### 9.5 Space, shape, motion

- **Grid:** 4 px base. Panel padding 16 px; control height 32 px (jog buttons 52 px); gap between regions 1 px (`--bg` shows through as the hairline).
- **Radius:** 6 px for controls, 0 for panels (flush regions), 999 px for status badges.
- **Motion (emil-design-eng):**
  - Press: `transform: scale(0.97)` with 120 ms `cubic-bezier(0.23, 1, 0.32, 1)`.
  - Hover color: 120 ms `ease`, only under `(hover:hover) and (pointer:fine)`.
  - Meter fill: a plain width change, not animated (the 250 ms status tick already reads as steady progress).
  - Confirmation dialog: opacity plus `scale(0.98→1)` at 180 ms in and 120 ms out.
  - **No animation** on jog presses beyond press feedback, on readout changes, on console lines, or on state changes of the badge. Under `prefers-reduced-motion` only opacity fades remain.
- **Focus:** a 2 px `--accent` ring offset by 2 px on `:focus-visible`. Everything is keyboard-reachable.
- **Contrast mode:** under `prefers-contrast: more`, hairlines become `--ink-3` and `--surface-2` becomes `#24282d`.
- **Glass and floating chrome (2026-11-09):** see §9.7, which supersedes the flat-panel radius and 1 px gap rules above for the main workspace.

### 9.7 Glass material and floating motion (2026-11-09)

At the user's request the 3D view became the page background and every other region floats above it in a glass material (`globals.css`, apple-design §12 and emil-design-eng).

- **Three weights.** `.glass-bar` (top bar: lightest fill, hairline bottom edge), `.glass` (widgets, toolbar, alert cards: 64 % fill, 20 px blur, 14 px radius, bright 1 px top edge, soft lift shadow), `.glass-sheet` (Settings, Leveling, dialogs: denser fill, 28 px blur, deeper shadow). Inside glass, `--surface`, `--surface-2` and `--line` become translucent and `--ink-3` is lifted to `#848b94` so small labels stay legible over a moving background. Radix Select menus portal outside glass and stay opaque.
- **Background.** The WebGL canvas is transparent over a soft radial gradient (`.kq-scene-bg`), so the blur has depth to work with.
- **Accessibility.** `prefers-reduced-transparency` and `prefers-contrast: more` turn every glass surface solid (contrast mode also lifts borders to `--ink-3`). `prefers-reduced-motion` replaces springs, throws, slides and blur with short opacity fades.
- **Motion values.**
  - Widget drag: 1:1 with the pointer from the grab point, rubber-band resistance past the viewport edge (`lib/ui/spring.ts`).
  - Release: momentum projected with Apple's decay formula (rate 0.99), landing point kept on screen and snapped to an edge within 28 px, then independent X/Y springs carry the release velocity (critically damped, response 0.4 s; damping 0.86 after a flick > 400 px/s). Grabbing a moving widget stops it where it is.
  - Lift while dragging: `scale(1.012)` and a deeper shadow, 180 ms strong ease-out.
  - Collapse: grid rows `1fr → 0fr` with the content fading and softening (3 px blur), 240 ms strong ease-out; the chevron turns −90°. A widget that grows past the bottom edge moves up as it grows.
  - Entrance: widgets materialize (opacity, 6 px rise, `scale(0.98)`, blur 6 px → 0) over 320 ms, staggered 50 ms. Sheets materialize the same way at 260 ms over a fading scrim. Alert cards drop 8 px from the top bar.

### 9.6 Primitives (`src/components/ui/`)

| Primitive | Variants | Notes |
|---|---|---|
| `Button` | `primary` (accent fill), `secondary` (surface-2), `ghost`, `danger` (crit outline), `warn` (warn outline, Hold) | `disabledReason` prop renders a tooltip and `aria-describedby` |
| `SegmentedControl` | — | Jog step, jog feed. Arrow-key navigation. |
| `Select` | — | Radix Select: port, baud |
| `StatusBadge` | `neutral`, `accent`, `ok`, `warn`, `crit` | Always icon + label |
| `Readout` | `primary`, `secondary` | Mono, tabular, fixed decimals, unit suffix in `--ink-3` |
| `Meter` | `tone` (neutral, accent, ok, warn, crit) | Track plus fill, `role="progressbar"`, `aria-valuenow` |
| `FloatingWidget` | — | Glass widget: drag by the header, collapse to the header (chevron or double-click) with a compact summary, click to bring to front. Layout in `lib/ui/layout.ts`. |
| `ConfirmDialog` | — | Radix Dialog; used for **Stop job** and **Delete macro** (`cancelLabel` names the safe choice) |

---

## 10. UI/UX: layout and the four widgets

### 10.1 Layout (desktop-first, minimum 1280×720, designed at 1440×900)

> **Changed 2026-11-09:** the fixed grid of flat panels was replaced by a full-window 3D view with floating glass widgets (user request). The earlier grid layout is in the git history.

```
┌ glass top bar (fixed): KINETIQ │ connection │ ◉ STATE │ Leveling Settings ⊞ │ Home Unlock │ Hold Reset ┐
│ ┌ POSITION ───── G54 · mm ┐       (alert cards hang here)          ┌ JOB ─────────── ● Running ┐       │
│ │ readout, go to, jog,    │                                         │ program, progress, controls│       │
│ │ step / feed             │        3D VIEW = page background        └────────────────────────────┘       │
│ │                         │        (frames content in the           ┌ › CONSOLE ──── newest line ┐       │
│ └─────────────────────────┘         area the widgets leave free)    ┌ › PROBE Z ─────── Probe open ┐     │
│                          [ file · extents │ Iso Top Front │ ⌁ ⇢ │ ⌖ ⤢ ⌫ ]                              │
└────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **Layers (back to front):** 3D view (z 0) → status chip and view toolbar (z 5) → widgets (z 10–13, last touched on top) → sheets and their scrim (z 30) → alert cards (z 35) → top bar (z 40) → dialogs (z 40–50).
- **Widgets:** Position & Jog (560 px), Job (480 px), Probe Z (400 px; split out of the Position panel), Console (480 px, §10.8), Macros (440 px, §10.10). Fixed widths. Default slots: Position top-left, Job top-right, Probe Z bottom-right, Console just above it and Macros above Console, all three collapsed (they grow upward when opened). Position, collapsed state and stacking order are remembered per browser (`localStorage` `kinetiq.layout.v1`); **Reset layout** (icon button in the top bar) glides them back to their default slots.
- **Dragging** only from the header, never from controls inside it, so a jog press can never move a widget. A widget is kept fully on screen when it fits, otherwise its header stays visible; shrinking the window pulls widgets back in.
- **Collapsed widgets keep their status visible:** Position shows work X/Y/Z, Job keeps its status badge plus progress and file name, Probe Z keeps the probe input and the run state, Console shows the newest line that is not `ok`, Macros the number of macros (or "Sending · n queued" / "Commands held" while the Feeder is busy).
- **3D view:** fills the window; Fit and the view presets frame the content in the free area (window minus top bar, toolbar and open widgets on each side). The view toolbar sits at the bottom centre and slides sideways when an open widget reaches into the bottom band.
- **Sheets:** Settings and Leveling open as large glass sheets below the top bar over a dim scrim (non-modal), so Hold and Reset stay clickable.

**Why this arrangement:**
- **Connection lives in the top bar.** It is always visible and costs no panel space. Machine state appears **once**, as the header badge, so no widget repeats it.
- **Safety controls sit at the far right of the top bar.** That is a fixed, predictable location that never scrolls or reflows (apple-design: *familiarity / consistency*).
- **Position and Jog sit on the left.** It is the hands-on panel, and readout and controls sit together so the operator watches the numbers move while jogging (*grouping & mapping*).
- **The top bar never moves.** Widgets can be moved, collapsed and stacked, but the top bar (and with it Hold and Reset) is fixed, cannot be collapsed and stays above every widget and sheet.
- **The machine view is the canvas.** Controls float over it instead of taking strips of it away, and the operator decides what stays open (apple-design: *agency, flexibility*).
- **No navigation, no tabs, no pages.**

### 10.2 Widget 1: Connection (top bar)

| Element | Behaviour |
|---|---|
| Status | `StatusBadge`: **Disconnected** (neutral, ○), **Connecting…** (neutral, spinner), **Connected** (ok, ●), **Connection error** (crit, ▲). Sub-status after Connected: "Waiting for controller…" (warn) until the first status report. |
| Port | Radix Select listing `serialport:list` entries (port path, with the manufacturer or "in use" as a hint). Ports shown as "in use" belong to this backend; a remembered port that is not listed shows as "not detected". A refresh icon re-emits `list`. Disabled while connected. |
| Baud | Select, highest first: 250000, 230400, 115200 (default), 57600, 38400, 19200, 9600, plus any `startup.baudrates`. Disabled while connected. |
| Action | One button: **Connect** (primary) ↔ **Disconnect** (secondary). Disabled while connecting. |
| Identification | When ready: `FluidNC v3.7.8` (from the banner) or `Grbl 1.1h`. Hover shows port, baud and the GRBL-compat version. |
| Errors | An alert card under the top bar, dismissible, cleared by the next successful open. "Could not open /dev/cu.usbserial-0001. Check that the cable is connected and that no other program is using the port." or "Connection to /dev/cu.usbserial-0001 was lost. The controller may still finish moves it had already received." |

### 10.3 Widget 2: Visualisation (replaces the Console, 2026-11-08)

> **2026-11-09:** the view now fills the window as the page background (§10.1). Its controls moved into a floating glass toolbar at the bottom centre, together with the program name and cut extents; the legend sits at the bottom-left. Fit frames the content in the area the widgets leave free.

At the user's request the Console panel was replaced by a live 3D view of the machine position. The console came back on 2026-11-09 as a floating widget (§10.8).

| Element | Behaviour |
|---|---|
| Space | **Work coordinates in mm**, Z up as on the machine. Inch reports (`$13=1`) are converted to mm for the scene. |
| Scene | Grid on the work Z=0 plane (10 mm minor, 50 mm major, 600 mm wide); work-origin axes labelled X/Y/Z and **W0**; machine-origin marker **M0** at −WCO. |
| Tool | Accent cone whose tip is the live work position, a grey shank above it, a dashed drop line to Z=0 and a footprint ring on the grid for depth. |
| Path | Trail of recent tool positions (points at least 0.02 mm apart, capped at 20,000; the oldest half is dropped when full). Clear-path button. |
| Live updates | `VisualisationPanel` subscribes to the store imperatively (`subscribe`), so 4 Hz status updates never re-render React. The tool follows each status update with a short exponential smoothing (~90 ms) so motion reads continuously; **no smoothing under `prefers-reduced-motion`**. The readout panel remains the precise value. |
| Camera | Orbit (drag), pan (right-drag), zoom (scroll); presets **Iso / Top / Front**; **Follow tool** toggle; **Fit** frames the work origin, tool and path. Renders on demand only. The toolbar also toggles the program toolpath and the rapid moves. |
| States | A "No position — connect to a controller" chip under the top bar until a status report arrives; "3D view unavailable: …" instead of the canvas if WebGL is unavailable. |
| Loading | `three` is code-split with `next/dynamic` (`ssr: false`), so it loads only in the browser for this panel. |

Implementation: `src/components/visualisation/MachineScene.ts` (imperative three.js) and `VisualisationPanel.tsx` (panel, controls, store subscription). **Program toolpath (M5b).** The loaded program (`store.program.gcode`, from `gcode:load`) is parsed by `src/lib/gcode/toolpath.ts` (pure; G0–G3, IJK/R arcs in G17/G18/G19 incl. helical, G20/G21, G90/G91, G90.1/G91.1) and drawn as one `LineSegments` with a small shader. Each vertex carries its program line index, counted like the CNCjs Sender (non-empty lines), so the executed portion is a single uniform: while a job runs, lines `< sender.received` are greyed out and the rest stay in the accent; when the job completes or is stopped the whole program returns to the accent. The tool trail is cleared when a job starts and whenever the program is loaded, replaced or unloaded, so a finished or removed job leaves nothing behind. Feeds are opaque and depth-tested (an upper, passed layer hides the deeper passes beneath it in Top view); rapids are translucent grey, drawn after feeds without depth writes, and can be hidden. Arcs follow GRBL's plane conventions (G18 is the (Z, X) frame), so what is drawn is what the controller moves. The machine starts wherever it is, so the first positioning move of each axis is not drawn; axes a program never moves (2D laser jobs) are drawn at 0. G28/G30/G92/G10 make the position unknown until the next absolute move; G53 moves are not drawn. Fit and the view presets frame the program, tool and origin. A label shows the file and its cut extents (feed moves). Parsing the 188k-line `examples/gcode/github.gcode` takes ~120 ms (Node) and ~0.5 s from Load click to drawn, so it runs on the main thread.

Not shown yet: the machine travel envelope (FluidNC reports `$130-132` max travel, but the direction of travel from machine zero is not known from `$$` alone).

### 10.4 Widget 3: Position and Jog

| Element | Behaviour |
|---|---|
| Header | `POSITION`, plus active WCS (`G54`) and report units (`mm`/`in` from `$13`) on the right |
| Readout | Three rows (X, Y, Z) and two columns. **Work** is large, primary ink. **Machine** is small, secondary ink, under a `MACHINE` column label. Fixed 3 decimals in mm and 4 in inches. Values are dimmed (`--ink-3`) with "—" until the first status report. |
| Per-axis controls | Each X/Y/Z row (`AxisRow.tsx`) has: **Go to** — a work-coordinate target field + Go (Enter); sends an absolute jog `$J=G90 G21 X11 F<jog feed>` (feed-limited, soft-limit checked, cancellable with ■). While a target is typed, the panel status line shows the move in plain sight ("Move X to 11.000 mm (+10.000) at 1000 mm/min"). **Zero** — `G10 L20 P<active WCS> X0`, sets the current position as work zero (persisted by the firmware). **Home** — FluidNC single-axis homing `$HX` (direct write so it works from Alarm). Go to and Zero need Idle (Go to also Jog) and go through the Feeder; Home needs Idle or Alarm; all need an idle workflow. The Position column is 560 px wide to fit these. |
| Jog pad | 3×3 XY cross (Y+ top, Y− bottom, X− left, X+ right), plus a separate Z column (Z+ top, Z− bottom), offset by one column to show it is a different plane. The **centre button ■ is Stop jog** (`jogCancel`, `0x85`). Buttons are 52 px, with the letter and sign large and the arrow glyph small. |
| Step | Segmented control: `0.01 · 0.1 · 1 · 10 · 100` mm (inch mode: `0.001 · 0.01 · 0.1 · 1 · 4` in). |
| Feed | Segmented control: `100 · 500 · 1000 · 3000` mm/min (inch mode `4 · 20 · 40 · 120`), plus a custom numeric field validated to `0 < F ≤ 10000` mm/min (400 in/min); an invalid entry is flagged and reverts on blur. Step and feed are remembered per unit system in `localStorage`. **[Hardware check]** Real limits come from FluidNC's per-axis max rate, and the firmware clamps them anyway. |
| Gating | Enabled only when connected and ready, workflow idle, `activeState` Idle or Jog, the Feeder is not pending, and no Kinetiq sequence (Probe Z, height map, settings) is running. Otherwise all jog buttons are disabled and the reason appears under the controls ("Alarm — use Home or Unlock in the top bar first", "Jog is disabled while a job is running or paused", "Jog is not available while Hold"). Stop jog stays enabled whenever the controller is reporting, because status lags up to 250 ms and `0x85` is harmless when idle. |
| Keyboard jog | **Off by default; opt-in** with the **Keyboard jog** switch next to the `JOG` label (keyboard icon, label and On/Off; accent outline when on), saved in `localStorage` `kinetiq.keyboardJog`. When on, a key map is shown under the pad. Keys: **←/→** X−/X+, **↓/↑** Y−/Y+, **PageDown/PageUp** Z−/Z+, **Escape** Stop jog (`jogCancel`), **[ / ]** previous/next value of the Step list (no wrap). **One keydown = one step** of the selected step and feed: auto-repeat (`event.repeat`) is ignored and there is no hold-to-jog, on purpose (a lost keyup would leave the machine moving). A motion key sends exactly what its pad button sends, through the same function (`sendStepJog`) and the same gate (`derive.jogButtonView` = `jogView` + `jogDirectionView`), read from the store at the moment of the key press. `derive.keyboardJogView` adds two rules: keys only work while the Position widget is expanded, and Escape needs an idle workflow (so no key sends anything during a job; `0x85` does not stop a job). Keys are left alone (`lib/ui/keyboardJog.ts`) when focus is in an input, textarea, select, contenteditable, radio group (Step/Feed), listbox or the console log; when any dialog, sheet or Select menu is open; with Ctrl, Meta, Alt or Shift held; during IME composition; when the event was already handled; or when the page is hidden. A claimed key calls `preventDefault()` (arrows and PageUp/PageDown never scroll the page while it is on). One `window` `keydown` listener, added once by the panel and removed on unmount. Nothing animates on a key jog, and the readout still changes only when the controller reports. |

**Go to zero** (under the jog pad): moves to work X0 Y0, and Z0 only when **Include Z** is checked. When Z is included, Z is raised to 0 first if the tool is below work zero, so the tool never travels diagonally through the stock. Hovering shows the planned move in the status line (in warn colour when Z is excluded and the tool is below zero).

### 10.5 Widget 4: Job Status

Implemented in `src/components/job/` (`JobPanel`, `UploadDialog`, `RecentJobs`); state and gating in `derive.jobView()`; the library client in `src/lib/jobs/library.ts` (API: `API_REFERENCE.md` §7.4).

| Element | Behaviour |
|---|---|
| Header | `JOB`, plus the job `StatusBadge`: Idle (neutral ○), Running (accent ▶), Paused (warn ‖), Completed (ok ✓), Cancelled (neutral ■), Error (crit ▲), Stopping… (spinner). The hold or error reason sits in a strip under the program row ("M0 program pause · M0 (check pause)", "error:20 (Unsupported command) at line 2"). |
| Program | File name (middle-truncated), line count and size; **Open…** (upload menu) and **×** (unload). Both need an idle workflow. A height-map leveled program is marked **Leveled** (warn "map no longer lines up" when the work zero or WCS changed since probing; Start is then blocked, see `BED_LEVELING.md`). |
| Empty state | "No program loaded" + **Upload…** (primary), then the three most recent jobs with **Load**, and "View all (n)" when there are more. |
| Meter | Full-width `Meter` (tone follows the state). Percentage large on the right, `received / total` under it. Completed shows 100 % (the backend rewinds the Sender); Cancelled keeps the progress last seen this session. |
| Stat row | `STARTED` · `ELAPSED` · `REMAINING ≈ … (paused)` · `FINISHED`. Each has a hover note on its source and accuracy (`API_REFERENCE.md` §7.3). Before a start, `REMAINING` shows the estimated run time of the loaded program. |
| Overrides | `Overrides.tsx`: **Feed** and **Spindle** rows with −10 / −1 / percent / +1 / +10 / reset, plus the live feed (units/min) and spindle speed (rpm) from `FS:`. Percent from the controller's `Ov:` report (accent when not 100 %). Enabled whenever the controller is reporting, including during a job. |
| Controls (D4) | **Start** / **Run again** (primary; idle workflow, controller Idle, program loaded), **Pause** ↔ **Resume**, **Stop** (danger → `ConfirmDialog` → safe sequence: pause → wait for `Hold:0` → `gcode:stop {force:true}`; never forces during `Hold:1`; gives up after 15 s with a message). When Start is disabled its reason is shown at the left of the row. |

**Upload menu** (`UploadDialog`, Radix Dialog): a drop zone (drop or click to browse; accepted extensions and the 50 MB limit are stated) above the full **Recent jobs** list. Dropping a file uploads it to the library, then loads it onto the controller and closes the dialog. If loading is not possible (disconnected, job running) the file is still saved and the dialog says why it was not loaded.

**Recent jobs** (`RecentJobs`): name, lines · size, and the last run (✓ Completed / ■ Cancelled / ▲ Error, with a relative time, or "Never run"). The loaded job is marked **Loaded** instead of a Load button. The dialog adds a remove button per row.

### 10.6 Machine controls (top bar, D4)

Order, at the far right of the top bar: **[Claude] · Home · Unlock │ Hold/Resume · Reset** (`src/components/safety/MachineControls.tsx`, gating in `derive.machineControlsView`; the Claude control is `ClaudeControl.tsx`, gating in `derive.claudeView`).

- **Claude** (only when `KINETIQ_MCP` is not off): at `read`/`stage` a muted label ("Claude: read only" / "Claude: load only"); at `motion` the arm switch, ghost "Claude cannot move" or warn-outlined "Claude can move" (`role="switch"`), showing Claude's current activity while a motion tool runs. The backend turns it off on any new alarm (`MCP.md`).

- **Home** (secondary): `$H`. Enabled in Idle or Alarm with the workflow idle. Moves the machine; no confirmation, because homing is a routine start-of-session action.
- **Unlock** (secondary): `$X`. Enabled only in Alarm with the workflow idle. Hover note: machine position may be unknown.
- **Hold** (warn outline): feed hold, or job pause while running. Always enabled while connected, because status lags up to 250 ms and `!` on an idle machine is harmless. Becomes **Resume** (primary) while the state is Hold/Door or the workflow is paused; disabled during `Hold:1` (decelerating) and `Door:1` (door open).
- **Reset** (crit outline): soft reset. Always enabled while connected; no confirmation, because hesitation is worse than a reset. Hover note: "Not an emergency stop."
- **Alarm hint:** while the state is Alarm, a glass card under the top bar (it cannot be dismissed) explains that motion is blocked until Home or Unlock, and that Reset alone does not clear it (observed on the controller).
- All controls are hidden while disconnected; their positions never change while connected.

### 10.7 Empty, disconnected and edge states

- **Backend offline:** a crit alert card under the top bar, and all controls disabled.
- **Disconnected:** readouts show "—", jog is disabled, and the console keeps its history with the input disabled (placeholder "Connect to a controller first").
- **Alarm:** the header badge shows `◆ ALARM`, the Position panel shows the unlock hint, and the latest `ALARM:` line is pinned at the top of the console until the state clears.

### 10.8 Console (floating widget, 2026-11-09)

The deferred M3 console returns as a fifth floating widget (480 px). It starts collapsed, in the right column above Probe Z, and grows upward when opened. Collapsed, its header shows the newest line that is not `ok`, coloured by class.

| Element | Behaviour |
|---|---|
| Source | `serialport:read` (incoming) and `serialport:write` (outgoing, echoed by the server to every tab with the sender's `__sender__`). Nothing is echoed locally, so there are no duplicates, and a command typed in another tab appears in every tab. Status polling is written without an echo and its replies are only forwarded when a user sent `?` / `$G`. |
| Store | `console-store.ts`: ring buffer of 2,000 entries; appends are batched per animation frame (a timer in background tabs), so a `$$` burst costs one render. The list re-renders only when its lines change. |
| Rows (API_REFERENCE §6.1) | Writes: `›` in accent for this tab; writes from another tab or from Kinetiq's server-side sequences (settings) carry an `OTHER TAB` / `KINETIQ` tag. `error:` rows red on a tinted band, `ALARM:` bolder; `[MSG:]` with an info / warn / error glyph and colour; `ok` small and dim; `$n=v (description, units)` as the backend formats it; `> line (ln=N)` italic. Timestamps on hover. |
| Follow | The list follows the newest line until the user scrolls up; then a **Jump to latest · n** pill counts what arrived. Sending a command returns to the bottom. |
| Pinned alarm | While the controller is in Alarm, the latest `ALARM:` line stays pinned at the top of the list. |
| Input | Enter sends with `writeln` (direct, not queued, so `$X`, `$H`, `?` work in Alarm). ↑/↓ walk this tab's last 50 commands (session storage), Esc clears. Disabled with the reason as placeholder when not connected, while a job runs or is paused (hazard H1) and while a Kinetiq sequence (probe, height map, settings) owns the port (`derive.consoleView`). A note under the input says lines run immediately, motion included. |
| Clear | Clears this tab's view only. |

### 10.9 Probe Z widget and the Leveling / Settings sheets

- **Probe Z** (`ProbeSection.tsx`, sequence in `lib/cnc/probe.ts`): touch-plate probing that sets work Z0 on the stock surface. Settings (plate thickness, required, no default; max travel 25 mm; fast 100 / slow 25 mm/min; back-off 2 mm; retract 5 mm) are range-checked and kept in `localStorage`. The sequence is `G21 G91` → fast `G38.2` → back off → slow `G38.2` → `G90` → `G10 L20 P<wcs> Z<thickness>` → retract → restore the previous G90/G91 and units. Lines go one at a time through the Feeder (`lib/cnc/lineSequence.ts`) and the run stops at the first `error:`, `ALARM:`, probe report without contact, timeout or lost connection. Cancel sends Feed hold, then Reset. Gating (`derive.probeView`): connected, workflow idle, controller Idle, Feeder not pending, no other Kinetiq sequence, and the probe input (`Pn:` contains `P`) not already touching. The header shows the live probe input.
- **Leveling** (top bar): opens the height-map sheet (`LevelingPanel` → `LevelingWorkspace`, `HeightMapView`). Flow, safety rules and compensation are in `BED_LEVELING.md`.
- **Settings** (top bar): opens the FluidNC machine settings sheet (`SettingsPanel` → `SettingsEditor`), backed by `/api/kinetiq/machine-config`. See `SETTINGS_EDITOR.md`.
- Both sheets are non-modal Radix Dialogs below the top bar (§10.1), so Hold and Reset stay reachable. Below 1600 px window width their top-bar buttons are icon-only.

### 10.10 Macros (floating widget, 2026-11-11)

Named, saved G-code snippets run with one click (`src/components/macros/MacrosWidget.tsx`, `MacroDialog.tsx`; client `lib/macros/library.ts`; shared rules `lib/macros/macro.ts`; backend `src/server/macros.ts` and the `macro:run` command, `API_REFERENCE.md` §7.6). Starts collapsed in the right column above the Console.

| Element | Behaviour |
|---|---|
| List | One row per macro: name, line count and first line (mono), **Run**, **Edit** (pencil), **Delete** (trash). Empty state: a short explanation and **Add macro** (primary). **Add macro** under the list otherwise. |
| Run | Sends only the macro id (`macro:run`). The backend reads the content, refuses when the machine is not ready (a `[MSG:WARN: Kinetiq: macro … not run. …]` console line) and otherwise queues the lines on the Feeder exactly like the jog / console `gcode` path, so the feeder filter (`[expr]`, `%var=`) and TravelGuard (every `$J=` kept inside the travel limits) apply. No confirmation, like the console; the row's hover note says how many lines go out now. |
| Gating | `derive.macroView` (shares `feederSequenceGate` with Probe Z and the height map): connected and ready, workflow idle, controller Idle (not Alarm), the Feeder empty (nothing queued, in flight or held) and no Kinetiq sequence (probe, height map, settings). Disabled Run buttons carry the reason, which is also shown next to **Add macro**. The backend applies the same rules (except the browser-only probe/height-map flags) before it queues anything. |
| Running | While Feeder lines are queued or in flight the widget shows **Sending · n lines queued** and how to stop it. **Stopping a macro: Hold, then Reset in the top bar.** Hold (`!`) stops the motion; Reset (`reset`: workflow stop, `feeder.reset()`, `0x18`) drops every queued line. Stop jog (`0x85`) only ends the current jog and the next queued line would still be sent; the Job widget's Stop does not apply (no job). No dedicated stop button was added. |
| Editor | Radix Dialog: name and a monospace textarea, with the line and character count. The shared validator runs before Save (server checks again): name 1–60 characters; 1–10,000 characters of plain printable ASCII (other characters reach the port as bytes 0x80–0xFF, which GRBL reads as real-time commands); no `%wait` (holds the job Sender in a manual line, CNCjs quirk) and no M0/M1/M6 (they hold the Feeder until Reset). Names are unique (case-insensitive); at most 50 macros. Editing needs no connection. |
| Delete | `ConfirmDialog` ("Delete macro?", Keep / Delete). |
| Sync | The list is not machine state: it lives in its own store, refreshed when the widget mounts or is opened, when the tab regains focus or becomes visible, and after each change. A 404 on edit refreshes the list (deleted in another tab). |
| Keyboard jog | The editor is a dialog with inputs, so `lib/ui/keyboardJog.ts` leaves every key alone while it is open (checked on the fake controller with keyboard jog on). |

---

## 11. Next.js integration strategy

- **Single route `/`.** `page.tsx` is a Server Component that renders a static shell plus `<Workspace/>`, a Client Component that owns the socket lifecycle. No Server Actions, no Route Handlers, no data fetching on the server.
- **Custom server owns the process.** `next({ dev, hostname, port, httpServer: server })`, then `app.getRequestHandler()` for everything except Kinetiq's own HTTP APIs (`/api/kinetiq/session`, `/api/kinetiq/jobs/*`, `/api/kinetiq/machine-config/*`, `/api/kinetiq/macros/*`, handled by `server.ts`) and `/socket.io/*` (answered by Engine.IO).
- **Environment:** `KINETIQ_HOST` (default `127.0.0.1`), `KINETIQ_PORT` (else `PORT`, default `8000`), `KINETIQ_RC` (default `~/.kinetiqrc`), `KINETIQ_LOG_LEVEL` (backend log level, default `info`), `KINETIQ_JOBS_DIR` (default `~/.kinetiq/jobs`), `KINETIQ_CONFIG_BACKUP_DIR` (default `~/.kinetiq/config-backups`). `NODE_ENV=production` selects production mode.
- **Scripts:**
  - `dev`: `tsx watch server.ts`, excluding `src/app`, `src/components` and `src/lib` from the watch (Next's HMR handles those, so editing the UI never restarts the server or closes the port)
  - `build`: `next build && tsc -p tsconfig.server.json`
  - `start`: `node scripts/start.mjs` (sets `NODE_ENV=production`, then loads `dist/server.js`; a Node launcher so it also works in Windows shells)
  - `typecheck`: `tsc --noEmit` for the app and the server
  - `fake-controller`, `dev:fake`: fake FluidNC for development (`FAKE_CONTROLLER.md`)
- **Never** set `output: 'standalone'`, because it does not trace a custom server.
- The backend ships inside Kinetiq (`src/server/`), so there is no external build to check at boot.

---

## 12. Future expansion (designed for, not built)

Excluded from v1, but the architecture adds them without restructuring: WCS screens, light theme. (G-code visualisation, a job library, Z probing, bed leveling, feed/spindle overrides, opt-in keyboard jogging (§10.4), macros (§10.10), the Z guard and Kinetiq MCP (`MCP.md`) have since been built the same way.) Each would be a new component reading the same store and using an existing backend command (`API_REFERENCE.md` §11). No abstraction is pre-built for them.
