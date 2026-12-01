# MCP integration: implementation plan

**Status:** implemented (phases 1–4), 2026-12-01. The user documentation is [MCP.md](MCP.md); this document keeps the design and its reasons.
**Goal:** let Claude Code (or another MCP client) connect to Kinetiq, read the machine state, turn a plain-language request into a job, check that job against the machine's real limits, and run it: load it, home, jog, set work zero, probe Z, start, pause and stop.

Example request:

> "There is a 30 × 40 cm sheet of MDF on the table, from the bottom-right corner to the top-left. Drill 5 mm holes in it, evenly spaced 10 mm apart."

### What changed while implementing

- **The 200 × 200 mm travel is a placeholder.** Every machine is expected to measure its own travel with the existing measurement; Claude says when the travel is not measured and offers `measure_travel`. The example below uses the placeholder only to show the "does not fit" path.
- **Stop tools need no arm switch** and are available from `KINETIQ_MCP=stage` (`pause_job`, `stop_job`, `jog_cancel`, `feed_hold`, `reset`): stopping must always be possible.
- **`$H` no longer counts Z as homed** (Z has no switch); `homed.z` means "Z top is set".
- **`start_job` needs `checklist_confirmed_by_user: true`**, so the model has to ask before it starts a job.
- **An expected alarm does not disarm**: `measure_travel` trips ALARM:1 on purpose and keeps the switch on for that one alarm. The alarm still clears Z top, so the person sets it again.
- **Not done, follow-ups:** the Probe Z widget's own probe is not yet capped by the coarse floor and has no continuity check (only MCP `probe_z` has both); the 3D view does not draw the Z limits; the probe-based Z travel measurement (collet nut on the plate) is manual.
- **Scenario numbering:** `11-macros` already existed, so the MCP scenario is `12-mcp` (one scenario covering staging and motion).

---

## 1. Decisions

| # | Decision | Consequence |
|---|---|---|
| D1 | **Claude may move the machine.** | Motion tools are part of the plan (§4, tier 3), not an optional extra. Every motion tool goes through backend checks that do not depend on the UI. |
| D2 | **X and Y have limit switches at both ends**, so X/Y cannot crash into the frame. | X/Y rely on the existing `TravelGuard` (soft envelope) with the switches as the hard layer. A switch hit still raises an alarm, loses position and ruins a running job, so Claude stays inside the envelope anyway. The bit can still hit clamps or the stock in X/Y when Z is low (§3.4). |
| D3 | **Z has no switch at either end and no homing.** Too high, the spindle mount hits the Z stepper motor; too low, the ER11 collet nut hits the table. | A new **Z guard** (§3) is required before Claude may move Z at all. This is the main new safety work in the plan. |
| D4 | **Travel measurement already exists** (`TravelGuard` measure / apply / backoff, `docs/TRAVEL_LIMITS.md`). | Claude reads whether X/Y were measured and can run the existing measurement itself (`measure_travel`), instead of new code. |
| D5 | **The spindle is driven by `M3 S… / M5`** (PWM spindle, `$30` max). | Generated programs switch the spindle on and off themselves. Spindle-on is a motion-class action (§4). |
| D6 | **This document is in English**, like the rest of `docs/`. | |

Kinetiq's Hold and Reset are software commands and do not replace a hard-wired e-stop. That applies to MCP too, and `docs/MCP.md` will say so on its first screen.

---

## 2. Architecture

### 2.1 Where the MCP server runs

**In the Kinetiq process, as a Streamable HTTP endpoint at `/api/kinetiq/mcp`.**

```
Claude Code ──HTTP (Bearer token, loopback only)──▶ server.ts
                                                     ├─ /api/kinetiq/{session,jobs,macros,machine-config}  (existing)
                                                     ├─ /api/kinetiq/mcp ──▶ src/server/mcp/  (NEW)
                                                     │                        ├─ McpServer + tools
                                                     │                        ├─ MachineObserver (pseudo-socket)
                                                     │                        ├─ McpSequencer (step-by-step lines)
                                                     │                        └─ controller.command(...)
                                                     ├─ /socket.io/* ──▶ SocketEngine ──▶ GrblController ──▶ serial port
                                                     └─ Next.js (UI)
```

Why not a separate stdio bridge that connects over Socket.IO like the browser:

