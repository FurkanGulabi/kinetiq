# Kinetiq MCP: connecting Claude to the machine

Kinetiq can serve an [MCP](https://modelcontextprotocol.io) endpoint, so Claude Code (or another MCP client) can read the machine state, turn a plain-language request into a program, check it against the machine's real limits, load it and, if you allow it, move the machine.

> **Kinetiq's Hold and Reset, and everything Claude does through MCP, are software. They do not replace a hard-wired emergency stop.** Stay at the machine while Claude moves it, with a hand near the e-stop.

The design and its reasons are in [MCP_INTEGRATION_PLAN.md](MCP_INTEGRATION_PLAN.md). This page is how to use it.

## Setup

1. **Create the token** (once; run again to rotate it):
   ```bash
   npm run mcp:token
   ```
   It stores only the token's sha256 in the rc file (`kinetiq.mcp.tokenHash` in `~/.kinetiqrc`, or `KINETIQ_RC`) and prints the command for step 2 with the token in it. A running Kinetiq picks the new hash up within a few seconds (the rc file is watched).
2. **Add Kinetiq to Claude Code**, on the computer Kinetiq runs on:
   ```bash
   claude mcp add --transport http kinetiq http://127.0.0.1:8000/api/kinetiq/mcp \
     --header "Authorization: Bearer <token>"
   ```
3. **Start Kinetiq with an MCP level** (the endpoint is off by default):
   ```bash
   KINETIQ_MCP=motion npm run dev      # or: npm run build && KINETIQ_MCP=motion npm start
   ```

| `KINETIQ_MCP` | Claude can |
|---|---|
| `off` (default) | nothing: the endpoint answers 404 |
| `read` | read the machine state, generate and check programs (tiers 0–1). Nothing reaches the machine. |
| `stage` | also save programs to the job library and load them on the controller (tier 2), and pause or stop a job |
| `motion` | also move the machine (tier 3), but only while the **arm switch** in the UI is on |

Claude Code must run on the same computer as Kinetiq: the endpoint accepts loopback requests only, so a cloud session cannot reach it. Do not tunnel it.

**Claude Code permissions (recommended):** allow the read tools, keep everything that writes or moves on "ask", so you see each call and its arguments before it runs. For example in `.claude/settings.json`:

```json
{
  "permissions": {
    "allow": [
      "mcp__kinetiq__get_machine_status", "mcp__kinetiq__get_machine_geometry", "mcp__kinetiq__get_job",
      "mcp__kinetiq__get_console", "mcp__kinetiq__list_jobs", "mcp__kinetiq__list_macros",
      "mcp__kinetiq__generate_drill_grid", "mcp__kinetiq__validate_gcode"
    ]
  }
}
```

## The arm switch

At `KINETIQ_MCP=motion` the top bar shows **Claude cannot move** next to the machine controls. Click it to let Claude move the machine (it then reads **Claude can move**, in the warning colour); click again to take that away. While a Claude motion tool runs, it shows what Claude is doing (e.g. "Claude: jogging Z") and the UI's own line sequences (probe, height map, settings) wait.

The switch turns **off by itself**:
- every time Kinetiq starts,
- when the port closes,
- when the machine goes into **Alarm** (an alarm that is already there when you turn it on does not count, so Claude can home after a restart; the alarm that `measure_travel` trips on purpose does not count either),
- when no Kinetiq UI is open: Claude never moves the machine with nobody watching.

Stopping never needs the switch: `pause_job`, `stop_job`, `jog_cancel`, `feed_hold` and `reset` work from `KINETIQ_MCP=stage` with the switch off.

## The Z guard

Z has no limit switch at either end. Too high, the spindle mount hits the Z motor; too low, the ER11 collet nut hits the table or the stock. Before Claude may move Z you set the **Z guard** in the Work area box of the Position widget ([TRAVEL_LIMITS.md](TRAVEL_LIMITS.md), "Z guard"):

1. **Set Z top**: jog Z up to a safe high point and confirm. Claude cannot do this. It is lost when the controller restarts or raises an alarm, like the homed state.
2. **Job floor**: after work Z0 is probed on the stock top (`probe_z`, or the Probe Z widget), give the stock thickness, how far the bit may go into the spoilboard, and the tool stick-out (collet nut face to tip). The bit may then go below work Z0 by min(thickness + spoilboard allowance, stick-out − 3 mm). Re-zeroing Z clears it.
3. **Z travel** (once, optional): top stop to the collet nut on the table. It only caps how far `probe_z` searches.

Claude's rules on top of the guard:
- no Z move at all without Z top; no downward Z jog without the job floor, and never below it;
- X/Y jogs only with Z at least 5 mm above the stock top, or, before the job floor exists, after you confirmed the bit is clear (`confirm_z_clear`);
- Z jogs ending near the stock run at most 300 mm/min;
- `probe_z` moves only after you **tap the plate against the bit once** (Kinetiq must see the probe input switch on and off), so a loose clip cannot drive the bit into the table.

## Tools

All lengths are millimetres, feeds mm/min, speeds rpm. Every call is logged; every call that writes to the controller prints a `[MSG:… Kinetiq MCP: …]` line in the console first.

**Tier 0, read** (`read`)

| Tool | Returns |
|---|---|
| `get_machine_status` | connection, state, alarm, machine/work position, work offset, WCS, spindle, feed, overrides, homed axes, Z guard, loaded program, open UIs |
| `get_machine_geometry` | the machine in words and numbers: home corner, axis directions, work area (measured or placeholder), Z guard, max rates, spindle range |
| `get_job` | loaded program, progress, hold reason, times |
| `get_console` | last console lines (filter: errors, messages) |
| `list_jobs`, `list_macros` | job library, saved macros (macros cannot be run by Claude) |

Resources: `kinetiq://machine/status`, `kinetiq://machine/geometry`, `kinetiq://job/current`.

**Tier 1, generate and check** (`read`)

| Tool | Does |
|---|---|
| `generate_drill_grid` | a rectangular hole pattern in a rectangular stock (`src/lib/cam/drillGrid.ts`). You name the corner where work X0 Y0 is; Kinetiq does the coordinate maths. Peck drilling with plain G0/G1, or a helix when the hole is wider than the bit; optional keep-out areas for clamps. Returns a `draft_id` (kept 30 minutes on the server), a summary, a check and a preview. |
| `validate_gcode` | checks a draft or G-code text: fit in the travel limits with the current work zero (X/Y and Z), the Z guard, the MCP content rules below, and a time estimate |

**Tier 2, load** (`stage`)

| Tool | Does |
|---|---|
| `stage_job` | saves the program in the job library as `Claude - <name>.nc` and loads it on the controller. The Job widget marks it "Loaded by Claude". Never starts it; refused while a job runs; never replaces a loaded program without `replace: true`. |
| `unload_job` | unloads the program (idle only) |
| `pause_job`, `stop_job`, `jog_cancel`, `feed_hold`, `reset` | stop motion (no arm switch needed). `stop_job` is the UI's Stop sequence: hold, wait for Hold:0, stop, soft reset. |

**Tier 3, motion** (`motion`, arm switch on, a UI open, travel limits on)

| Tool | Does |
|---|---|
| `home` | `$H` (or `$HX` / `$HY`). Raises Z to the ceiling first when Z top is set; otherwise needs `confirm_z_clear` |
| `unlock` | `$X`, in Alarm only |
| `jog` | one `$J=` jog (relative, work or machine coordinates), X/Y or Z per call, waits until it ends; rules above |
| `set_work_zero` | `G10 L20 P<n> X0 …` here; Z only with `confirm_bit_on_surface` |
| `probe_z` | continuity tap, then the Probe Z line list (`src/lib/cnc/probeSteps.ts`, the same lines as the widget) |
| `set_stock` | sets the job floor |
| `spindle` | `M3 S…` (job floor set, bit ≥ 1 mm above the stock) or `M5` (refused while another Claude tool runs or lines are queued: use `feed_hold` / `reset` to stop at once) |
| `start_job` | starts the loaded program after the same gate as the UI's Start plus the fit check, the Z guard and the content rules; needs `checklist_confirmed_by_user: true` |
| `resume_job` | resumes a paused job (the UI's Resume rules) |
| `measure_travel`, `apply_travel`, `dismiss_travel`, `backoff_travel` | the existing travel measurement ([TRAVEL_LIMITS.md](TRAVEL_LIMITS.md)) |

Not offered: raw G-code or console lines, running macros, the settings editor.

### What an MCP program may contain

`validate_gcode`, `stage_job` and `start_job` apply `src/lib/cam/lint.ts`:

- millimetres only: `G21` before the first move; `G20` is refused;
- motion and modal words only: `G0–G4`, `G17–G19`, `G21`, `G40`, `G49`, `G54–G59`, `G80`, `G90/G91`, `G91.1`, `G94`; `M2–M5`, `M7–M9`, `M30`;
- refused: `$` lines, `%` lines and `[expr]` (the backend would evaluate them), `G28/G30/G53/G92/G10`, probing (`G38.x`), `M0/M1/M6` and `T`;
- feeds within `$110`–`$112`, spindle speed within `$30`, and no cutting below Z0 before `M3`.

A program uploaded by you that breaks one of these (for example a CAM file with `M6`) can still be started from the UI; Claude just cannot start it.

## Example

> "There is a 30 × 40 cm sheet of MDF on the table, from the bottom-right corner to the top-left. Drill 5 mm holes in it, evenly spaced 10 mm apart."

A good session looks like this:

1. Claude reads `get_machine_geometry` and `get_machine_status`: home is the bottom-right corner, X runs negative to the left, Y positive toward the back; the travel is measured (or the 200 × 200 mm placeholder, which it says it will not trust); Z top and the job floor are not set.
2. If the travel is not measured, Claude offers `measure_travel` for X and Y. If the sheet does not fit the measured work area, it says so and offers a smaller pattern or drilling in parts.
3. It asks what it cannot know: is 10 mm centre to centre or the gap between holes, the edge margin, the sheet thickness, through holes (spoilboard under it?), the bit (a 5 mm drill, or a smaller end mill for helical holes), the spindle speed, where the clamps are.
4. It asks you to raise the bit and turn the arm switch on, then homes. It asks you to set Z top, guides the bit over the sheet's bottom-right corner with `jog`, `set_work_zero x y`, asks you to place the touch plate and tap it, runs `probe_z`, asks for the tool stick-out and runs `set_stock`.
5. `generate_drill_grid` with `origin_corner: "bottom-right"`, `margin: 10`, `pitch: 10`, `hole_diameter: 5`, `tool_diameter: 5`, `through: true`: 29 × 39 = 1131 holes at work X −10 … −290, Y 10 … 390, and the time estimate. If it does not fit, the check says by how much (`X− by 102 mm`).
6. `stage_job`: the holes appear in the 3D view. Claude goes through the checklist with you (zero, Z0, spoilboard, clamps, bit, dust extraction) and starts only after your explicit go (`start_job`). It answers progress questions with `get_job`, explains `error:` / `ALARM:` lines from `get_console`, and pauses or stops when asked.

## Security

The endpoint is a new way to move the machine, so it is locked down more than the UI:

- **off by default**; each level adds tools only;
- **loopback `Host` only** (DNS-rebinding defence) and **no `Origin` header** (every browser request carries one; MCP clients do not), so a web page cannot call it;
- **bearer token**: only its sha256 is stored; `npm run mcp:token` rotates it;
- **request size** ≤ 2 MB, programs ≤ 200 000 lines, patterns ≤ 5 000 holes;
- **motion** needs the arm switch (set only from the UI), an open UI, and travel limits.

Keep the token like a password: anyone holding it, on this computer, can do what the level allows. See also [SECURITY.md](../SECURITY.md).

## Implementation

- `src/server/mcp/`: `index.ts` (endpoint, stateless Streamable HTTP, JSON responses), `auth.ts`, `config.ts`, `observer.ts` (attaches to the open controller like a browser socket; state and console buffer), `machine.ts` (read facade, refusal rules), `arm.ts` (arm switch, busy flag, `mcp:state`), `sequencer.ts` (one line at a time, the backend twin of `lib/cnc/lineSequence.ts`), `validate.ts` (fit + lint + Z guard + estimate, drafts), `tools/`.
- Shared pure code: `src/lib/machine/fit.ts` (the fit rule of the Job widget and MCP), `src/lib/machine/travel.ts` (Z guard), `src/lib/cam/` (generator, lint), `src/lib/cnc/probeSteps.ts`.
- Protocol additions: server event `mcp:state`; commands `mcp:arm`, `z:setTop`, `z:clearTop`, `z:setTravel`, `z:setStock`, `z:clearStock` ([API_REFERENCE.md](API_REFERENCE.md) §12).

## Verification

There are no automated tests (project policy). The checks are:

- **Protocol scenario `12-mcp`** (`npm run protocol:record -- --out /tmp/p 12-mcp`): drives the tools over HTTP with the fake controller and pins the serial traffic. Refused calls and staging write nothing to the port.
- **By hand with the fake controller:** `npm run fake-controller`, then `KINETIQ_MCP=motion KINETIQ_TRAVEL_LIMITS=on npm run dev:fake`, connect Claude Code, play the example through. Type `$FAKE/TAP` in the console to answer the probe tap. The fake has no limit switches, so `measure_travel` cannot finish on it.
- **First hardware session:** no bit in the collet, Z high, a 3 × 3 pattern above the table, hand on the e-stop. Then a 3 × 3 test in scrap MDF. Log it in `docs/hardware/`.

## Not covered

- The Probe Z widget's own probe (`G38.2`) is not capped by the Z guard; its max travel applies.
- `G0`/`G1` typed in the console are not limited (only `$J=` jogs are); Claude cannot type console lines.
- One controller at a time (the first open port), as the settings editor.
- Between two steps of a UI probe sequence the machine is briefly Idle with an empty Feeder; a Claude motion call landing in that gap is not refused. Do not run UI sequences while Claude is working.
