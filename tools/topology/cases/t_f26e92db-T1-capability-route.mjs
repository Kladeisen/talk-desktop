// t_f26e92db T1: the in-app pet's pop-out button is gated on the WRONG machine's capability.
// installInAppBots probes /companion/capabilities once at load through ctx.rest, which follows the
// window's ACTIVE route. Loaded on a remote route (Hermes Desktop on Windows, chat on a Linux gateway
// over SSH or HTTP), petCompanion.desktopWindows then describes the remote machine's screen, so the
// Windows window shows a pop-out button that can only fail; and it is never re-probed when the route
// changes. The pop-out only ever launches on this machine's own backend (installCompanionTransport's
// launch guard), so the gate must follow the LOCAL broker (the app bridge, connectionId 'local').
//
// The world (world.mjs) runs installCompanionTransport + installHostedBots; this case adds the real
// installInAppBots (cut out of plugin.js the same way slices.mjs does) to the same renderer, and reads
// the button's visibility from the real paint expression in PetLiveBadge (`popout.style.display = …`).
// Bot pets are off here: their in-app DOM is not modelled and not under test.
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createWorld } from '../world.mjs'
import { load, PLUGIN_PATH, SliceError } from '../slices.mjs'


// Capabilities replies as the report's offline Broker.capabilities() calls returned them.
export const CAPS = {
  windowsOld: { desktopWindows: false, rendererHost: true, platform: 'win32', reason: 'Desktop pet windows are Linux-only for now' },
  windowsNew: { desktopWindows: false, rendererHost: true, platform: 'win32', reason: 'No Windows desktop helper in this build yet' },
  linux: { desktopWindows: true, rendererHost: true, platform: 'linux', reason: '' },
  linuxNoWayland: { desktopWindows: false, rendererHost: true, platform: 'linux', reason: 'Desktop pet windows need a Wayland layer-shell compositor' },
}

function cut(from, to = '\n') {
  const source = load().plugin
  const start = source.indexOf(from)
  if (start < 0) throw new SliceError(`t_f26e92db case: slice marker ${JSON.stringify(from)} not found in ${PLUGIN_PATH}`)
  const end = source.indexOf(to, start + from.length)
  if (end < 0) throw new SliceError(`t_f26e92db case: end marker ${JSON.stringify(to)} (after ${JSON.stringify(from)}) not found in ${PLUGIN_PATH}`)
  return source.slice(start, end)
}
export { cut as cutPlugin }

// The in-app pet's pop-out button visibility: the real paint expression, evaluated in the renderer.
const GATE = 'popout.style.display = '
export const popOutButtonShown = w => {
  const expression = cut(GATE).slice(GATE.length)
  return vm.runInContext('(' + expression + ')', w.renderer.scope) !== 'none'
}

// Every backend on `machine` answers /companion/capabilities with `reply` (the rest of its router is the fake broker).
export function setCapabilities(w, machine, reply) {
  for (const be of w.gateway.backends.values()) {
    if (be.machine !== machine) continue
    const broker = be.broker, handle = broker.handle
    broker.handle = (path, body) => path === '/companion/capabilities' && !broker.dead ? structuredClone(reply) : handle(path, body)
  }
}

// installInAppBots on the current renderer, after transport + hosted (plugin.js registers it in between;
// none of the three reads another's install-time state).
export function installInApp(w) {
  const r = w.renderer
  vm.runInContext([
    cut('const BOT_INAPP_POLL_MS = '), cut('const BOT_LINE_TTL_MS = '), cut('const KEY_BOT_POS = '), cut('const BOT_IMAGE = '),
    cut('const KEY_BOT_LINES = '), cut('const petBotsInApp = '),
    cut('function installInAppBots(', '\n// ── Hosted bot windows'),
    'globalThis.__installInApp = installInAppBots',
  ].join('\n'), r.scope, { filename: 'topology-inapp(' + PLUGIN_PATH + ')' })
  r.disposers.push(r.scope.__installInApp(r.ctx))
  return w
}

// A world whose window loads on `route` with the given capabilities on this machine (`local`) and on
// the remote gateway (`remote`), plugin loaded and settled, no pop-out.
export async function loaded(topology, { local, remote, route = null }) {
  const w = createWorld(topology)
  w.intent.bots = false
  if (route) w.switchRoute(route)
  setCapabilities(w, 'here', local)
  setCapabilities(w, w.topo.remote, remote)
  w.createRenderer()
  installInApp(w)
  await w.advance(1000)
  return w
}

const LOCAL = { connection: 'local', profile: 'default' }
const remoteRoute = w => ({ ...w.topo.window })

