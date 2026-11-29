// Negative controls for the harness itself (review of t_4a7104a7): a sabotaged action must read
// `none` (a silent drop), never `effect`; the same action unsabotaged must read `effect`. And the
// fake broker must never re-issue a lease identity after a restart, as the real broker
// (secrets.token_urlsafe per claim) never does. If one of these fails, matrix cells can be
// wrongly green: fix the harness before trusting the matrix.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'
import { ACTIONS } from '../actions.mjs'
import { TIMING, verdict, runCell } from '../run.mjs'
import { GRACE } from '../invariants.mjs'
import { STATUS } from '../fakes.mjs'
import { closedLocallyForGood, clickX, commandTimeoutSeed } from './t_1843ef7c-x-dead-owner.mjs'

// One action in a steady world, timed like a matrix cell, with an optional sabotage applied just
// before the click.
async function act(topology, id, sabotage = () => {}) {
  const a = ACTIONS[id]
  const w = createWorld(topology)
  await w.boot({ settle: 500, ...a.boot })
  await a.setup?.(w)
  await w.advance(TIMING.steady + TIMING.lead)
  sabotage(w)
  const pending = a.run(w)
  await w.advance(TIMING.window)
  return { w, ...pending.done() }
}
const route = (w, path, body) => w.gateway.request('local', 'default', '/api/plugins/talk-desktop/companion/' + path, body)
const pulse = lease => ({ ...lease, state: { capabilities: [] }, acks: [] })
const rejects = async (promise, [status, message]) => {
  await assert.rejects(promise, error => { assert.match(error.message, new RegExp(`${status}: .*${message}`)); return true })
}

