# Topology stress harness

Every topology bug gets a harness case **before** its fix. The harness has two legs:

* **node leg** (`tools/topology-harness.mjs`): drives the real renderer code
  (`installCompanionTransport`, `installHostedBots` and `companion/view.js`, cut out of the source
  by marker and run in `vm`) against fakes on one fake clock: no GTK, no network, no real backend,
  no real timers.
* **pytest leg** (`tests/test_topology_*.py`): the real `dashboard/companion_broker.py` behind the
  real `make_router` (FastAPI `TestClient`), with an injected clock and a fake helper child (fake
  `Popen`; it only talks to the broker's real helper channel on 127.0.0.1). It cross-checks the fake
  broker's `STATUS` table against the real broker (the contract check), runs the broker-side rows,
  and runs cross-process cases where the real hosted pump (`tools/topology/owner-process.mjs`, its
  own node process, real timers) talks HTTP to the real router on 127.0.0.1.

```sh
bash tools/topology-harness.sh                 # both legs; exits non-zero on any failure or passing todo/xfail
node --test tools/topology-harness.mjs         # the renderer leg only (plain node --test output)
TOPOLOGY_LEGS=pytest bash tools/topology-harness.sh            # one leg ('node' or 'pytest')
TOPOLOGY_PYTEST='python -m pytest' bash tools/topology-harness.sh   # pytest leg without uvx (needs fastapi, httpx, pytest)
UVX=/path/to/uvx bash tools/topology-harness.sh                # uvx not on PATH
TOPOLOGY_ONLY='^hosted-here/' bash tools/topology-harness.sh   # filter node-leg test names (regex)
TALK_TEST_PLUGIN=/path/to/plugin.js TALK_TEST_VIEW=/path/to/view.js bash tools/topology-harness.sh   # another copy
TOPOLOGY_SUMMARY=/tmp/a.txt bash tools/topology-harness.sh     # also write every test's status (diff runs)
```

One summary line per leg:

```
topology harness: cells pass P, N/A N, todo T; cases pass C, todo D; failed F; tests X
topology broker leg (pytest): pass P, N/A S, xfail X; failed F; tests Y
```

The node leg takes a few seconds; the pytest leg under a minute (the cross-process cases use real
timers; the broker's injected clock skips the 8 s lease waits). Output is identical run to run.

## Layout

| file | what |
| --- | --- |
| `slices.mjs` | the source slices and their markers (one table, `MARKERS`); a missing marker fails with its name |
| `fakes.mjs` | fake clock/timers, storage that survives a reload, gateway, broker, helper child; **`STATUS`**: every broker status + message |
| `world.mjs` | one simulated topology: machines, backends, helpers (real view.js), the renderer (real plugin code), the fake live controller and bot tracker |
| `topologies.mjs`, `events.mjs`, `actions.mjs`, `invariants.mjs` | the matrix axes as data |
| `run.mjs` | one matrix cell: timeline and verdict |
| `known.mjs` | known-open bugs the matrix exposes (strict todo cells) |
| `cases/*.mjs` | one file per named regression or finding |
| `../topology-harness.mjs` | the `node --test` entry: matrix + cases |
| `owner-process.mjs` | the real hosted pump as its own node process (real timers, HTTP to `$BROKER_URL`), started by the cross-process cases |
| `../topology-harness.sh` | the single entry point: node leg, then pytest leg |
| `../../tests/test_topology_broker.py` | pytest leg: the contract check (`STATUS` vs the real broker) and the broker-side rows |
| `../../tests/test_topology_crossprocess.py` | pytest leg: dead owner, renderer reload, stale tunnel, across processes |

`CASE_TOPOLOGIES` in `topologies.mjs` holds topologies that only named cases use (no matrix
cells), e.g. `same-install`: a "remote" SSH connection that loops back to this machine
(`cases/bot-relay-same-install.mjs`).

## The model

* **Gateway**: a route `connectionId/profile` maps to a backend process `{machine, profile}`. All
  backends on one machine share one plugin install, whose file lock admits one helper. Connections
  are `local`, `http` (a drop rejects with ECONNREFUSED) or `ssh` (a drop or a stale tunnel hangs
  until the request's `timeoutMs`; the default when none is given is 30 s). `ctx.rest` follows the
  window's **active** route; the app bridge (`window.hermesDesktop.api`) always reaches this
  machine's `local/default`.
* **Broker** (`createBroker`) mirrors `dashboard/companion_broker.py`: claim/pulse/launch/release,
  `LEASE_SECONDS = 8` with lazy `expire()`, `watch()` every second while a helper runs, 15 s command
  timeout, 410 `Pop-out closed by the user` for the token whose window the user closed (helper
  `/closed` or exit code 3), `userClosed` on pulse and release, body limits (413), the install lock
  (409), the runtime check (503). Faults: `broker.fault(op, statusKey, times)` (`op` is a router
  path such as `pulse`, `*`, or `helper:/state`), `broker.hang(op)`, `broker.rotateGeneration()`,
  `broker.dropCapabilities`. A killed backend (`kill()`) answers nothing; its helper outlives it.
* **`STATUS`** in `fakes.mjs` is the contract table. `tests/test_topology_broker.py` reads it (from
  the source text; every row line must parse) and reproduces each row on the real broker, which must
  answer the same status and message (`missingRuntime` may add the runtime check's detail in
  parentheses). A disagreement fails loudly, naming both answers. Add a row for every new (status,
  message) the renderer can see, and a reproducer for it in `REPRODUCE` (a row without one fails
  `test_every_fake_row_is_checked`). The constants in `BROKER` are checked the same way.
* **Helper** (`createHelper`) mirrors `companion/native_helper.py`: polls `/command` then `/state`
  every 200 ms, feeds the real `view.js` (`petReceive`), says `Owner disconnected` on errors and
  gives up after 5 s without a good `/state`; the view's `close` message is `close_locally()`
  (`/closed`, exit 3). The DOM is the one from `tools/popout-close-test.mjs` (sliced, not forked).
* **Renderer**: the real slices plus fakes for what they call: `host.state` atoms, `host.notify`
  (toasts last `durationMs`, default 4 s), the live controller (typed actions recorded in
  `world.actions`, capabilities from the focused chat) and the bot tracker. A reload kills the old
  renderer without dispose (its timers and requests die) and installs a new one with the same storage.

## The matrix

Cells are `topology × event × action`, named `topology/event/action`.

* **Timeline** (`run.mjs`): boot with the pop-out open (unless the action's `boot` says otherwise)
  → the action's `setup` → 3 s → `event.start` → 1 s → action → 16 s button timeout (the outcome
  is classified here, inclusive: feedback at +16 000 ms counts, at +16 001 ms it is late) → reap
  allowance (broker/helper bookkeeping only; never part of an action's deadline) →
  `event.end` (return, reconnect) → 30 s settle → invariants. The X has the same 16 000 ms
  deadline (invariant 5 checks lateness before disappearance). Boundary controls in
  `cases/harness-controls.mjs` (`deadline: …`) guard both.
* **N/A** cells are listed by `events[*].na` / `actions[*].na` with a one-line reason and reported
  as skipped with that reason, never dropped.
* **No-window N/A** (`NO_WINDOW` in `actions.mjs`): after `lease-expiry` and `runtime-503` there is
  no pop-out window whose buttons (X, call, mute, chat, bots, reply) could be clicked. Those cells
  still run: the harness verifies the window really is absent (else the entry is stale and the cell
  fails), still gates on every invariant (a lost pop-out still fails, or is a `KNOWN` todo), and
  reports `N/A: <reason>` only when both hold. An outcome `window` in any other cell fails it.
* **Outcome** of the action (`actions.mjs`): `effect`, `reason` (a toast, a panel error, the
  pop-out's bubble, or a button shown disabled / not offered), `window` (see above) or `none`
  (invariant 1 fails). An `effect` must be attributable to the click, never read off a state that
  already held:
  * window buttons: the command reached the owner after the click (`world.actions`);
  * X: the pet shown before the click is gone;
  * pop-out: starts in a window that never popped the pet out; effect = the pet is shown after the
    click (a launch is reported, not required: with bot windows up the pet joins the running helper);
  * Restore pets: starts after the user closed the pop-out with the X; effect as for pop-out;
  * bot pets toggle: the tracker's setting changed, and the desktop bot windows match it.

  A `reason` must be attributable to the action too; a toast that merely is on screen (`Settings
  saved`, the profile-switch announcement, a failed pulse) never explains a click:
  * window buttons, reply and the X: the view's own reply written to the bubble after the click
    (`Action timed out` / `Action unavailable`), the window's offline text shown when it was
    clicked (`bubble.dataset.offline`: the view ignores clicks then), or a button shown disabled /
    not offered;
  * pop-out, Restore pets, bot toggle: run inside `w.as(cause, fn)` (an `AsyncLocalStorage`), so
    `host.notify` and panel errors raised in the action's promise chain carry `cause`;
    `w.reasonsFor(cause, t)` reads only those. Fake timer callbacks are not bound to a cause, so a
    pulse or retry loop never inherits one.

  Scenario-level reasons (`w.reasonsSince(t)`, used by invariants 1 and 4 and by cases) count
  notices raised and panel errors set at or after `t`, never one already on screen before `t`.
* **Negative controls** (`cases/harness-controls.mjs`): each action sabotaged into a no-op must read
  `none`, unsabotaged it must read `effect`; a silent click next to an unrelated toast (before or
  during the click window, or the switch announcement) reads `none`, while the view's own reply,
  the offline window and a failed launch's own notice read `reason`; a `window` outcome must fail an
  undeclared cell; the fake broker never re-issues a token or generation after a restart (old
  lease 401, new lease pulses). When you add an action, add its no-op control there.
* **Invariants** (`invariants.mjs`), continuous after every timer step and at settle:
  0. no script error (and no hosted `pulse-failed` with a JS error);
  1. no silent drop (and a pop-out the user did not close never ends without a reason);
  2. no orphaned helper (helper ⇒ live lease, with the broker's and helper's own reap grace; one per install);
  3. the in-app pet hides only after launch said `running:true`, and only while a window shows the pet;
  4. the lease is re-acquired when ownership returns, unless the user closed the pop-out (a pop-out
     opened while a `leavesRoute` event had the window on the away route belongs to that route: on
     return it may close, but only with a visible reason, invariant 1);
  5. the X closes within the button timeout and nothing relaunches it.

## The pytest leg

* **Contract check** (`test_contract_*`): see `STATUS` above; also every `/companion/*` path the
  owner slices call must exist on the real router.
* **Broker rows**, named after the invariants: lease expiry closes the helper exactly once (and a
  pulsed lease keeps it); exit 3 without a delivered `/closed` is userClosed on release before the
  reap and 410 after it (a crash stays 401); a backend restart answers the old token 401 and a fresh
  claim works; a stale generation is 409 on every owner route and never pulses, closes or relaunches;
  an oversized body is 413 on every POST route (the route list comes from the router itself) and on
  the helper channel; launch finds the compositor socket in `XDG_RUNTIME_DIR` without
  `WAYLAND_DISPLAY`, or answers 503 naming Wayland layer-shell; a missing runtime is 503 with the
  check's stderr line and launches once it is fixed; `running:true` only with a live, ready helper.
* **Cross-process cases**: the broker runs in the pytest process behind a loopback HTTP relay on a
  fixed 127.0.0.1 port (`Backend.down()` / `up()` drop and restore it on the same port: the stale
  tunnel); the owner is `owner-process.mjs` (`Owner.kill()` = SIGKILL: a dead owner, or the first
  half of a renderer reload). The broker clock is wall time plus a skew (`clock.advance(9)` = the
  lease has run out). Every fake helper start is checked for a second live helper (`duplicates`).

## Todo rules (strict)

* A known-open bug is a **todo**: `todo: '<card id or follow-up text>'` on a case's test, or a
  `KNOWN` entry for matrix cells. node --test reports a failing todo without failing the run. In the
  pytest leg it is `@pytest.mark.xfail(strict=True, reason='<card id or finding>')`.
* `topology-harness.sh` **fails when a todo passes** (a strict xfail that passes is a pytest
  failure, `[XPASS(strict)]`). When you fix a bug, its todos turn green and the run goes red until
  you remove the todo (case), the `KNOWN` cells or the xfail mark: the fix is now guarded.
* Features that do not exist yet are feature-detected (`actions[*].todo(world)`, e.g. Restore pets
  via `petCompanion.restore`, t_193de098); their cells activate by themselves when it lands.
* A wrongly green cell is worse than a red one: never weaken an invariant to make a cell pass;
  fix the model if it is wrong, otherwise list the cell as a todo with the finding.

## Adding a case

Every topology bug, in either leg, goes through the same three steps:

1. **Write the failing case first**, named after the card (`t_xxxxxxxx-…`), as a strict todo /
   xfail naming the fix card. Run `bash tools/topology-harness.sh`: it stays green, the case is
   counted under todo / xfail.
2. **Fix** the code on the fix card.
3. **The case goes green**, so the harness goes red (a passing todo / XPASS(strict)). Remove the
   `todo:` / `xfail` mark in the same commit as the fix; the case now guards it.

### Node leg (renderer side)

One file per named regression in `cases/`, named after its card (`t_xxxxxxxx-short-name.mjs`) or
`finding-<slug>.mjs`. It must fail on the code without the fix it guards, or be a todo.

```js
// t_xxxxxxxx: one line on the bug and the topology it lives in.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

export default {
  card: 't_xxxxxxxx',
  tests: [
    {
      name: 'what must hold, in the words of the bug report',
      todo: 't_yyyyyyyy: the fix card',        // only while the bug is open; remove it with the fix
      async run() {
        const w = await createWorld('local').boot()     // pop-out open, 3 s settled
        w.switchRoute({ connection: 'local', profile: 'remote-screen' })   // or a fault, a reboot ...
        await w.advance(10_000)                          // the fake clock; never real time
        w.helper()?.clickClose()                         // the real view.js X
        await w.advance(17_400)
        assert.equal(w.petShown(), false)
        assert.deepEqual(w.monitors.violations, [])     // the matrix invariants, continuous
      },
    },
  ],
}
```

Useful world handles: `w.ownerBroker()`, `w.gateway` (`connections[id].state = 'down'|'stale'|'up'`,
`reboot(machine)`, `boot(machine)`, `restartBackend`/`startBackend`, `calls`), `w.helper()`,
`w.petShown()`, `w.botWindows()`, `w.companion()` (the real `petCompanion`), `w.notices`,
`w.actions`, `w.claims`, `w.launches`, `w.renderer.trace()` (hosted trace), `w.reload()`,
`w.popOut()`, `w.focusChat()`, `w.clock.jump(ms)` (suspend).

To add an **event**, **action** or **topology**, add one entry to its axis file; every new cell
then runs against all invariants. Cells that fail on today's code go into `known.mjs` with a
finding text (and a focused `cases/finding-*.mjs`), not into a weaker invariant.

### Pytest leg (broker side and cross-process)

A broker-only bug goes into `tests/test_topology_broker.py` (or a new `tests/test_topology_<topic>.py`;
the harness runs every `tests/test_topology_*.py`); a bug that needs the real owner and the real
broker in separate processes goes into `tests/test_topology_crossprocess.py`.

```python
# t_xxxxxxxx: one line on the bug and the topology it lives in.
@linux
@pytest.mark.xfail(strict=True, reason='t_yyyyyyyy: the fix card')  # only while open; remove it with the fix
def test_t_xxxxxxxx_what_must_hold(world):
    w = world()                                   # real Broker + make_router, injected clock, fake helper
    lease, child = w.launched()                   # claimed, presentation pulsed, helper up and ready
    w.clock.advance(w.module.LEASE_SECONDS + 1)   # the injected clock; watch() still ticks for real
    assert w.post('/companion/pulse', {**lease, 'state': STATE}) == (401, 'Owner unavailable')
    assert w.wait(lambda: child.terminated == 1)
```

Cross-process: `b = topology.backend()` (real router on a loopback port), `o = topology.owner(b,
bots='alpha')` (the real hosted pump in node), then `launched(b, o)`, `o.kill()`, `b.down()` /
`b.up()`, `b.clock.advance(…)`, and assert on `b.alive()`, `b.duplicates`, `b.broker.state` and the
owner's snapshots (`o.last`: `claims`, `launches`, `open`, `wantPopOut`, `error`, `reasons`, `trace`).
Never wait on wall time for a lease: advance the broker clock.

## Modelling choices to know

* Stale generation is modelled as the broker re-issuing the generation under the same token
  (`rotateGeneration`), which is how a 409 `Stale owner generation` reaches the owner. The real
  broker only issues a generation together with a new token at claim, so there the owner meets 409
  only by sending a token with another lease's generation (the broker rows check that).
* The fake never answers `viewFailed`; on the real broker a helper that fails to start ends the
  lease too (`launch` runs `close()`), so the owner's next pulse is 401.
* Oversize (413) is a persistent pulse fault in the matrix; `cases/sheet-413.mjs` uses a real
  oversized sheet through the image size check.
* Requests resolve with zero latency unless a fault, a hang or a drop says otherwise.
* Lease tokens, generations and view tokens come from one counter per world (`clock.mint()`), so
  they are unique across every broker lifetime (restart, reboot) yet identical run to run; the
  real broker draws fresh `secrets.token_urlsafe` values per claim.