- **One engine, one handle on the port.** MCP uses the same `GrblController` and the same `command()` table in the same process. A bridge would be a second Socket.IO client and would have to copy the sequencing in `client.ts` (load, stop sequence, probe).
- **The checks are on the server or in pure modules already.** `TravelGuard` is in the backend; `src/lib/machine/travel.ts` and `src/lib/gcode/toolpath.ts` have no imports and the server may import them (only the reverse is forbidden).
- **The UI stays live without changes.** Everything MCP does goes through the controller, which broadcasts to every attached socket, so the UI shows a loaded program, a jog or a running job exactly as if a person had done it. There is no optimistic state in the UI, and none is added for MCP.

**Constraint:** Claude Code must run on the same computer as Kinetiq (loopback). A cloud session cannot reach `127.0.0.1`, and tunnelling the endpoint will not be supported.

### 2.2 New modules

```
src/server/mcp/
  index.ts          handleMcp(req, res, settings, store): auth, transport, McpServer
  auth.ts           loopback Host + Origin + Bearer token checks
  observer.ts       MachineObserver: attaches to the open controller as a ControllerSocket,
                    keeps the latest state and a console ring buffer
  machine.ts        facade: find the single open controller, state summaries, refusal rules
  arm.ts            the "Claude may move the machine" switch and its rules (§4.4)
  sequencer.ts      server-side line sequencer: one line, wait for ok / error / ALARM / timeout
  tools/
    status.ts       tier 0 (read)
    cam.ts          tier 1 (generate, validate, estimate)
    jobs.ts         tier 2 (stage, unload)
    motion.ts       tier 3 (home, jog, zero, probe, spindle, start, pause, resume, stop, measure)
  prompts.ts        the "cnc-job-planning" prompt (§6)
src/lib/cam/        pure, no dependencies (a UI "Drill grid" widget could reuse it later)
  drillGrid.ts      hole pattern → G-code
  lint.ts           extra rules for G-code that comes from MCP
src/lib/machine/
  fit.ts            the pure core of programFitView (takes plain values, not MachineState)
  zguard.ts         Z envelope maths (§3), used by TravelGuard, derive.ts and MCP
src/lib/cnc/
  probeSteps.ts     the pure step list of the Z probe (moved out of probe.ts)
```

`server.ts` gets one more route, like the other `/api/kinetiq/*` handlers. The import boundary (nothing in `src/app`, `src/components` or `src/lib` imports `src/server/**`) is unchanged.

### 2.3 Dependencies

- `@modelcontextprotocol/sdk` (exact pin) and its peer dependency `zod`. Used: `McpServer.registerTool(...)` with zod input schemas and `readOnlyHint` / `destructiveHint` annotations, and `StreamableHTTPServerTransport.handleRequest(req, res, body)`, which works on a plain `http.IncomingMessage` without Express.
- **Stateless** transport mode in v1 (`sessionIdGenerator: undefined`). Progress of long operations is read with polling tools (`get_job`), so resource subscriptions are not needed yet.
- No testing tools (project policy). For manual checks the MCP Inspector is run with `npx` and not added to `package.json`.

### 2.4 Reading state: MachineObserver

`GrblController.addConnection(socket)` only needs `{ id, emit }` (`ControllerSocket`) and replays the full state when a socket attaches (`serialport:open`, `controller:settings`, `controller:state`, `sender:status`, `gcode:load`, `workflow:state`, `machine:limits`). The observer implements that interface:

- It watches `controllers[port]` in the store, attaches when a controller opens and detaches when it closes.
- It keeps the latest `controller:state`, `sender:status`, `workflow:state`, `machine:limits` and `feeder:status`.
- It keeps a 500-line ring buffer of `serialport:read` / `serialport:write` for `get_console` and for the sequencer.
- The controller code does not change. To verify during implementation: whether a pseudo-socket in `sockets` changes any "how many clients" behaviour. If it does, the observer is kept out of that count.

### 2.5 Server-side sequencing

Today the probe sequence (`probe.ts` → `lineSequence.ts`) and the stop sequence (`client.ts stopJob()`) run in the browser. MCP motion needs them on the server, because a tool call must not depend on an open browser tab:

- `src/server/mcp/sequencer.ts`: sends one line through the Feeder (`command('gcode')`) and waits for its `ok` before the next; fails on `error:N`, `ALARM:N`, a probe report without contact, a timeout or a lost connection; supports cancel (feed hold + soft reset). Same rules as `lineSequence.ts`, written against the observer instead of the browser store.
- The step list of the Z probe moves into the pure `src/lib/cnc/probeSteps.ts`, so the browser and the server build identical lines. `probe.ts` keeps its runner; `record.mts` mirrors the step list (CLAUDE.md rule).
- A server-side `stopJob` with the same order as the client (pause → Hold:0 → `gcode:stop {force:true}` → soft reset), used by MCP. The UI keeps its own until a later change moves both onto one backend command.

