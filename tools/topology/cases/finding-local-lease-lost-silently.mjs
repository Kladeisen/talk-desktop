// Found by the matrix (local|multi-profile x lease-expiry, backend-restart, stale-generation,
// route-404, oversize-413, runtime-503). The local transport's pulse catch() abandons the lease
// after 6 s without a successful pulse: no notice, no recovery, no re-claim. The broker then expires
// the lease and closes the helper, so the pop-out just disappears.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const TODO = 'finding local-lease-lost-silently: a lost local lease is abandoned with no notice and no re-claim'

export default {
  card: 'matrix finding',
  tests: [
    {
      name: 'suspend past the lease: the pop-out comes back on a new lease',
      todo: TODO,
      async run() {
        const w = await createWorld('local').boot()
        w.clock.jump(9000)
        await w.advance(10000)
        assert.equal(w.petShown(), true, 'the pop-out is back')
        assert.equal(w.claims.length, 2, 'on a new lease')
      },
    },
    {
      name: 'backend restart: the pop-out comes back once the backend answers again',
      todo: TODO,
      async run() {
        const w = await createWorld('local').boot()
        w.gateway.restartBackend('here', 'default'); await w.advance(3000); w.gateway.startBackend('here', 'default')
        await w.advance(15000)
        assert.equal(w.petShown(), true)
      },
    },
    {
      name: 'persistent pulse 413: the pop-out ends with a visible reason',
      todo: TODO,
      async run() {
        const w = await createWorld('local').boot()
        const t = w.clock.now()
        w.ownerBroker().fault('pulse', 'presentationTooLarge')
        await w.advance(15000)
        assert.equal(w.petShown(), false)
        assert.ok(w.reasonsSince(t).length > 0, 'the user is told why the pop-out closed')
      },
    },
  ],
}