export default {
  card: 't_4a7104a7 (review: negative controls)',
  tests: [
    // ── Pop-out: starts with the pet never popped out; a no-op cannot borrow an existing window.
    { name: 'pop-out: a no-op pop-out reads none', async run() {
      const r = await act('local', 'popout', w => { w.popOut = async () => {} })
      assert.equal(r.outcome, 'none', r.detail)
    } },
    { name: 'pop-out: the real pop-out reads effect', async run() {
      const r = await act('local', 'popout')
      assert.equal(r.outcome, 'effect', r.detail)
    } },
    { name: 'pop-out: hosted (remote-viewer, bot windows up) no-op reads none, real reads effect', async run() {
      assert.equal((await act('remote-viewer', 'popout', w => { w.popOut = async () => {} })).outcome, 'none')
      const r = await act('remote-viewer', 'popout')
      assert.equal(r.outcome, 'effect', r.detail)
    } },
    // ── Restore pets: starts after the user closed the pop-out. The feature is stubbed here so the
    // control runs before t_193de098 lands.
    { name: 'Restore pets: a no-op restore reads none', async run() {
      const r = await act('local', 'restore', w => { w.companion().restore = async () => {} })
      assert.equal(r.outcome, 'none', r.detail)
    } },
    { name: 'Restore pets: a restore that reopens the pop-out reads effect', async run() {
      const r = await act('local', 'restore', w => { w.companion().restore = () => w.renderer.run('pet-pop-out') })
      assert.equal(r.outcome, 'effect', r.detail)
    } },
    { name: 'Restore pets: the setup really leaves the pet closed', async run() {
      const a = ACTIONS.restore, w = createWorld('local')
      await w.boot({ settle: 500 }); await a.setup(w)
      assert.equal(w.petShown(), false)
      assert.equal(w.intent.userClosed, true)
    } },
    // ── Bot pets toggle: the setting must change; windows matching an unchanged tracker are no effect.
    { name: 'bot toggle: a no-op controller action reads none (local and multi-profile)', async run() {
      for (const topology of ['local', 'multi-profile']) {
        const r = await act(topology, 'bot-toggle', w => { w.renderer.controller.action = async () => {} })
        assert.equal(r.outcome, 'none', `${topology}: ${r.detail}`)
      }
    } },
    { name: 'bot toggle: the real toggle reads effect (local and multi-profile)', async run() {
      for (const topology of ['local', 'multi-profile']) {
        const r = await act(topology, 'bot-toggle')
        assert.equal(r.outcome, 'effect', `${topology}: ${r.detail}`)
      }
    } },
    // ── The window's own buttons.
    { name: 'X: a no-op close reads none', async run() {
      const r = await act('local', 'close', w => { w.helper().clickClose = () => {} })
      assert.equal(r.outcome, 'none', r.detail)
    } },
    { name: 'pop-out buttons: a click that reaches nothing reads none', async run() {
      for (const id of ['call', 'chat', 'bots']) {
        const r = await act('local', id, w => { const h = w.helper(); h.button = () => ({ hidden: false, disabled: false, click() {} }) })
        assert.equal(r.outcome, 'none', `${id}: ${r.detail}`)
      }
    } },
    // ── Reasons must be attributable to the action (second review): an unrelated notice on screen
    // never turns a silent click into `reason`; the action's own feedback does.
    { name: 'reasons: an unrelated toast before a silent click reads none', async run() {
      for (const id of ['call', 'mute', 'chat', 'bots']) {
        const r = await act('local', id, w => {
          w.notices.push({ t: w.clock.now() - 500, gen: w.renderer.gen, cause: null, kind: 'info', message: 'Settings saved', until: w.clock.now() + 3500 })
          const h = w.helper(); h.button = () => ({ hidden: false, disabled: false, click() {} })
        })
        assert.equal(r.outcome, 'none', `${id}: ${r.detail}`)
      }
    } },
    { name: 'reasons: an unrelated notice raised during the click window reads none', async run() {
      const r = await act('local', 'call', w => {
        const h = w.helper(); h.button = () => ({ hidden: false, disabled: false, click() {} })
        w.clock.group('control').setTimeout(() => w.renderer.scope.host.notify({ kind: 'info', message: 'Settings saved' }), 1000)
      })
      assert.equal(r.outcome, 'none', r.detail)
    } },
    { name: 'reasons: the profile-switch announcement does not explain a silent click (local/fresh-chat/call)', async run() {
      const { EVENTS } = await import('../events.mjs')
      const w = createWorld('local')
      await w.boot({ settle: 500 }); await w.advance(TIMING.steady)
      await EVENTS['fresh-chat'].start(w); await w.advance(TIMING.lead)
      assert.ok(w.notices.some(n => /switched to another profile/.test(n.message)), 'precondition: the announcement is on screen')
      const h = w.helper(); h.button = () => ({ hidden: false, disabled: false, click() {} })
      const pending = ACTIONS.call.run(w)
      await w.advance(TIMING.window)
      const r = pending.done()
      assert.equal(r.outcome, 'none', r.detail)
    } },
    { name: 'reasons: the view\'s own reply to the click ("Action unavailable") reads reason', async run() {
      const r = await act('local', 'call', w => { w.ownerBroker().fault('helper:/command', 'actionUnavailable', 1) })
      assert.equal(r.outcome, 'reason', r.detail)
      assert.match(r.detail, /bubble: Action unavailable/)
    } },
    { name: 'reasons: a silent click on a window showing its offline state reads reason (a visible unavailability state)', async run() {
      const w = createWorld('local')
      await w.boot({ settle: 500 }); await w.advance(TIMING.steady)
      w.ownerBroker().fault('helper:/state', 'helperOwnerGone', 5)
      await w.advance(600)
      const h = w.helper()
      assert.equal(h.bubble.textContent, 'Owner disconnected', 'precondition: the pop-out shows the offline text')
      h.button = () => ({ hidden: false, disabled: false, click() {} })
      const pending = ACTIONS.call.run(w)
      await w.advance(TIMING.window)
      const r = pending.done()
      assert.equal(r.outcome, 'reason', r.detail)
      assert.match(r.detail, /Owner disconnected/)
    } },
    { name: 'reasons: a pop-out whose launch fails reads reason from its own notice; a no-op pop-out next to an unrelated notice reads none', async run() {
      const failed = await act('local', 'popout', w => { w.runtime.ok = false })
      assert.equal(failed.outcome, 'reason', failed.detail)
      assert.match(failed.detail, /Missing native runtime/)
      assert.ok(failed.w.notices.some(n => n.cause === 'popout'), 'the notice is tagged with the pop-out')
      const silent = await act('local', 'popout', w => {
        w.popOut = async () => {}
        w.clock.group('control').setTimeout(() => w.renderer.scope.host.notify({ kind: 'error', message: 'Pop-out pet unavailable' }), 500)
      })
      assert.equal(silent.outcome, 'none', silent.detail)
    } },
    { name: 'reasons: a no-op bot toggle next to an unrelated notice reads none', async run() {
      const r = await act('local', 'bot-toggle', w => {
        w.renderer.controller.action = async () => {}
        w.notices.push({ t: w.clock.now(), gen: w.renderer.gen, cause: null, kind: 'info', message: 'Settings saved', until: w.clock.now() + 4000 })
      })
      assert.equal(r.outcome, 'none', r.detail)
    } },
    { name: 'reasons: scenario-level reasons ignore a toast raised before the event', async run() {
      const w = createWorld('local')
      await w.boot({ settle: 500 })
      w.renderer.scope.host.notify({ kind: 'info', message: 'Settings saved', durationMs: 10000 })
      await w.advance(1000)
      assert.deepEqual(w.reasonsSince(w.clock.now()), [])
      w.renderer.scope.host.notify({ kind: 'info', message: 'later' })
      assert.deepEqual(w.reasonsSince(w.clock.now()), ['notice: later'])
    } },
    // ── The button deadline (third review): an action is classified exactly GRACE.button (16 000 ms)
    // after the click, inclusive. Feedback or a close at +16 000 ms counts; at +16 001 ms it is late
    // (none / inv1, inv5 for the X). The helper-reap allowance never extends the deadline.
    { name: 'deadline: pop-out feedback at +16000 ms reads reason; at +16001 ms none, and the full cell fails inv1', async run() {
      const late = delay => w => {
        w.popOut = async () => {
          await new Promise(resolve => w.clock.group('control').setTimeout(resolve, delay))
          w.renderer.scope.host.notify({ kind: 'error', message: 'Pop-out unavailable' })
        }
      }
      const onTime = await act('local', 'popout', late(GRACE.button))
      assert.equal(onTime.outcome, 'reason', onTime.detail)
      assert.equal((await act('local', 'popout', late(GRACE.button + 1))).outcome, 'none')
      const ok = await runCell({ topology: 'local', event: 'steady', action: 'popout' }, { beforeAction: late(GRACE.button) })
      assert.deepEqual(verdict(ok), [])
      const cell = await runCell({ topology: 'local', event: 'steady', action: 'popout' }, { beforeAction: late(GRACE.button + 1) })
      assert.equal(cell.outcome, 'none', cell.detail)
      assert.match(verdict(cell)[0] || '', /^inv1: action outcome none/)
    } },
    { name: 'deadline: a pop-out button whose own reply lands at +16000 ms reads reason; at +16001 ms none', async run() {
      const late = delay => w => {
        const h = w.helper()
        h.button = () => ({ hidden: false, disabled: false, click() { w.clock.group('control').setTimeout(() => { h.bubble.textContent = 'Action timed out' }, delay) } })
      }
      for (const id of ['call', 'chat']) {
        const onTime = await act('local', id, late(GRACE.button))
        assert.equal(onTime.outcome, 'reason', `${id}: ${onTime.detail}`)
        const tooLate = await act('local', id, late(GRACE.button + 1))
        assert.equal(tooLate.outcome, 'none', `${id}: ${tooLate.detail}`)
      }
    } },
    { name: 'deadline: an X that hides the pet at +16000 ms is a close; at +16001 ms it is none and inv5 fails', async run() {
      const late = delay => w => {
        const h = w.helper()
        h.clickClose = () => { w.clock.group('control').setTimeout(() => { h.hidden = true }, delay) }
      }
      const onTime = await act('local', 'close', late(GRACE.button))
      assert.equal(onTime.outcome, 'effect', onTime.detail)
      assert.deepEqual(onTime.w.monitors.violations.filter(v => v.id === 5), [])
      const tooLate = await act('local', 'close', late(GRACE.button + 1))
      assert.equal(tooLate.outcome, 'none', tooLate.detail)
      await tooLate.w.advance(TIMING.reap)
      assert.ok(tooLate.w.monitors.violations.some(v => v.id === 5 && /did not close the pop-out within 16000 ms \(gone only at \+16001 ms\)/.test(v.message)), JSON.stringify(tooLate.w.monitors.violations))
      const cell = await runCell({ topology: 'local', event: 'steady', action: 'close' }, { beforeAction: late(GRACE.button + 1) })
      assert.ok(verdict(cell).some(p => /^inv1: action outcome none/.test(p)), verdict(cell).join('\n'))
      assert.ok(verdict(cell).some(p => /^inv5 .*did not close/.test(p)), verdict(cell).join('\n'))
    } },
    { name: 'deadline: the matrix classifies at the button timeout, not after the reap allowance', async run() {
      assert.equal(TIMING.window, GRACE.button)
      assert.equal(GRACE.button, 16000)
    } },
    // ── `window` (no pop-out to click) is never an implicit pass.
    { name: 'no window: fails a cell unless it is declared in NO_WINDOW', async run() {
      const cell = { outcome: 'window', detail: 'no pop-out window', violations: [] }
      assert.equal(verdict(cell).length, 1)
      assert.match(verdict(cell)[0], /not declared N\/A/)
      assert.deepEqual(verdict(cell, { noWindow: true }), [])
      // A declared cell still gates on its invariants.
      assert.equal(verdict({ ...cell, violations: [{ id: 4, t: 1_000_000, message: 'x' }] }, { noWindow: true }).length, 1)
    } },
    // ── Fake broker identities across a restart.
    { name: 'broker restart: the new lease differs; the old lease is 401, the new one pulses', async run() {
      const w = createWorld('local')
      const claim = { connection: 'local', profile: 'default' }
      const old = await route(w, 'claim', claim)
      await route(w, 'pulse', pulse(old))
      w.gateway.restartBackend('here', 'default'); w.gateway.startBackend('here', 'default')
      const fresh = await route(w, 'claim', claim)
      assert.notEqual(fresh.token, old.token)
      assert.notEqual(fresh.generation, old.generation)
      await rejects(route(w, 'pulse', pulse(old)), STATUS.ownerUnavailable)
      await rejects(route(w, 'pulse', { ...pulse(old), generation: fresh.generation }), STATUS.ownerUnavailable)
      await rejects(route(w, 'pulse', { ...pulse(fresh), generation: old.generation }), STATUS.staleGeneration)
      const reply = await route(w, 'pulse', pulse(fresh))
      assert.equal(reply.generation, fresh.generation)
    } },
    { name: 'broker: identities never repeat across claims, restarts and reboots', async run() {
      const w = createWorld('hosted-here')
      const seen = new Set()
      const take = async () => {
        const lease = await route(w, 'claim', { connection: 'local', profile: 'default' })
        for (const v of [lease.token, lease.generation]) { assert.ok(!seen.has(v), 'repeated ' + v); seen.add(v) }
        await route(w, 'release', lease)
      }
      for (let i = 0; i < 3; i++) await take()
      w.gateway.restartBackend('here', 'default'); w.gateway.startBackend('here', 'default'); await take()
      w.gateway.reboot('here'); w.gateway.boot('here'); await take()
      assert.equal(seen.size, 10)
    } },
    // ── Seed close deadlines (fourth review): every t_1843ef7c close deadline runs from the click,
    // not from when the check starts. A view whose local close is delayed must fail the
    // command-timeout seed, which first checks the helper is still alive at +14 500 ms.
    { name: 'seed deadline: a local close delayed 5000 ms fails the t_1843ef7c command-timeout seed', async run() {
      await assert.rejects(commandTimeoutSeed({ mutate: delayLocalClose(5000) }), /closed within 16000 ms of the click/)
    } },
    { name: 'seed deadline: a local close landing at +16000 ms passes the seed; at +16001 ms it fails', async run() {
      // Measure when the real view posts its close (after the broker's negative ack), then delay it
      // to land exactly on the deadline and 1 ms past it.
      let postedAt = null
      await commandTimeoutSeed({ mutate: (w, h) => {
        const clickedAt = w.clock.now(), channel = h.scope.webkit.messageHandlers.companion, deliver = channel.postMessage
        channel.postMessage = raw => { if (JSON.parse(raw).type === 'close') postedAt ??= w.clock.now() - clickedAt; deliver(raw) }
      } })
      assert.ok(postedAt !== null && postedAt > 14500 /* the seed's liveness check */ && postedAt <= GRACE.button, `the view posted its close at +${postedAt} ms`)
      await commandTimeoutSeed({ mutate: delayLocalClose(GRACE.button - postedAt) })
      await assert.rejects(commandTimeoutSeed({ mutate: delayLocalClose(GRACE.button - postedAt + 1) }), /closed within 16000 ms of the click/)
    } },
    { name: 'seed deadline: checking the close after the deadline is refused', async run() {
      const w = await createWorld('local').boot()
      const h = w.helper()
      const clickedAt = clickX(w, h)
      await w.advance(GRACE.button + 1)
      await assert.rejects(closedLocallyForGood(w, h, { clickedAt }), /checked 1 ms after the close deadline/)
      await assert.rejects(closedLocallyForGood(w, h, {}), /needs the click time/)
    } },
  ],
}

// Wrap the real view.js message channel so its {type:'close'} reaches the helper `delay` fake ms late.
function delayLocalClose(delay) {
  return (w, h) => {
    const channel = h.scope.webkit.messageHandlers.companion
    const deliver = channel.postMessage
    channel.postMessage = raw => {
      if (delay > 0 && JSON.parse(raw).type === 'close') w.clock.group('control').setTimeout(() => deliver(raw), delay)
      else deliver(raw)
    }
  }
}