### 2.6 Authentication and hardening

A local HTTP MCP server is a classic target for DNS rebinding and browser CSRF, and this one can move a machine:

1. **Off by default.** `KINETIQ_MCP=off|read|stage|motion`, default `off`. `read` = tiers 0–1, `stage` = tiers 0–2, `motion` = all tiers. Motion also needs the arm switch in the UI (§4.4).
2. **Loopback Host only** (`isLoopbackHost`, existing), and any request with an `Origin` header is refused (browsers send one, MCP clients do not). The SDK's `allowedHosts` / DNS-rebinding protection gets the same list.
3. **A separate long-lived MCP token.** The UI's short-lived session JWT is not used. `npm run mcp:token` creates a random token, stores only its **sha256** in the rc file (`kinetiq.mcp.tokenHash`) and prints the command to copy:
   ```bash
   claude mcp add --transport http kinetiq http://127.0.0.1:8000/api/kinetiq/mcp \
     --header "Authorization: Bearer <token>"
   ```
   Running it again rotates the token. Whether a running server picks up the new hash from the rc file is checked during implementation.
4. **Size and count limits:** request body ≤ 2 MB, generated program ≤ 200 000 lines, ≤ 5 000 holes per pattern, ≤ 50 mm per Z jog call.
5. **Audit trail.** Every tool call is logged with `logger('mcp')`. Every call that writes to the controller also prints a console line `[MSG:INFO: Kinetiq MCP: …]` (as `macro:run` does with `controller.emit('serialport:read', …)`), so the person at the machine sees what Claude did and why.
6. **Claude Code permissions (recommended setup in `docs/MCP.md`):** read tools may be allow-listed; `stage_job` and all motion tools stay on `ask`, so each one shows its arguments before it runs.

---

## 3. Z guard (prerequisite for any Z motion by Claude)

### 3.1 The problem

Z has no switch and is never homed, so FluidNC's machine Z is just "0 where the controller booted". Kinetiq cannot know where the top (spindle mount against the Z motor) or the bottom (ER11 nut against the table) is. On top of that, the lowest safe point **with a bit in** depends on the bit's stick-out and on the stock, so it changes with every tool change.

### 3.2 Three Z limits

| Limit | Meaning | How it is set | Lifetime |
|---|---|---|---|
| **Z top** (ceiling) | Highest safe machine Z, below the spindle mount touching the motor | **Set Z top** in the Position widget: the person jogs Z up to a safe high point and confirms; Kinetiq stores the current machine Z. Claude cannot set it. | Like "homed": cleared on controller restart and on a position-losing alarm. A Kinetiq soft reset keeps it. |
| **Job floor** (the real floor) | Lowest point the **bit tip** may reach | From work Z0 (set by `probe_z` on the stock top **since Z top was set**) and `set_stock { thickness, spoilboard_allowance, tool_stickout }`: the tip may go below Z0 by at most **min(thickness + spoilboard_allowance, tool_stickout − 3 mm)**. The first term keeps the bit out of the table; the second keeps the ER11 nut above the stock top (the nut is `tool_stickout` above the tip). | Until work Z, the stock or the tool changes |
| **Z travel** (coarse floor) | Distance from the top stop down to the ER11 nut touching the table, no bit | Measured once and saved in the rc file (`kinetiq.travel.z`): typed in after measuring by hand, or measured with the probe (touch plate on the table, clip on the metal collet nut, slow `G38.2` down). | Permanent (machine geometry) |

The ceiling is **Z top − 2 mm**. The floor is the **job floor**, and it exists only after `probe_z` and `set_stock`. Z travel gives only a **coarse floor** (Z top − Z travel + 5 mm) that caps how far `probe_z` may search. It is coarse because it is only correct if Z top was set at the real top: if the person sets Z top lower, the ceiling becomes stricter (safe) but the coarse floor moves below the real table (not safe). That is why nothing but the probe's search depth relies on it.

### 3.3 Where it is enforced

