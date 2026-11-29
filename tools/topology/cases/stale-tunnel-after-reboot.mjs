// The chat machine reboots behind an SSH tunnel: requests over the stale tunnel hang until their
// timeout. The pets on this machine keep their lease, the stall surfaces a reason, and the remote
// feed recovers once the tunnel reconnects.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

export default {
  card: 'remote-viewer reboot',
  tests: [
    {
      name: 'stale tunnel: the local lease survives the hanging remote requests and the feed recovers on reconnect',
      async run() {
        const w = await createWorld('remote-viewer').boot()
        const h = w.helper()
        w.gateway.reboot('there')
        await w.advance(8000)
        w.gateway.boot('there'); w.gateway.connections['ssh-b'].state = 'stale'
        await w.advance(30000)
        const hung = w.gateway.calls.filter(c => c.route.startsWith('ssh-b/') && c.result === 'timeout')
        assert.ok(hung.length > 0, 'requests over the stale tunnel time out')
        assert.equal(h.alive, true, 'the pets on this machine keep running')
        assert.ok(w.ownerBroker().live(), 'on a live local lease')
        w.gateway.connections['ssh-b'].state = 'up'
        const t = w.clock.now()
        await w.advance(10000)
        assert.ok(w.gateway.calls.some(c => c.t >= t && c.route.startsWith('ssh-b/') && c.result === 'ok'), 'remote requests succeed after the reconnect')
        assert.equal(w.petShown(), true)
        assert.deepEqual(w.monitors.violations, [])
      },
    },
    {
      name: 'stale tunnel: the stall surfaces a visible reason within the button timeout',
      todo: 'finding: the hosted pump swallows remote bot-feed failures (media() catch { return }); a stale tunnel leaves the bot pets frozen with no reason',
      async run() {
        const w = await createWorld('remote-viewer').boot()
        w.gateway.reboot('there')
        await w.advance(8000)
        w.gateway.boot('there'); w.gateway.connections['ssh-b'].state = 'stale'
        const t = w.clock.now()
        await w.advance(16000 + 1400)
        assert.ok(w.reasonsSince(t).length > 0 || (w.helper()?.bubbleLog || []).some(b => b.t >= t && /unreachable|disconnected|timed out/i.test(b.text)), 'a visible reason for the stalled remote')
      },
    },
  ],
}
