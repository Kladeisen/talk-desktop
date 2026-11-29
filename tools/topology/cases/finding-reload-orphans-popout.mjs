// Found by the matrix (*/renderer-reload/*). A reload runs no dispose: the old lease lives until it
// expires (8 s) and blocks a new claim (409 Companion already has an owner); clicks in the old window
// wait on an owner that is gone and are dropped when the lease expires; nothing restores the pop-out.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const TODO = 'finding reload-orphans-popout: a renderer reload orphans the pop-out; it never comes back'

export default {
  card: 'matrix finding',
  tests: [
    {
      name: 'local: after a renderer reload the pop-out comes back',
      todo: TODO,
      async run() {
        const w = await createWorld('local').boot()
        w.reload()
        await w.advance(20000)
        assert.equal(w.petShown(), true, 'the pop-out is back after the reload')
      },
    },
    {
      // Fixed by t_ab8ab88a: the palette's Pop out pet runs Restore pets here, which asks again while
      // the orphaned lease refuses the claim (409) until it expires, within the restore's own time.
      name: 'hosted-here: a pop-out pressed right after a reload opens (no 409 from the orphaned lease)',
      async run() {
        const w = await createWorld('hosted-here').boot()
        w.reload()
        await w.advance(1000)
        await w.popOut()
        await w.advance(20000)
        assert.equal(w.petShown(), true)
      },
    },
    {
      name: 'control: the orphaned helper is gone once the old lease expires',
      async run() {
        const w = await createWorld('local').boot()
        const h = w.helper()
        w.reload()
        await w.advance(10000)
        assert.equal(h.alive, false)
        assert.deepEqual(w.monitors.violations, [])
      },
    },
  ],
}
