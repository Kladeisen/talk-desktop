// Found while building the matrix (remote-viewer steady state). With hosted bot windows already
// running, a pop-out adds the pet to the helper's presentation (petVisible) but the pump only sets
// petCompanion.open in its first launch() reply, so open stays false: the pet shows in the window AND
// in the app. (No matrix invariant covers a pet shown twice; this case does.)
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

export default {
  card: 'matrix finding',
  tests: [
    {
      name: 'remote-viewer: a pop-out after the bot windows are up hides the in-app pet',
      todo: 'finding hosted-popout-two-pets: a hosted pop-out opened while bot windows already run never sets petCompanion.open (the pet shows twice)',
      async run() {
        const w = await createWorld('remote-viewer').boot()
        assert.equal(w.petShown(), true, 'the window shows the pet (precondition)')
        assert.equal(w.companion().open, true, 'so the in-app pet is hidden')
      },
    },
    {
      name: 'control: hosted-here without bot windows sets open on launch',
      async run() {
        const w = await createWorld('hosted-here').boot()
        assert.equal(w.petShown(), true)
        assert.equal(w.companion().open, true)
      },
    },
  ],
}
