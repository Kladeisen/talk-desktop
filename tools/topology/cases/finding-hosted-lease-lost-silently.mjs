// Found by the matrix (hosted-here|remote-viewer x lease-expiry, backend-restart, stale-generation,
// route-404, oversize-413, runtime-503). After more than 3 failed pulses the hosted pump releases;
// release() -> standDown() sets wantPopOut = false, so the pump never claims again, and nothing tells
// the user. A pop-out pressed while the pump is failing is dropped the same way.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const TODO = 'finding hosted-lease-lost-silently: the hosted pump stands down after failed pulses with no reason and no re-claim'

export default {
  card: 'matrix finding',
  tests: [
    {
      name: 'hosted-here, suspend past the lease: the pop-out comes back on a new lease',
      todo: TODO,
      async run() {
        const w = await createWorld('hosted-here').boot()
        w.clock.jump(9000)
        await w.advance(20000)
        assert.equal(w.petShown(), true, 'the hosted pop-out is back')
      },
    },
    {
      name: 'hosted-here, helper crash with the runtime gone: a visible reason',
      todo: TODO,
      async run() {
        const w = await createWorld('hosted-here').boot()
        const t = w.clock.now()
        w.runtime.ok = false; w.helper().crash()
        await w.advance(20000)
        assert.ok(w.reasonsSince(t).length > 0, 'the user is told why the pop-out closed')
      },
    },
  ],
}
