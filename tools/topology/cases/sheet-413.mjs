// The remote chat's pet sheet is larger than the broker's image limit: /companion/host/image answers
// 413 Image too large. The user gets a visible reason, the in-app pet stays, and the refused id is
// not re-uploaded (~11.5 MB) every poll.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'
import { BROKER } from '../fakes.mjs'

const BIG = { id: 'c'.repeat(64), data: 'data:image/webp;base64,' + 'A'.repeat(BROKER.MAX_IMAGE_BODY) }
// The chat's pet (and this machine's fallback copy) is the oversized sheet.
async function oversized() {
  const w = createWorld('hosted-here', { sheet: BIG })
  await w.boot({ settle: 20000 })
  return { w, uploads: w.gateway.calls.filter(c => /host\/image$/.test(c.path)) }
}

export default {
  card: 'hosted sheet upload',
  tests: [
    {
      name: 'an oversized sheet: refused once, not re-uploaded every poll, a visible reason, the in-app pet stays',
      async run() {
        const { w, uploads } = await oversized()
        assert.ok(uploads.length >= 1 && uploads.every(c => c.result === 413), 'the upload is refused with 413')
        assert.ok(uploads.length <= 2, `the refused sheet was uploaded ${uploads.length} times in 20 s`)
        assert.ok(w.reasonsSince(0).length > 0, 'a visible reason')
        assert.notEqual(w.companion().open, true, 'the in-app pet stays visible')
        assert.deepEqual(w.monitors.violations, [])
      },
    },
    {
      name: 'the reason names the oversized sheet',
      todo: 'finding sheet-413-misleading-reason: a sheet refused with 413 Image too large is reported as "The pop-out needs the updated backend — restart Hermes", which a restart does not fix',
      async run() {
        const { w } = await oversized()
        assert.ok(w.reasonsSince(0).some(r => /too large|size/i.test(r)), JSON.stringify(w.reasonsSince(0)))
      },
    },
  ],
}
