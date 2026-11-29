// Matrix axis 4: the invariants. Continuous ones run after every fake-timer step (monitors);
// the rest run when an action's window closes and when the scenario has settled.
import { BROKER } from './fakes.mjs'

export const INVARIANTS = {
  0: 'no script error: no exception escapes plugin code and no hosted pulse fails with a JS error (ReferenceError/TypeError)',
  1: 'no silent drop: every action resolves to an effect or a visible reason within the button timeout; a pop-out the user did not close never vanishes without a reason',
  2: 'no orphaned helper: a running helper has a live owner lease on its broker; at most one helper per install',
  3: 'no pet hidden on intent: the in-app pet is hidden only after /companion/launch returned running:true, and only while a window shows the pet',
  4: 'the lease is re-acquired when ownership returns, unless the user closed the pop-out',
  5: 'close always works locally: the X stops the helper (or hides its pet) within the timeout, and nothing relaunches it afterwards',
}
// Real reap latencies the broker and helper allow by design.
export const GRACE = {
  reap: BROKER.WATCH_MS + 2 * BROKER.HELPER_POLL_MS,             // watch() notices an expired lease
  deadBackend: BROKER.HELPER_GIVE_UP_MS + 2 * BROKER.HELPER_POLL_MS, // helper gives up on a dead server
  button: 16000,                                                   // the view's command timeout
  // The local transport gives a lease up after 6 s without a successful pulse (abandon()); until
  // then it cannot know a helper on an unreachable broker is gone.
  ownerGiveUp: 6000 + 2 * BROKER.HELPER_POLL_MS + 200,
}
const SCRIPT_ERROR = /ReferenceError|TypeError|is not defined|is not a function|Cannot read prop/

export function createMonitors(world) {
  const violations = []
  const seen = new Set()
  const violate = (id, message) => { const key = id + ':' + message; if (seen.has(key)) return; seen.add(key); violations.push({ id, t: world.clock.now(), message }) }
  const orphanSince = new Map()
  let wasOpen = false
  let closeWatch = null   // { at, deadline, done }
  const m = {
    violations, violate,
    step() {
      const now = world.clock.now()
      // 2. No orphaned helper.
      for (const h of world.helpers) {
        if (!h.alive) { orphanSince.delete(h); continue }
        const b = h.broker
        const leased = b.live() && b.child === h
        if (leased) { orphanSince.delete(h); continue }
        if (!orphanSince.has(h)) orphanSince.set(h, now)
        const grace = b.dead ? GRACE.deadBackend : GRACE.reap
        if (now - orphanSince.get(h) > grace) violate(2, `helper #${h.id} ran ${now - orphanSince.get(h)} ms without a live lease on ${b.id}${b.dead ? ' (backend gone)' : ''}`)
      }
      for (const install of Object.values(world.gateway.machines).flatMap(mc => Object.values(mc.installs))) {
        const alive = world.helpers.filter(h => h.alive && h.install === install)
        if (alive.length > 1) violate(2, `${alive.length} helpers at once on install ${install.machine}/${install.name}`)
      }
      // 3. The in-app pet hides (petCompanion.open) only after a launch answered running:true.
      const r = world.renderer
      if (r && !r.dead) {
        const open = r.companion().open === true
        if (open && !wasOpen) {
          const claim = world.claims.at(-1), launch = world.launches.at(-1)
          if (!launch || (claim && launch.t < claim.t)) violate(3, 'in-app pet hidden (open) before any launch on the current lease answered running:true')
        }
        wasOpen = open
      }
      // 5. After the X: the pet is gone within the timeout and stays gone.
      if (closeWatch) {
        const shown = world.petShown()
        // Lateness first: a pop-out that disappears after the deadline is a late close, not a close.
        if (!closeWatch.done && now > closeWatch.deadline) { violate(5, `the X did not close the pop-out within ${GRACE.button} ms (${shown ? 'still shown' : 'gone only'} at +${now - closeWatch.at} ms)`); closeWatch.done = now }
        if (!closeWatch.done && !shown) closeWatch.done = now
        if (closeWatch.done && shown && now > closeWatch.done) violate(5, 'the pop-out came back after the user closed it')
        if (closeWatch.done && r && r.companion().open === true && now > closeWatch.done + GRACE.ownerGiveUp) violate(5, 'the in-app pet stays hidden (open) after the user closed the pop-out')
      }
      // 0. Script errors anywhere.
      for (const e of world.clock.errors) violate(0, 'uncaught: ' + e.error.split('\n')[0])
    },
    // The X's deadline is the button timeout itself (inclusive); the helper-reap allowance is not added.
    watchClose() { closeWatch = { at: world.clock.now(), deadline: world.clock.now() + GRACE.button, done: null } },
    // After the scenario settled.
    // since: the event started; until: its end (the return) was applied, or null.
    settle({ event, since, until = null }) {
      const c = world.renderer.companion()
      // 0. A hosted pulse that failed with a JS error (the old `update is not defined`).
      for (const entry of world.renderer.trace()) if (SCRIPT_ERROR.test(String(entry.why || ''))) violate(0, `hosted trace ${entry.ev}: ${entry.why}`)
      // 3. Settled: a hidden in-app pet needs a window that shows it.
      if (c.open === true && !world.petShown()) violate(3, 'in-app pet hidden (open) but no helper shows the pet')
      const intent = world.intent
      const wantPet = intent.pet && !intent.userClosed
      const wantBots = world.wantBots()
      // A pop-out opened while the window was on the away route belongs to that route: the
      // "return" leaves its owner, so it may close then, but not silently (invariant 1).
      const openedAway = event.leavesRoute && until !== null && world.opened.some(t => t >= since && t < until)
      if (openedAway && wantPet && !world.petShown() && !world.reasonsSince(until).length) violate(1, 'the pop-out opened on the away route ended on return without a visible reason')
      // 4. Ownership returned: the pets are back on a live lease.
      if (event.returns) {
        if (wantPet && !openedAway && !world.petShown()) violate(4, 'ownership returned but the pop-out pet did not come back')
        if (wantBots && !world.botWindows()) violate(4, 'ownership returned but the desktop bot pets did not come back')
        if ((wantPet || wantBots) && world.aliveHelpers().length && !world.aliveHelpers().some(h => h.broker.live() && h.broker.child === h)) violate(4, 'helper running without a live lease after the return')
      }
      // 1. A pop-out the user did not close may end, but not silently.
      if (wantPet && !world.petShown() && !event.returns) {
        if (!world.reasonsSince(since).length) violate(1, 'the pop-out ended without a visible reason')
      }
      return violations
    },
  }
  return m
}