- **`TravelGuard` / `limitJog`**: `limitJog` already handles any axis whose envelope range is not null. With Z top set, `envelope.z` gets the ceiling (and the job floor once it exists; until then the floor side is open for the person), and every `$J=` jog is held to it, **including jogs from the UI and the console**. Until Z top is set, `homed.z` is false; the UI keeps today's behaviour (Z free) so the person can drive Z to set Z top.
- **Claude's Z jogs** are stricter than the person's: refused until Z top is set; **downward only after the job floor exists**, and never below it. Before that, the only way Claude can lower Z is `probe_z`, which stops on contact.
- **Program fit** (`checkFit` via the new `fit.ts`): `checkFit` checks every axis whose envelope is set, so Z is checked automatically once `envelope.z` exists. The program's lowest Z (work) is checked against the job floor and its highest Z against the ceiling. The UI's `programFitView` shows the same result, so Start in the UI is gated the same way.
- **Probing**: `probe_z` first runs a **continuity check**: the person touches the plate to the bit and Kinetiq must see the probe pin (`Pn:P`, `probeTouching()`) go active and then inactive again. Only then does it probe, with `maxTravel` capped at the coarse floor. A loose clip therefore cannot drive the nut into the table: the check fails before any move.
- **Feeds**: Claude's Z jogs below work Z0 + 5 mm are capped at 300 mm/min.

Turning this on changes what reaches the serial port for jogs, so `10-travel-limits` gets a Z case and its baseline is re-recorded; with `KINETIQ_TRAVEL_LIMITS=off` the Z guard is off too.

### 3.4 Rules for Claude's X/Y moves

The X/Y switches protect the frame, not the work. Claude may jog X/Y only when:

- X and Y are homed (existing `TravelGuard` rule), and
- Z top is set and Z is at or above the **safe height** (work Z0 + `safe_z`, default 5 mm), or the move is a pure Z-up retract. This keeps the bit out of clamps and the stock during travel.

### 3.5 Hardware recommendation

