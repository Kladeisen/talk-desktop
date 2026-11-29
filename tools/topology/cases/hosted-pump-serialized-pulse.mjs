// The hosted pump fetches the remote chat's bot feed and images (ctx.rest, up to 15 s) inside the
// same serialized loop that pulses the local lease. A slow remote fetch delays the pulse past
// LEASE_SECONDS, the broker expires the lease and closes the windows.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

export default {
  card: 'follow-up from t_1843ef7c',
  tests: [
    {
      name: 'a slow remote image fetch must not let the local hosted lease expire',
      todo: 'follow-up from t_1843ef7c: pulse the local lease independently of remote fetches',
      async run() {
        const w = await createWorld('remote-viewer').boot()
        const h = w.helper()
        assert.equal(w.petShown(), true)
        // The bot gets a new avatar; the remote /companion/image hangs until its 15 s timeout.
        w.botFeed = () => ({ avatarId: 'b'.repeat(64) })
        w.gateway.backend('there', 'default').broker.hang('image')
        await w.advance(20000)
        assert.equal(w.monitors.violations.length, 0, JSON.stringify(w.monitors.violations))
        assert.equal(h.alive, true, 'the hosted helper survives a slow remote fetch')
        assert.ok(w.ownerBroker().live(), 'the local lease is still live')
      },
    },
    {
      name: 'control: a fast remote keeps the lease and the windows',
      async run() {
        const w = await createWorld('remote-viewer').boot()
        const h = w.helper()
        w.botFeed = () => ({ avatarId: 'b'.repeat(64) })
        await w.advance(20000)
        assert.equal(h.alive, true)
        assert.ok(w.ownerBroker().live())
      },
    },
  ],
}
