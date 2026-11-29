// t_1843ef7c: the pop-out's X always closes. Clicked in the real view.js inside the fake helper:
// owner unavailable (401), no generation, stale generation, command timeout, only bot layers, and a
// hosted presentation without hidePet (409). A local close is final: 410/userClosed, no relaunch,
// including during route recovery.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'
import { GRACE } from '../invariants.mjs'

// The X closed the window itself (helper exit USER_CLOSE_EXIT) and nothing relaunched it. The close
// deadline is GRACE.button (16 000 ms) measured from the click itself (`clickedAt`), never from the
// moment this check starts: a test may advance and assert liveness in between, and that must not
// extend the deadline (review of t_4a7104a7, comment 42).
export async function closedLocallyForGood(w, helper, { clickedAt, owner = true } = {}) {
  assert.equal(typeof clickedAt, 'number', 'closedLocallyForGood needs the click time')
  const deadline = clickedAt + GRACE.button
  const wait = deadline - w.clock.now()
  assert.ok(wait >= 0, `checked ${-wait} ms after the close deadline`)
  await w.advance(wait)
  assert.equal(helper.alive, false, `the helper closed within ${GRACE.button} ms of the click`)
  assert.ok(helper.stoppedAt <= deadline, `the helper closed by +${GRACE.button} ms (at +${helper.stoppedAt - clickedAt} ms)`)
  assert.equal(helper.exitCode, w.constants.USER_CLOSE_EXIT, 'as a user close (exit 3)')
  const launches = w.launches.length
  await w.advance(30000)
  assert.equal(w.launches.length, launches, 'no relaunch')
  assert.equal(w.petShown(), false, 'the pet stays closed')
  assert.notEqual(w.companion().open, true, 'the in-app pet is visible again')
  if (owner) assert.equal(w.companion().userClosed, true, 'the owner latched the user close')
}

// Click the real view.js X and return the click time.
export function clickX(w, helper) {
  const clickedAt = w.clock.now()
  helper.clickClose()
  return clickedAt
}

// The command-timeout seed: the owner never answers hidePet. The broker fails a command after
// COMMAND_TIMEOUT_S (15 s, a negative ack), the view after 16 s. `mutate(w, helper)` runs before
// the click; harness-controls uses it to delay the view's local close and prove the seed then fails.
export async function commandTimeoutSeed({ mutate } = {}) {
  const w = await createWorld('local').boot()
  const h = w.helper()
  w.companion().hide = () => new Promise(() => {})  // the owner's hidePet never settles
  mutate?.(w, h)
  const clickedAt = clickX(w, h)
  await w.advance(w.constants.COMMAND_TIMEOUT_S * 1000 - 500)
  assert.equal(h.alive, true, 'still waiting for the owner')
  await closedLocallyForGood(w, h, { clickedAt })
}

export default {
  card: 't_1843ef7c',
  tests: [
    {
      name: 'owner unavailable (401 on the helper /state): the X closes locally, no relaunch',
      async run() {
        const w = await createWorld('local').boot()
        const h = w.helper()
        w.ownerBroker().fault('helper:/state', 'ownerUnavailable', 3)  // ~600 ms of "Owner disconnected"
        await w.advance(400)
        assert.match(h.bubble.textContent, /Owner disconnected/)
        const clickedAt = clickX(w, h)
        await closedLocallyForGood(w, h, { clickedAt })
      },
    },
    {
      name: 'no generation (the view never got a presentation): the X closes locally',
      async run() {
        const w = createWorld('local')
        w.createRenderer(); await w.advance(500)
        w.ownerBroker().fault('helper:/state', 'helperOwnerGone', 4)
        await w.popOut(); await w.advance(300)
        const h = w.helper()
        assert.ok(h && h.received <= 1, 'the view has no presentation yet')
        const clickedAt = clickX(w, h)
        assert.deepEqual(h.posted.filter(p => p.type === 'command'), [], 'nothing asked of an owner it never saw')
        await closedLocallyForGood(w, h, { clickedAt })
      },
    },
    {
      name: 'stale generation while the close is pending: the X closes locally',
      async run() {
        const w = await createWorld('local').boot()
        const h = w.helper()
        const clickedAt = clickX(w, h)
        w.ownerBroker().rotateGeneration()
        await closedLocallyForGood(w, h, { clickedAt, owner: false })
      },
    },
    {
      name: 'command timeout (the owner never answers hidePet): the X closes locally by the button timeout',
      run: () => commandTimeoutSeed(),
    },
    {
      name: 'only bot layers stay: the owner hides the pet, the bot windows remain, no local close',
      async run() {
        const w = await createWorld('multi-profile').boot()
        const h = w.helper()
        assert.equal(w.botWindows(), true)
        h.clickClose()
        await w.advance(GRACE.button)
        assert.equal(h.alive, true, 'the helper stays for the bot windows')
        assert.equal(w.petShown(), false, 'the pet is hidden')
        assert.equal(w.botWindows(), true, 'the bot windows stay')
        assert.equal(h.posted.filter(p => p.type === 'close').length, 0, 'no local close')
        await w.advance(30000)
        assert.equal(w.petShown(), false, 'the pet does not come back')
      },
    },
    {
      name: 'hosted presentation: the X closes (hidePet offered, or a local close when it is not), no re-claim',
      async run() {
        const w = await createWorld('hosted-here').boot()
        const h = w.helper()
        h.clickClose()
        await w.advance(GRACE.button)
        assert.equal(w.petShown(), false, 'the pet is gone')
        const claims = w.claims.length, launches = w.launches.length
        await w.advance(30000)
        assert.equal(w.petShown(), false, 'and stays gone')
        assert.equal(w.claims.length + w.launches.length, claims + launches, 'no re-claim or relaunch')
        assert.notEqual(w.companion().open, true)
      },
    },
    {
      name: 'hosted owner without hidePet (the broker refuses it, 409 Action unavailable): the X closes locally',
      async run() {
        const w = await createWorld('hosted-here').boot()
        const h = w.helper()
        w.ownerBroker().dropCapabilities.add('hidePet')
        await w.advance(2500)
        assert.ok(!h.state.capabilities.includes('hidePet'), 'the presentation lacks hidePet')
        assert.throws(() => w.ownerBroker().helperRequest('/command', { id: 'probe-hide-1', generation: w.ownerBroker().owner.generation, action: 'hidePet' }, h), /409.*Action unavailable/)
        const clickedAt = clickX(w, h)
        await closedLocallyForGood(w, h, { clickedAt })
      },
    },
    {
      name: 'during route recovery: an X while the route is away stays closed on return',
      todo: 'finding (t_1843ef7c follow-up): an X pressed while the owner route is away waits for hidePet; the lease expires (8 s) before the 16 s close timeout, the helper is reaped as a normal exit and the pop-out relaunches on return',
      async run() {
        const w = await createWorld('local').boot()
        const h = w.helper()
        w.switchRoute({ connection: 'local', profile: 'remote-screen' })
        await w.advance(1000)
        h.clickClose()
        await w.advance(GRACE.button)
        assert.equal(w.petShown(), false)
        w.switchRoute({ connection: 'local', profile: 'default' })
        await w.advance(10000)
        assert.equal(w.petShown(), false, 'the pop-out the user closed stays closed after the return')
        assert.equal(w.launches.length, 1, 'no relaunch')
      },
    },
  ],
}
