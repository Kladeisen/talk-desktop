// /companion/launch answers 503 Missing native runtime. The user needs a visible reason, and the
// owner must back off instead of retrying every poll (2 s).
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const launches = w => w.gateway.calls.filter(c => /\/companion\/launch$/.test(c.path)).length

export default {
  card: 'follow-up from t_1843ef7c',
  tests: [
    {
      name: 'hosted: launch 503 shows a reason and backs off',
      todo: 'follow-up from t_1843ef7c: back off launch retries after 503',
      async run() {
        const w = createWorld('hosted-here')
        w.runtime.ok = false
        await w.boot({ settle: 20000 })
        assert.ok(launches(w) <= 3, `launch tried ${launches(w)} times in 20 s`)
        assert.ok(w.reasonsSince(0).some(r => /runtime|503/i.test(r)), 'a visible reason names the missing runtime: ' + JSON.stringify(w.reasonsSince(0)))
        assert.notEqual(w.companion().open, true, 'the in-app pet stays visible')
      },
    },
    {
      name: 'control: the local transport reports a 503 once and does not retry',
      async run() {
        const w = createWorld('local')
        w.runtime.ok = false
        await w.boot({ settle: 20000 })
        assert.equal(launches(w), 1)
        assert.ok(w.reasonsSince(0).some(r => /Missing native runtime/.test(r)))
        assert.notEqual(w.companion().open, true)
      },
    },
  ],
}
