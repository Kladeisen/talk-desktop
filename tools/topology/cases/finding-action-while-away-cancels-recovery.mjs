// Found by the matrix (local|multi-profile/profile-switch-return/popout|bot-toggle). While the owner
// route is away, an explicit pop-out (or a bot toggle, which runs launch(false)) calls cancel() on the
// pending recovery; the launch on the other profile then fails with 409 Another local plugin process
// owns the pop-out pet (the old helper still holds the install lock), so on return nothing relaunches.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

export default {
  card: 'matrix finding',
  tests: [
    {
      name: 'a pop-out pressed while the route is away does not lose the return',
      todo: 'finding action-while-away-cancels-recovery: an explicit pop-out or bot toggle while the route is away cancels the return recovery',
      async run() {
        const w = await createWorld('local').boot()
        w.switchRoute({ connection: 'local', profile: 'remote-screen' })
        await w.advance(1000)
        await w.popOut()
        await w.advance(2000)
        assert.ok(w.notices.some(n => /Another local plugin process/.test(n.message)), 'the launch there is refused (precondition)')
        await w.advance(15000)
        w.switchRoute({ connection: 'local', profile: 'default' })
        await w.advance(5000)
        assert.equal(w.petShown(), true, 'the pop-out is back on return')
      },
    },
    {
      name: 'control: without the extra press the pop-out comes back on return',
      async run() {
        const w = await createWorld('local').boot()
        w.switchRoute({ connection: 'local', profile: 'remote-screen' })
        await w.advance(18000)
        w.switchRoute({ connection: 'local', profile: 'default' })
        await w.advance(5000)
        assert.equal(w.petShown(), true)
      },
    },
  ],
}
