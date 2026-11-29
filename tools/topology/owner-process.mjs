// Cross-process owner for the topology harness (H2): the REAL installHostedBots pump, real timers,
// in its own node process, talking over HTTP to the REAL dashboard/companion_broker.py router that
// tests/test_topology_crossprocess.py serves on 127.0.0.1 ($BROKER_URL). Same approach as
// tools/popout-close-e2e.mjs: the hosted slice is cut out of desktop/plugin.js and run in vm; only
// the remote chat's own backend (ctx.rest: sheet, bot feed) is faked in-process.
// Not a node --test file: the pytest leg starts it, kills it (dead owner, reload) and reads its
// stdout, one JSON snapshot per line whenever what the owner did or shows changes.
//   BROKER_URL  the broker router (required)       RUN_MS      lifetime (default 60000)
//   BOTS        comma list of bot pets ('' = none)  POLL_MS     HOST_POLL_MS (default 100)
//   FETCH_MS    HOST_FETCH_MS and the bridge timeout (default 2000)
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(process.env.TALK_TEST_PLUGIN || new URL('../../desktop/plugin.js', import.meta.url), 'utf8')
const startMarker = 'function installHostedBots(', endMarker = '\n// ── Contribution registration'
const start = source.indexOf(startMarker)
if (start < 0) throw new Error(`topology owner-process: slice marker ${JSON.stringify(startMarker)} not found`)
const end = source.indexOf(endMarker, start)
if (end < 0) throw new Error(`topology owner-process: end marker ${JSON.stringify(endMarker)} not found`)
const hosted = source.slice(start, end)

const url = process.env.BROKER_URL
if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('BROKER_URL must be http://127.0.0.1:<port>')
const runMs = Number(process.env.RUN_MS || 60000), pollMs = Number(process.env.POLL_MS || 100), fetchMs = Number(process.env.FETCH_MS || 2000)
const bots = String(process.env.BOTS || '').split(',').filter(Boolean)

const calls = [], errors = []
// The app bridge to THIS machine's backend (connectionId 'local'): real HTTP, Hermes-like errors.
const petHostBridge = async (path, body, timeoutMs = fetchMs) => {
  calls.push(path)
  let response
  try {
    response = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    errors.push(path + ' ' + (error?.cause?.code || error?.name || 'network'))
    throw new Error(`Error invoking remote method 'hermes:api': Error: ${error?.cause?.code || error?.message || error}`)
  }
  const text = await response.text()
  if (!response.ok) { errors.push(path + ' ' + response.status); throw new Error(`Error invoking remote method 'hermes:api': Error: ${response.status}: ${text}`) }
  return JSON.parse(text)
}
// The remote chat's own backend (ctx.rest on the window's active route).
const remote = {
  '/companion/pet-sprite': () => ({ spriteId: 'a'.repeat(64), sprite: 'data:image/webp;base64,AAAA', slug: 'pet' }),
  '/companion/bots': body => ({ bots: Object.fromEntries((body?.bots || []).map(name => [name, {}])) }),
  '/companion/capabilities': () => ({ desktopWindows: true, rendererHost: true }),
}
const storage = new Map()
const listeners = {}
const window = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn) }, removeEventListener: (type, fn) => { listeners[type] = (listeners[type] || []).filter(f => f !== fn) },
  dispatchEvent: event => { for (const fn of [...(listeners[event.type] || [])]) fn(event); snapshot() },
}
const companion = { hostWindows: true, wantPopOut: true }
const atom = value => ({ get: () => value })
const scope = vm.createContext({
  window, host: { state: { connectionId: atom('remote-a'), profile: atom('default') } },
  ctx: {
    storage: { get: key => storage.get(key) ?? null, set: (key, value) => { storage.set(key, String(value)) } },
    rest: async (path, options = {}) => { if (!remote[path]) throw new Error('404: Not Found'); return remote[path](options.body) },
  },
  petCompanion: companion, petAtomGet: a => a?.get?.(), petProfileKey: v => String(v ?? '') || 'default',
  petHostBridge, probeHostWindows: () => Promise.resolve(true),
  petBotConnection: () => 'remote-a', petBotPlacement: () => 'desktop', petSizes: { pet: 100, bots: 100 }, petBotReset: 0,
  botTracker: { enabled: () => bots.length > 0, bots: () => bots.map(id => ({ id, label: id, status: '', chat: true })), showing: id => bots.includes(id), openChat: async () => {}, dismiss() {} },
  liveController: { snapshot: () => ({ lifecycle: 'idle', status: '', bands: [], capabilities: ['chat', 'bots'], muted: false }), action: async () => {} },
  HOST_POLL_MS: pollMs, HOST_FETCH_MS: fetchMs, CustomEvent: class { constructor(type) { this.type = type } },
  setTimeout, clearTimeout,
})

const count = path => calls.filter(p => p === path).length
let last = ''
// One line per change. `reasons` are what the user could read: the panel's error line (petCompanion.error).
const reasons = []
function snapshot(final = false) {
  const error = String(companion.error || '')
  if (error && reasons.at(-1) !== error) reasons.push(error)
  let trace = []
  try { trace = JSON.parse(storage.get('hostTrace.v1') || '[]').map(entry => entry.ev) } catch {}
  const line = JSON.stringify({ pid: process.pid, claims: count('/companion/claim'), launches: count('/companion/launch'), releases: count('/companion/release'),
    pulses: count('/companion/pulse'), open: companion.open === true, wantPopOut: companion.wantPopOut === true, userClosed: companion.userClosed === true,
    error, reasons, errors: [...new Set(errors)], trace: trace.slice(-12), final })
  if (line !== last) { last = line; process.stdout.write(line + '\n') }
}
const ticker = setInterval(snapshot, 25)
vm.runInContext(hosted + '\nglobalThis.dispose = installHostedBots(ctx)', scope)
const stop = async () => { clearInterval(ticker); try { scope.dispose() } catch {}; await new Promise(resolve => setTimeout(resolve, 200)); snapshot(true); process.exit(0) }
process.on('SIGTERM', stop)
setTimeout(stop, runMs)
