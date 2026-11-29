// One matrix cell: topology x event x action on a fresh world, on the fake clock.
//   boot (pop-out open unless the action's `boot` says otherwise) -> action setup -> 3 s
//   -> event.start -> 1 s -> action -> button timeout (the action is classified HERE, exactly
//   16 000 ms after the click, inclusive: feedback at +16 001 ms is late) -> helper-reap allowance
//   -> event.end -> 30 s settle -> invariants. The reap allowance only lets broker/helper
//   bookkeeping settle before the scenario continues; it never extends an action's deadline.
import { createWorld } from './world.mjs'
import { TOPOLOGIES } from './topologies.mjs'
import { EVENTS } from './events.mjs'
import { ACTIONS } from './actions.mjs'
import { GRACE } from './invariants.mjs'

export const TIMING = { steady: 3000, lead: 1000, window: GRACE.button, reap: GRACE.reap, settle: 30000 }

// N/A cells, each with a one-line reason. Topology x event first, then action-specific rules.
// These cells never run (nothing to simulate).
export function notApplicable(topology, event, action) {
  const e = EVENTS[event], a = ACTIONS[action]
  if (e.na?.[topology]) return e.na[topology]
  if (a.na?.[topology]) return a.na[topology]
  return null
}
// N/A because there is no pop-out window to click after this event (actions.mjs NO_WINDOW).
// These cells DO run: the harness checks the window really is absent before reporting the N/A.
export function noWindow(topology, event, action) {
  return ACTIONS[action].noWindow?.[event] || null
}

export function cells() {
  const list = []
  for (const topology of Object.keys(TOPOLOGIES)) for (const event of Object.keys(EVENTS)) for (const action of Object.keys(ACTIONS)) {
    const na = notApplicable(topology, event, action)
    list.push({ topology, event, action, name: `${topology}/${event}/${action}`, na, noWindow: na ? null : noWindow(topology, event, action) })
  }
  return list
}

// `beforeAction(world)` runs just before the click; only the harness's own controls use it.
export async function runCell({ topology, event, action }, { beforeAction } = {}) {
  const e = EVENTS[event], a = ACTIONS[action]
  const w = createWorld(topology)
  await w.boot({ settle: 500, ...a.boot })
  await a.setup?.(w)
  await w.advance(TIMING.steady)
  const since = w.clock.now()
  await e.start(w)
  await w.advance(TIMING.lead)
  beforeAction?.(w)
  const pending = a.run(w)
  await w.advance(TIMING.window)   // the button deadline, inclusive: timers due at +16 000 ms have run
  const result = pending.done()    // classified at the deadline: later feedback cannot count
  await w.advance(TIMING.reap)
  let until = null
  if (e.end) { until = w.clock.now(); await e.end(w) }
  await w.advance(TIMING.settle)
  const violations = w.monitors.settle({ event: e, since, until })
  return { world: w, outcome: result.outcome, detail: result.detail, violations: [...violations] }
}

// The verdict for a cell: invariant 1 (outcome) plus every recorded violation.
// `window` (no pop-out to click) fails a cell unless it is declared in NO_WINDOW. For a NO_WINDOW
// cell the click is N/A, but the scenario's invariants still gate (a lost pop-out still counts);
// the harness reports it as N/A only when the window is verified absent and no invariant failed.
export function verdict(cell, { noWindow = false } = {}) {
  const problems = cell.violations.map(v => `inv${v.id} @${v.t - 1_000_000}ms: ${v.message}`)
  if (cell.outcome === 'none') problems.unshift('inv1: action outcome none — ' + cell.detail)
  if (cell.outcome === 'window' && !noWindow) problems.unshift('inv1: no pop-out window to click and the cell is not declared N/A (actions.mjs NO_WINDOW) — ' + cell.detail)
  return problems
}

// A NO_WINDOW cell: the window must really be absent (else the N/A entry is stale).
export function verifyNoWindow(cell) {
  return cell.outcome === 'window' ? [] : [`declared N/A in NO_WINDOW but the outcome was ${cell.outcome} (${cell.detail}): remove the entry so the cell gates again`]
}