A switch at the top of Z (with Z homing as FluidNC's first homing cycle) would replace "Set Z top" with homing and remove the main human step from the list above. The software Z guard is designed so that, once Z homes, `homed.z` simply comes from homing instead of the button; nothing else changes.

---

## 4. Tools

### Tier 0: read (`readOnlyHint: true`), `KINETIQ_MCP ≥ read`

| Tool | Returns |
|---|---|
| `get_machine_status` | port and connection, `activeState`, workflow, alarm code, MPos/WPos (mm), active WCS and WCO, units, feed/spindle, overrides, homed axes, Z top set or not, arm state |
| `get_machine_geometry` | The machine described **in words**: "Home is the bottom-right corner = machine X0 Y0. X runs negative to the left, Y positive toward the back. Allowed X −198…0, Y 0…198 mm (measured / default). Z: top set at machine Z …, travel … mm, floor …" plus `$110–$112` max rates, `$30` max spindle speed, spindle type |
| `get_job` | loaded program name, lines, bounds (work), fit result, sent / total lines, elapsed / remaining time, hold reason |
| `get_console` | the last N console lines (sent and received), filterable (`error:`, `ALARM:`, `MSG`) |
| `list_jobs`, `list_macros` | the existing HTTP APIs' content |

The same data is offered as MCP resources (`kinetiq://machine/status`, `kinetiq://machine/geometry`, `kinetiq://job/current`).

### Tier 1: generate and check (nothing reaches the machine), `KINETIQ_MCP ≥ read`

**`generate_drill_grid`** calls the pure `src/lib/cam/drillGrid.ts`. All lengths in mm.

| Field | Meaning |
|---|---|
| `stock: { width, height, thickness }` | X size, Y size, thickness |
| `origin_corner` | `bottom-right` \| `bottom-left` \| `top-right` \| `top-left` \| `center`: where work X0 Y0 is on the stock |
| `margin` or `margin_x / margin_y` | stock edge to the first hole centre |
| `pitch` \| `pitch_x / pitch_y` \| `count_x / count_y` | spacing or number of holes |
| `spacing_mode` | `center_to_center` (default) \| `edge_gap` (web between holes) |
| `hole_diameter`, `tool_diameter` | equal → peck drilling; hole larger → helical interpolation |
| `depth` or `through` + `breakthrough` | blind depth, or thickness + breakthrough into the spoilboard |
| `peck_depth`, `safe_z`, `retract_z` | |
| `plunge_feed`, `feed`, `spindle_rpm` | capped by `$110–$112` and `$30` |
| `order` | `serpentine` (default, short travel) \| `rows` |
| `keepout: [{ xMin, xMax, yMin, yMax }]` | clamps and screws: holes inside are skipped |

Returns `{ draft_id, stats: { holes, rows, cols, skipped }, bounds, fit, lint, estimate, preview }`. The G-code is kept on the server for 30 minutes under `draft_id`; only the first ~40 lines go back in the reply.

Rules for generated G-code:

- Header comments with the parameters, hole count and `Generated by Kinetiq MCP`.
- `G21 G90 G17 G94 G54`, then `G0 Z<safe>` before any X/Y move, `M3 S<rpm>` (FluidNC waits `spinup_ms` itself), and at the end `G0 Z<safe>`, `M5`. Whether to add `M30` depends on how it interacts with the `%wait` line Kinetiq appends; checked during implementation.
- **No canned cycles** (`G81–G83`): GRBL/FluidNC do not support them and `toolpath.ts` would not draw them. Pecks are expanded into plain `G0` / `G1` lines.
- Never `G28/G30/G53/G92/G10`, `$` lines, `%` lines or `[expr]`.

**`validate_gcode`** checks G-code or a `draft_id`:

1. **Fit**: `parseToolpath` + `checkFit` on the server with `TravelGuard`'s envelope (now including Z), homed state, and WCO / WCS / MPos from `GrblRunner`. The core of `programFitView` moves to `src/lib/machine/fit.ts`, which takes plain values; the UI calls the same function. One rule, two callers.
2. **Job floor**: the program's lowest Z against the job floor (§3.2).
3. **MCP lint** (`src/lib/cam/lint.ts`): `G21` required; forbidden: the list above plus `M0/M1/M6` and `%` / `[` / `$` lines (these go to the backend's expression sandbox or to system commands); feeds ≤ `$110–$112`, spindle ≤ `$30`; no cutting move below Z0 before `M3`; size limits.
4. **Time**: `buildTimeModel` + `motionLimits` from `src/lib/gcode/estimate.ts` (pure).

Returns `{ ok, blocks: string[], warnings: string[], fit, estimate }`. Tiers 2 and 3 refuse while `blocks` is not empty.

### Tier 2: stage, `KINETIQ_MCP ≥ stage`

**`stage_job({ draft_id | gcode, name, replace? })`**

1. Refusal rules (same family as `macroRunRefusal`): port open; workflow idle; no exclusive / settings operation; Feeder empty; controller Idle or Alarm (loading does not move anything).
2. `validate_gcode` again; refuse on `blocks` (not homed / Z top not set is a warning here, because starting is checked again in tier 3 and in the UI).
3. Save to the job library (internal function of `jobs.ts`, name `Claude – <name>`).
4. `controller.command('gcode:load', name, gcode, { source: 'mcp', draftId })`; the UI receives the usual `gcode:load`.
5. Console: `[MSG:INFO: Kinetiq MCP: loaded "Claude – MDF drill grid" (1131 holes, about 3 h).]`
6. A loaded program is never replaced silently: `replace: true` does `gcode:unload` first (idle only).

`unload_job` → `gcode:unload` (idle only).

### Tier 3: motion, `KINETIQ_MCP = motion` and armed in the UI

Every tool here first checks the common rules (§4.4), then its own:

| Tool | Does | Its own checks |
|---|---|---|
| `home({ axes? })` | `$H` (or `$HX`, `$HY`) | Idle or Alarm; workflow idle. Z is never homed (no switch) |
| `unlock` | `$X` | Alarm only; workflow idle. Reports the alarm code and what caused it first |
| `reset` | soft reset (0x18) | always allowed; it stops motion |
| `jog({ x?, y?, z?, mode, feed })` | one `$J=` line via the Feeder | `mode`: `relative` \| `work` \| `machine`. X/Y rules §3.4, Z rules §3.3. `TravelGuard` shortens or refuses; the tool reports what was actually sent. Waits for the move to finish (Idle) or times out and cancels (`jogCancel`) |
| `jog_cancel` | 0x85 | always allowed |
| `set_work_zero({ axes })` | `G10 L20 P<wcs> <axis>0` at the current position (same line as the Position widget) | Idle; Z only via `probe_z` or at the person's request |
| `probe_z({ plate_thickness, max_travel?, ... })` | continuity check, then the Z probe sequence on the server (§2.5); sets work Z0 on the stock top | Z top set; `max_travel` capped at the coarse floor; the person places the plate and clip and touches the plate to the bit within 60 s (continuity check, §3.3) |
| `set_stock({ thickness, spoilboard_allowance, tool_stickout })` | sets the job floor (§3.2) | after `probe_z` (work Z known); `tool_stickout` comes from the person (measured from the nut to the tip) |
| `spindle({ rpm } \| { off: true })` | `M3 S…` / `M5` | Z at or above safe height for `M3`; `rpm ≤ $30` |
| `start_job` | `gcode:start` | **The same gate as the UI's Start, on the server**: `jobView().start` conditions + `fit.ts` (X/Y/Z envelope) + job floor + lint + homed X/Y + Z top set. Replies with what will happen ("1131 holes, about 3 h, work zero at …") |
| `pause_job` | `gcode:pause` (feed hold) | always allowed while running |
| `resume_job` | `gcode:resume` | the UI's Resume rules (not decelerating, door closed, no alarm) |
| `stop_job` | server-side stop sequence (§2.5) | always allowed while a job runs |
| `measure_travel({ axis })`, `apply_travel`, `dismiss_travel`, `backoff_travel` | the existing `travel:*` commands | the existing rules in `TravelGuard`; the reply explains the recovery steps (Reset, Unlock, Back off, Home) and Claude may run them |

Not offered: raw G-code / MDI (`gcode` command), `macro:run`, settings editing. `G0`/`G1` typed in the console are not covered by `TravelGuard` (`TRAVEL_LIMITS.md`), so Claude moves only by jogs and by validated programs.

### 4.4 Common rules for motion: the arm switch

- **Arm switch in the UI.** The top bar gets a "Claude can move the machine" switch (icon + label, §9 rules, no animation). Off at every Kinetiq start, when the port closes, and on any alarm. While it is on, the top bar shows a steady "Claude control" status. Turning it off refuses every motion tool immediately; it does not stop a move already sent (Hold, Stop and the e-stop do that).
- **A person is watching.** Motion tools are refused unless at least one browser UI is attached to the port. Claude never moves the machine unattended.
- **One mover at a time.** Motion tools are refused while a UI-started sequence (probe, height map, travel measurement, job) is running, and vice versa the UI's motion controls show "Claude is moving the machine" while an MCP sequence runs (a new `mcp:activity` server event; `src/server/protocol.ts` and `src/lib/cnc/protocol.ts` updated together).
- **Everything visible.** Every motion call writes its console line before the first byte goes to the port.

---

## 5. Worked example: "30 × 40 cm MDF, 5 mm holes 10 mm apart"

### 5.1 What Claude must ask first

| Open point | Why it matters | Suggested default |
|---|---|---|
| Which side is 30 cm? | Bottom-right → top-left: X runs left, Y toward the back. | X = 300, Y = 400; Claude confirms |
| "10 mm apart": centre to centre, or gap between holes? | With a 10 mm gap the pitch is 15 mm | centre to centre |
| Edge margin | Holes closer than ~5 mm to an MDF edge blow out | 10 mm |
| MDF thickness, through holes? | Depth and job floor; is there a spoilboard? | ask (e.g. 18 mm, +0.5 mm into the spoilboard) |
| Bit: a 5 mm drill, or a smaller end mill? | Equal → peck; smaller → helical | ask |
| Where are the clamps? | Holes and travel must avoid them → `keepout` | ask |
| Spindle speed | `M3 S…` | from the bit (e.g. 12000 rpm) |

### 5.2 Flow

1. **`get_machine_geometry`, `get_machine_status`**: orientation, homed axes, measured travel, Z top, WCO.
2. **Does the stock fit?** With the placeholder travel (allowed X −198…0, Y 0…198) a 300 × 400 mm sheet **does not fit**. If travel is not measured, Claude offers to measure it: `home`, then `measure_travel x` and `y` (the slow jog to the far switch, then Reset, Unlock, Back off, Home), then `apply_travel`. If the measured area is still smaller, Claude offers to limit the pattern to what is reachable, or to drill in tiles (the same pattern in several jobs, moving the sheet between them).
3. **Claude asks the questions in §5.1** in one message, with the defaults filled in.
4. **Zero and Z**:
   - Z top not set → Claude asks the person to jog Z up and press **Set Z top** (Claude cannot set it).
   - X/Y zero: Claude cannot see the corner. It asks the person to jog the bit over the sheet's bottom-right corner (or guides it: "move 5 mm left" → `jog`), then `set_work_zero x y`.
   - Z zero: Claude asks the person to place the touch plate and attach the clip, then runs `probe_z` (the person touches the plate to the bit for the continuity check), then `set_stock { thickness: 18, spoilboard_allowance: 1, tool_stickout: 25 }` → the tip may go down to Z −19.
5. **`generate_drill_grid`**:
   ```json
   { "stock": { "width": 300, "height": 400, "thickness": 18 },
     "origin_corner": "bottom-right", "margin": 10, "pitch": 10,
     "hole_diameter": 5, "tool_diameter": 5, "through": true, "breakthrough": 0.5,
     "peck_depth": 3, "safe_z": 5, "retract_z": 1,
     "plunge_feed": 200, "feed": 1000, "spindle_rpm": 12000, "order": "serpentine" }
   ```
   Work zero is at the bottom-right, so hole centres are X = −10, −20, …, −290 (29 columns) and Y = 10, 20, …, 390 (39 rows): **1131 holes**. `estimate.ts` gives the time; with pecks it is in the range of hours, and Claude says so and offers a larger pitch.

   Start of the program:
   ```gcode
   ; Kinetiq MCP drill grid: 300x400x18 MDF, origin bottom-right
   ; 29 x 39 = 1131 holes, D5, pitch 10 c-c, margin 10, through +0.5
   G21 G90 G17 G94 G54
   G0 Z5
   M3 S12000
   G0 X-10 Y10
   G0 Z1
   G1 Z-3 F200
   G0 Z1
   G0 Z-2.5
   G1 Z-6 F200
   G0 Z1
   ...
   G1 Z-18.5 F200
   G0 Z5
   G0 X-20 Y10
   ...
   G0 Z5
   M5
   ```
6. **`validate_gcode`**: fit (X/Y/Z envelope, converted to machine coordinates with the WCO), job floor (−18.5 ≥ −19), lint, time. If it does not fit: `Does not fit in the travel limits: X− by 102.0 mm, Y+ by 202.0 mm`. Also Z: `safe_z` 5 mm above the stock must be below Z top.
7. **`stage_job`**: the program appears in the UI and the 3D view draws the holes. Claude gives a short checklist: zero at the corner, Z0 on the surface, spoilboard under the sheet, clamps outside the pattern, dust extraction on.
8. **`start_job`** (Claude Code asks for permission): server-side gate, then `gcode:start`. Claude reports progress with `get_job` when asked, explains `error:` / `ALARM:` lines from `get_console`, and uses `pause_job` / `stop_job` if something looks wrong or the person asks.

---

## 6. Steering Claude

- **MCP prompt `cnc-job-planning`** (the same text in the description of `get_machine_geometry`): "Always read geometry and status first. Translate the orientation into words (home bottom-right, X−, Y+). Ask about every ambiguous dimension. Compare the stock with the travel before generating anything. Move only with `jog` and validated programs. Never move X/Y with Z below the safe height. Ask the person to set Z top, to position X/Y zero over the corner and to place the probe plate. Say what you are about to do before each motion call."
- Tool descriptions are short, exact and always state units (mm, mm/min, rpm).
- Coordinates are computed by code, not by the model: Claude turns intent into parameters (`origin_corner`, `pitch`), and `drillGrid.ts` and `fit.ts` compute the numbers and the limits. A sign mix-up on X (negative to the left) is the most likely model error and this removes it.
- Later generators follow the same pattern (pure function in `src/lib/cam/` → validate → stage): `generate_facing`, `generate_pocket_rect`, `generate_profile_rect`.

---

## 7. Phases

Each phase is its own PR, uses Conventional Commits (`feat(mcp): …`, `feat(limits): …`) and updates the relevant docs in the same PR.

### Phase 1: skeleton and read (tiers 0–1 without CAM)
- [ ] Add `@modelcontextprotocol/sdk` and `zod` (exact pins); check `tsconfig.server.json` coverage.
- [ ] `src/server/mcp/{index,auth,observer,machine}.ts`; `/api/kinetiq/mcp` route in `server.ts`; `KINETIQ_MCP`.
- [ ] `scripts/mcp-token.mjs` + `npm run mcp:token`.
- [ ] Tools `get_machine_status`, `get_machine_geometry`, `get_job`, `get_console`, `list_jobs`, `list_macros`; resources.
- [ ] Docs: new `docs/MCP.md` (setup, `claude mcp add`, safety model, e-stop note), a new section in `API_REFERENCE.md`, `ARCHITECTURE.md` §4/§5, `SECURITY.md` (new attack surface), `CLAUDE.md` (new directory and env variable), README.

### Phase 2: Z guard (helps the UI too)
- [ ] `src/lib/machine/zguard.ts`; Z top / Z travel in `TravelGuard` (`homed.z`, `envelope.z`), rc `kinetiq.travel.z`.
- [ ] UI: **Set Z top** and Z travel entry in the Work area box; 3D view draws the Z limits.
- [ ] `src/lib/machine/fit.ts` (pure core of `programFitView`), Z included; UI behaviour for X/Y unchanged.
- [ ] Job floor (`set_stock` values, also editable in the Probe Z widget); probe `maxTravel` capped at the coarse floor; continuity check in the UI's Probe Z too.
- [ ] `TRAVEL_LIMITS.md` Z section; `10-travel-limits` Z case, baseline re-recorded.

### Phase 3: CAM, validation, staging (tiers 1–2)
- [ ] `src/lib/cam/drillGrid.ts`, `src/lib/cam/lint.ts`, draft store (memory, 30 min TTL).
- [ ] `generate_drill_grid`, `validate_gcode`, `stage_job`, `unload_job`; console audit lines.
- [ ] UI: a "Loaded by Claude" tag on the Job widget when `context.source === 'mcp'` (icon + label).

### Phase 4: motion (tier 3)
- [ ] Arm switch, "a person is watching" and "one mover" rules (`arm.ts`), `mcp:activity` event (both protocol files).
- [ ] `sequencer.ts`; `probeSteps.ts` extracted (and mirrored in `record.mts`); server-side stop sequence.
- [ ] `home`, `unlock`, `reset`, `jog`, `jog_cancel`, `set_work_zero`, `probe_z`, `set_stock`, `spindle`, `start_job`, `pause_job`, `resume_job`, `stop_job`, `measure_travel` and friends.
- [ ] Hardware session on the real machine, logged in `docs/hardware/`.

---

## 8. Verification (no test suite, by project policy)

- **End to end on the fake controller:** `npm run fake-controller` + `npm run dev:fake` with `KINETIQ_MCP=motion`, Claude Code connected with `claude mcp add`, the worked example played through, including the "does not fit" path and a travel measurement.
- **Protocol scenarios** (new, recorded through MCP over HTTP by `record.mts`):
  - `11-mcp-stage`: generate + stage writes **nothing** to the port (polls only); then the driver starts the job like the UI and the program goes out line by line unchanged.
  - `12-mcp-motion`: arm, `home`, jogs (one shortened by X/Y limits, one refused because Z is below the safe height, one shortened by the Z envelope), `set_work_zero`, `probe_z`, `start_job`, `pause_job`, `stop_job`. The trace pins the exact bytes.
  - Existing baselines must not change while `KINETIQ_MCP=off` (default), except `10-travel-limits` after the Z guard (intended, re-recorded in phase 2).
- **Fit refactor** (phase 2): the same fixture programs give the same Job widget messages before and after.
- `npm run typecheck` (both tsconfigs).
- **Security by hand:** missing or wrong token → 401; non-loopback Host → 403; request with `Origin` → 403; `KINETIQ_MCP=stage` and `jog` → refused; motion with the arm switch off or no UI attached → refused; `stage_job` while a job runs → refused; G-code with `%`, `$`, `[`, `G28` → `blocks`.
- **First hardware session:** no bit in the collet, spindle unplugged or `S0`, Z well below Z top, a 3 × 3 pattern in the air above the table, hand on the e-stop. Then a real 3 × 3 test in scrap MDF.

---

## 9. Risks and open points

1. **Z top is set by a person.** Set too low, it only makes the ceiling stricter. It must never be used to work out the floor; that is why the floor comes from probing the stock (§3.2) and Z travel only caps the probe's search. A Z top switch (§3.5) removes the human step.
2. **Tool stick-out is typed in by the person.** A wrong value moves the nut-vs-stock limit. The thickness term still keeps the tip out of the table, and the 3 mm margin covers small errors. After a tool change `probe_z` and `set_stock` must run again: `start_job` refuses if work Z changed since `set_stock`, and generated programs contain no `M6`/`T`.
3. **X/Y switch hits.** Not a crash, but an alarm and lost position. `TravelGuard` keeps jogs 2 mm inside; program fit is checked before start.
4. **`M30` and `%wait`:** interaction checked during implementation.
5. **Observer side effects** on the controller's socket count (§2.4).
6. **Model mistakes.** Coordinates and limits are computed by code (§6), every motion call is visible in the console and in the Claude Code permission prompt, the arm switch can be turned off at any time, and the hardware e-stop stays the last layer.