// Loaded on the remote route, then remote -> local -> remote: at every step the button follows the local broker.
async function followsLocal(topology, { local, remote, shown }) {
  const w = await loaded(topology, { local, remote })
  const say = where => `${where}: pop-out button ${shown ? 'hidden' : 'shown'} although the LOCAL broker says desktopWindows:${local.desktopWindows}` +
    ` (remote says ${remote.desktopWindows}; petCompanion.desktopWindows=${w.companion().desktopWindows}, hostWindows=${w.companion().hostWindows})`
  assert.equal(popOutButtonShown(w), shown, say('loaded on ' + w.topo.window.connection))
  w.switchRoute(LOCAL); await w.advance(1000)
  assert.equal(popOutButtonShown(w), shown, say('after remote -> local'))
  w.switchRoute(remoteRoute(w)); await w.advance(1000)
  assert.equal(popOutButtonShown(w), shown, say('after local -> remote'))
}

export default {
  card: 't_f26e92db',
  tests: [
    ...['remote-viewer', 'hosted-here'].map(topology => ({
      name: `T1 ${topology}: Windows window loaded on a remote Linux route: no pop-out button (local broker says no), across route changes`,
      run: () => followsLocal(topology, { local: CAPS.windowsOld, remote: CAPS.linux, shown: false }),
    })),
    // Control (passes today through hostWindows, installHostedBots' local probe; must survive the fix):
    // the mirror image, a remote route that cannot pop out while this machine can.
    {
      name: 'T1 control remote-viewer: loaded on a remote route that cannot pop out, while this machine can: the pop-out button shows, across route changes',
      run: () => followsLocal('remote-viewer', { local: CAPS.linux, remote: CAPS.linuxNoWayland, shown: true }),
    },
    {
      name: 'T1 remote-viewer: the local backend comes up after load: a route change re-probes it and the pop-out button shows',
      async run() {
        const w = createWorld('remote-viewer')
        w.intent.bots = false
        w.gateway.connections.local.state = 'down'  // a fresh app has not spawned its local backend yet
        setCapabilities(w, 'here', CAPS.linux)
        setCapabilities(w, w.topo.remote, CAPS.linuxNoWayland)
        w.createRenderer(); installInApp(w)
        await w.advance(1000)
        w.gateway.connections.local.state = 'up'
        w.switchRoute(LOCAL); await w.advance(1000)
        assert.equal(popOutButtonShown(w), true, 'after the route change the gate still reflects the load-time probe ' +
          `(petCompanion.desktopWindows=${w.companion().desktopWindows}, desktopReason=${JSON.stringify(w.companion().desktopReason)})`)
      },
    },
    // Review of 8aa05c3: a click after a stale probe re-asks the local backend; its fresh refusal must win
    // over an older hostWindows:true for both the button and the hosted pop-out path (the real click handler).
    {
      name: 'T1 remote-viewer: a stale click whose re-probe is refused: no pop-out intent, button hidden, reason kept',
      async run() {
        const w = await loaded('remote-viewer', { local: CAPS.linux, remote: CAPS.linux })
        assert.equal(w.companion().hostWindows, true, 'precondition: the local backend could host at load')
        assert.equal(popOutButtonShown(w), true, 'precondition: the button shows')
        await w.advance(31000)
        setCapabilities(w, 'here', CAPS.windowsNew)
        const handler = cut("popout.addEventListener('click', ").slice("popout.addEventListener('click', ".length).replace(/\)\s*$/, '')
        vm.runInContext('((popout) => (' + handler + '))({ disabled: false })({ stopPropagation() {} })', w.renderer.scope)
        await w.advance(300)
        const c = w.companion()
        assert.notEqual(c.wantPopOut, true, `the click recorded a pop-out intent after the local refusal (hostWindows=${c.hostWindows}, desktopWindows=${c.desktopWindows})`)
        assert.equal(c.hostWindows, false, 'the fresh local refusal must end hostWindows:true')
        assert.equal(popOutButtonShown(w), false, 'the pop-out button still shows after the local refusal')
        assert.equal(c.hostReason, CAPS.windowsNew.reason)
        assert.deepEqual(w.monitors.violations, [])
      },
    },
    // Control (today's behaviour, must survive the fix): loaded on the local route the local answer gates the button.
    ...[[CAPS.windowsOld, false], [CAPS.linux, true]].map(([local, shown]) => ({
      name: `T1 control hosted-here: loaded on the local route, local broker says desktopWindows:${local.desktopWindows} -> pop-out button ${shown ? 'shown' : 'hidden'}`,
      async run() {
        const w = await loaded('hosted-here', { local, remote: local.desktopWindows ? CAPS.linuxNoWayland : CAPS.linux, route: LOCAL })
        assert.equal(popOutButtonShown(w), shown)
        assert.equal(w.companion().desktopWindows, local.desktopWindows)
        assert.deepEqual(w.monitors.violations, [])
      },
    })),
  ],
}
