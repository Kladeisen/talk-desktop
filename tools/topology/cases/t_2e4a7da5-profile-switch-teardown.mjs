// t_2e4a7da5: a switch to local::remote-screen abandons the lease; the broker's expire() closes the
// helper after LEASE_SECONDS; on return the lease is re-acquired and the pop-out comes back.
// (Had this failed on the base it would be a todo naming t_fade29f5.)
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const NOTICE = 'Pets closed: Hermes switched to another profile. They come back when you return.'

export default {
  card: 't_2e4a7da5',
  tests: [
    {
      name: 'switch to local::remote-screen: lease abandoned, helper closed by expiry, re-acquired on return',
      async run() {
        const w = await createWorld('local').boot()
        const broker = w.ownerBroker()
        assert.equal(w.petShown(), true, 'steady: the pop-out shows the pet')
        const first = w.helper()
        w.switchRoute({ connection: 'local', profile: 'remote-screen' })
        await w.advance(1000)
        assert.deepEqual(w.notices.map(n => n.message), [NOTICE], 'one notice on the switch')
        assert.equal(w.companion().open, false, 'the in-app pet is back at once')
        assert.ok(w.gateway.calls.filter(c => c.route === 'local/remote-screen').every(c => !c.token), 'the old lease token never reaches remote-screen')
        await w.advance(w.constants.LEASE_SECONDS * 1000)
        assert.equal(broker.owner, null, 'expire() ended the abandoned lease')
        assert.equal(first.alive, false, 'and closed the helper')
        assert.equal(first.exitCode, -15, 'terminated by the broker, not a user close')
        w.switchRoute({ connection: 'local', profile: 'default' })
        await w.advance(3000)
        assert.equal(w.claims.length, 2, 'a new lease on return')
        assert.equal(w.petShown(), true, 'the pop-out is back')
        assert.ok(broker.live(), 'on a live lease')
        await w.advance(20000)
        assert.equal(w.petShown(), true, 'and stays')
        assert.deepEqual(w.monitors.violations, [])
      },
    },
  ],
}
