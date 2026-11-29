// t_3b96febb W3: a Windows PC whose chat runs on a remote Linux gateway pops the pet and the bot pets
// out as native windows on the WINDOWS screen, hosted by the Windows machine's own local backend,
// exactly as Linux -> Linux already works. Nothing may ever spawn on the gateway's display.
//
// The renderer side is platform-neutral: probeHostWindows() asks this machine's own backend through
// the app bridge (window.hermesDesktop.api, connectionId 'local'), and installHostedBots then claims a
// host:'renderer' lease there and launches through the same bridge. Here the LOCAL broker answers as a
// Windows backend with the W3 helper would ({desktopWindows:true, rendererHost:true, platform:'win32'})
// and the remote gateway answers desktopWindows:true (its own Linux screen, which is not the viewer's).
// Every lease call (claim, host/image, pulse, launch) must go through the bridge to local/default;
// no /companion/launch may ever go through ctx.rest or reach the remote machine's broker.
// Second variant: the local Windows backend says desktopWindows:false (reason R): no launch anywhere,
// bot pets stay in the app, the pop-out falls back to the hint.
//
// The real installInAppBots runs too (it does the load-time capability probe through ctx.rest that
// T1, t_f26e92db, is about), so the renderer is loaded the way plugin.js loads it. Exception: when the
// bot pets end up in the app (variant 2 with a bot roster) it is left out, because the harness does not
// model the in-app bot DOM (as in the T1 case); that variant asserts the placement instead.
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createWorld } from '../world.mjs'
import { installInApp } from './t_f26e92db-T1-capability-route.mjs'

export const CAPS = {
  windowsHost: { desktopWindows: true, rendererHost: true, platform: 'win32', reason: '' },
  windowsNoHelper: { desktopWindows: false, rendererHost: true, platform: 'win32', reason: 'No Windows desktop helper in this build yet' },
  linux: { desktopWindows: true, rendererHost: true, platform: 'linux', reason: '' },
}
const LEASE_OPS = ['claim', 'host/image', 'pulse', 'launch', 'release']
const KEY_BOT_PLACE = 'botPlacement.v1'

// Every backend on `machine` answers /companion/capabilities with `reply`, and records each request body
// it sees (the gateway's call log keeps the route and path only).
function stub(w, machine, reply) {
  const seen = []
  for (const be of w.gateway.backends.values()) {
    if (be.machine !== machine) continue
    const broker = be.broker, handle = broker.handle
    broker.handle = (path, body) => {
      seen.push({ backend: be.key, op: path.replace(/^\/companion\//, ''), body: structuredClone(body ?? {}) })
      return path === '/companion/capabilities' && !broker.dead ? structuredClone(reply) : handle(path, body)
    }
  }
  return seen
}

const op = call => call.path.replace(/^(\/api\/plugins\/talk-desktop)?\/companion\//, '')
const lease = w => w.gateway.calls.filter(c => LEASE_OPS.includes(op(c)))
const show = calls => calls.map(c => `${c.via.replace(/:\d+$/, '')} ${c.route} ${op(c)}`).join(', ') || '(none)'

// The Windows window loads on the remote route (the topology's window), the user picks Desktop
// windows for bot pets (remote-viewer has the bot profile 'alpha'), then pops the pet out.
async function windowsViewer(topology, local, { inApp = true } = {}) {
  const w = createWorld(topology)
  const here = stub(w, 'here', local), there = stub(w, w.topo.remote, CAPS.linux)
  if (w.topo.bots.length) w.storage.set(KEY_BOT_PLACE, 'desktop')
  w.createRenderer()
  if (inApp) installInApp(w)
  await w.advance(1000)
  await w.popOut()
  await w.advance(5000)
  return { w, here, there, placement: vm.runInContext('petBotPlacement()', w.renderer.scope) }
}

function nothingOnTheGateway(w, there) {
  const remoteLaunch = w.gateway.calls.filter(c => op(c) === 'launch' && (c.via.startsWith('rest') || c.route !== 'local/default'))
  assert.deepEqual(remoteLaunch.map(c => `${c.via} ${c.route}`), [], 'a /companion/launch went through ctx.rest or to a non-local route')
  assert.deepEqual(there.filter(s => s.op === 'launch' || s.op === 'claim').map(s => `${s.backend} ${s.op}`), [],
    'the remote gateway\'s broker saw a lease or launch request (its display is not the viewer\'s screen)')
  assert.equal(w.helpers.filter(h => h.install.machine !== 'here').length, 0, 'a helper window spawned on the gateway machine')
}

export default {
  card: 't_3b96febb',
  tests: [
    ...['remote-viewer', 'hosted-here'].map(topology => ({
      name: `W3 ${topology}: Windows window on a remote Linux route, local win32 broker can host: pet${topology === 'remote-viewer' ? ' and bot pets' : ''} pop out through the local bridge only`,
      async run() {
        const { w, here, there, placement } = await windowsViewer(topology, CAPS.windowsHost)
        const calls = lease(w)
        assert.equal(w.companion().hostWindows, true, `hostWindows stays false although the local broker says ${JSON.stringify(CAPS.windowsHost)}`)
        assert.ok(calls.some(c => op(c) === 'claim') && calls.some(c => op(c) === 'launch'), `no claim + launch was sent; lease calls: ${show(calls)}`)
        assert.deepEqual(calls.filter(c => !c.via.startsWith('bridge') || c.route !== 'local/default').map(c => `${c.via} ${c.route} ${op(c)}`), [],
          'every lease call goes through the app bridge to local/default')
        const claims = here.filter(s => s.op === 'claim')
        assert.ok(claims.length > 0 && claims.every(s => s.body.host === 'renderer' && s.body.connection === w.topo.window.connection),
          `claims on the local broker are host:'renderer' for ${w.topo.window.connection}: ${JSON.stringify(claims.map(s => s.body))}`)
        assert.equal(w.ownerBroker().owner?.host, 'renderer')
        nothingOnTheGateway(w, there)
        assert.equal(w.petShown(), true, 'the pet window is up on this (Windows) machine')
        if (w.topo.bots.length) {
          assert.equal(placement, 'desktop', 'bot pets placed on the desktop')
          assert.equal(w.botWindows(), true, 'the bot pets are in the local helper\'s windows')
        }
        assert.deepEqual(w.monitors.violations, [])
      },
    })),
    ...['remote-viewer', 'hosted-here'].map(topology => ({
      name: `W3 ${topology}: local win32 broker says desktopWindows:false (reason R): no launch anywhere, bot pets stay in the app`,
      async run() {
        const { w, there, placement } = await windowsViewer(topology, CAPS.windowsNoHelper, { inApp: topology !== 'remote-viewer' })
        assert.equal(w.companion().hostWindows, false)
        assert.equal(w.companion().hostReason, CAPS.windowsNoHelper.reason, 'the local reason R is kept for the panel')
        const launches = w.gateway.calls.filter(c => op(c) === 'launch')
        assert.deepEqual(launches.map(c => `${c.via} ${c.route}`), [], 'no /companion/launch on any route')
        nothingOnTheGateway(w, there)
        assert.equal(w.helpers.length, 0, 'no helper window anywhere')
        if (w.topo.bots.length) assert.equal(placement, 'inapp', 'bot pets stay in the app')
        assert.deepEqual(w.monitors.violations, [])
      },
    })),
  ],
}
