// The hosted loop once called update(), which only exists inside installCompanionTransport: the
// guard threw ReferenceError, the trace said "pulse-failed" three times and the pet stood down
// (fixed in 9124d20). Drive every hosted guard that reports a reason and every event, and assert no
// pulse fails with a JS error. (Every matrix cell checks the same as invariant 0.)
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'
import { EVENTS } from '../events.mjs'
import { STATUS } from '../fakes.mjs'

const JS_ERROR = /ReferenceError|TypeError|is not defined|is not a function/
const jsFailures = w => [...w.renderer.trace().filter(e => JS_ERROR.test(String(e.why || ''))), ...w.clock.errors]

export default {
  card: '9124d20',
  tests: [
    {
      name: 'claim refused: the hosted guard reports the reason without a ReferenceError',
      async run() {
        const w = createWorld('hosted-here')
        w.ownerBroker().fault('claim', 'alreadyOwned')
        await w.boot({ settle: 6000 })
        assert.deepEqual(jsFailures(w), [])
        assert.match(w.companion().error, new RegExp(STATUS.alreadyOwned[1]))
      },
    },
    {
      name: 'no pet sheet anywhere: the hosted guard says so without a ReferenceError',
      async run() {
        const w = createWorld('hosted-here')
        for (const be of w.gateway.backends.values()) be.broker.fault('pet-sprite', 'routeMissing')
        await w.boot({ settle: 20000 })
        assert.deepEqual(jsFailures(w), [])
        assert.match(w.companion().error, /updated backend/)
        assert.notEqual(w.companion().open, true)
      },
    },
    {
      name: 'every event in both hosted topologies: no pulse-failed trace with a JS error',
      async run() {
        for (const topology of ['hosted-here', 'remote-viewer']) for (const [name, event] of Object.entries(EVENTS)) {
          if (event.na?.[topology]) continue
          const w = await createWorld(topology).boot()
          await event.start(w); await w.advance(20000); if (event.end) await event.end(w); await w.advance(20000)
          assert.deepEqual(jsFailures(w), [], `${topology}/${name}`)
        }
      },
    },
  ],
}
