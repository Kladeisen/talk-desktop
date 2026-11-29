// Found by the matrix once action reasons had to be attributable (second review of t_4a7104a7):
// local|multi-profile x profile-switch-return|fresh-chat x call|mute|chat|bots|reply. On a profile
// switch the local transport announces 'Pets closed: Hermes switched to another profile' but the
// pop-out stays on screen, live-looking and clickable, until the broker's expire() reaps it at the
// end of the lease (~8 s). A click meanwhile is posted to the broker, never reaches the owner, and
// the window disappears before the view's own 16 s 'Action timed out', so nothing answers it.
// The announcement was raised before the click, so it does not explain the click.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const TODO = 'finding switch-window-lingers: the pop-out stays clickable for ~8 s after the switch announced it closed; clicks are dropped silently'

async function switched(topology) {
  const w = await createWorld(topology).boot()
  w.switchRoute(w.topo.away)
  await w.advance(1000)
  return w
}

export default {
  card: 'matrix finding',
  tests: [
    {
      name: 'precondition: the switch announces that the pets closed',
      async run() {
        const w = await switched('local')
        assert.ok(w.notices.some(n => /Pets closed: Hermes switched to another profile/.test(n.message)))
      },
    },
    {
      name: 'the pop-out is gone (or no longer clickable) once the switch announced it closed',
      todo: TODO,
      async run() {
        const w = await switched('local')
        const h = w.helper()
        const live = h && h.button('start') && !h.button('start').hidden && !h.button('start').disabled
        assert.ok(!live, `the window is still up with a live Call button (bubble: "${h?.bubble.textContent}")`)
      },
    },
    {
      name: 'a Call click in the lingering window gets an answer before the window disappears',
      todo: TODO,
      async run() {
        const w = await switched('local')
        const h = w.helper()
        const before = h.bubbleLog.length
        h.button('start').click()
        await w.advance(20000)
        const answered = h.bubbleLog.slice(before).some(b => /^Action (timed out|unavailable)$/.test(b.text))
        assert.ok(answered || w.actions.some(a => a.action === 'start'), `no answer; the helper exited at +${h.stoppedAt - w.clock.now() + 20000} ms with code ${h.exitCode}`)
      },
    },
  ],
}
