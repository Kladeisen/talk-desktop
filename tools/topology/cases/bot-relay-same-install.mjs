// H2 (t_8c2b255b): the "remote gateway is the same install as local" topology. Hermes core's bot
// relay logs it as `bot-relay rows <conn> MISROUTED (same install as <other>)`
// (apps/desktop/src/plugins/hermes-bots/relay.ts, rosterTrace) when two connections answer
// profiles.list from one install, e.g. a ThinkPad window on the remote-gw connection, run on
// the ThinkPad itself. That trace lives in Hermes core and only flags the relay roster; talk-desktop
// reads the bot roster of the ACTIVE connection only (createBotTracker) and has no install-id check.
// Here both connections reach the same backend process and broker (CASE_TOPOLOGIES['same-install']):
// bot pets must neither double up nor silently vanish, and the main pet must not show twice.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const botIds = w => w.aliveHelpers().flatMap(h => (h.state?.bots || []).map(bot => bot.id))
// Start on the local connection with the pop-out and bot pets up, then open the same machine
// through its looped-back SSH connection (what the MISROUTED trace reports).
async function handover() {
  const w = createWorld('same-install')
  w.switchRoute({ connection: 'local', profile: 'default' })
  await w.boot()
  assert.equal(w.petShown(), true, 'precondition: the local pop-out shows the pet')
  assert.deepEqual(botIds(w), ['alpha'], 'precondition: one bot window')
  const at = w.clock.now()
  w.switchRoute({ connection: 'self-ssh', profile: 'default' })
  return { w, at }
}

const HANDOVER = 'finding local-to-remote-handover-drops-popout (t_8c2b255b): switching the window from local to a remote ' +
  '(or looped-back) connection with the pop-out open: the hosted claim hits the local lease that is still live (409 Companion ' +
  'already has an owner), the pump stands down (wantPopOut=false), and once that lease expires only the bot windows return'

export default {
  card: 't_8c2b255b',
  tests: [
    {
      name: 'same-install: on the looped-back connection the bot pets show once, on one helper',
      async run() {
        const w = await createWorld('same-install').boot()
        await w.advance(30_000)
        assert.equal(w.aliveHelpers().length, 1, 'one helper for the one install')
        assert.deepEqual(botIds(w), ['alpha'], 'each bot pet exactly once')
        assert.equal(w.ownerBroker().owner?.host, 'renderer', 'the hosted pump owns it, through the same broker ctx.rest reaches')
        assert.deepEqual(w.monitors.violations, [])
      },
    },
    {
      name: 'same-install: the popped-out pet is not also shown in the app',
      todo: 'finding hosted-popout-two-pets (H1, t_4a7104a7): with bot windows up, the hosted launch never sets petCompanion.open; the pet shows twice',
      async run() {
        const w = await createWorld('same-install').boot()
        assert.equal(w.petShown(), true, 'the window shows the pet (precondition)')
        assert.equal(w.companion().open, true, 'so the in-app pet is hidden')
      },
    },
    {
      name: 'same-install: local -> looped-back connection keeps the bot pets, never two helpers, with a visible reason',
      async run() {
        const { w, at } = await handover()
        await w.advance(34_000)
        assert.deepEqual(botIds(w), ['alpha'], 'the bot pets neither doubled nor vanished')
        assert.equal(w.aliveHelpers().length, 1)
        assert.ok(w.reasonsSince(at).length > 0, 'the change is announced')
        assert.deepEqual(w.monitors.violations, [], 'invariants 0-5, continuous (one helper per install at every step)')
      },
    },
    {
      name: 'same-install: local -> looped-back connection keeps the popped-out pet',
      todo: HANDOVER,
      async run() {
        const { w } = await handover()
        await w.advance(34_000)
        assert.equal(w.companion().wantPopOut, true, 'the pop-out intent survives the handover')
        assert.equal(w.petShown(), true, 'the pet is still popped out on the looped-back connection')
      },
    },
    {
      name: 'hosted-here: local -> remote connection keeps the popped-out pet (the same handover; not specific to a looped-back gateway)',
      todo: HANDOVER,
      async run() {
        const w = createWorld('hosted-here')
        w.switchRoute({ connection: 'local', profile: 'default' })
        await w.boot()
        w.switchRoute({ connection: 'remote-a', profile: 'default' })
        await w.advance(34_000)
        assert.equal(w.petShown(), true)
      },
    },
    {
      name: 'same-install: back on local, the pop-out and the bot pets return on one helper',
      async run() {
        const { w } = await handover()
        await w.advance(34_000)
        w.switchRoute({ connection: 'local', profile: 'default' })
        await w.advance(30_000)
        assert.equal(w.petShown(), true)
        assert.equal(w.companion().open, true)
        assert.deepEqual(botIds(w), ['alpha'])
        assert.equal(w.ownerBroker().owner?.host, 'backend', 'the local transport owns it again')
        assert.deepEqual(w.monitors.violations, [])
      },
    },
  ],
}
