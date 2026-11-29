// End-to-end owner reconciliation after a pop-out close: the real installHostedBots pump (real
// timers) talks over HTTP to the real dashboard/companion_broker.py router, which tests/
// test_popout_close.py serves at $BROKER_URL with a fake helper. Prints what the owner did as JSON.
// Not a node --test file: run by test_popout_close.py (it owns the broker and the fake helper).
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(process.env.TALK_TEST_PLUGIN || new URL('../desktop/plugin.js', import.meta.url), 'utf8')
const start = source.indexOf('function installHostedBots(')
const hosted = source.slice(start, source.indexOf('\n// ── Contribution registration', start))
if (start < 0 || hosted.length < 1000) throw new Error('installHostedBots not found')
const url = process.env.BROKER_URL, runMs = Number(process.env.RUN_MS || 6000)
const calls = [], errors = []
// Lease calls reach the real broker; the remote chat's own backend (sheet, capabilities) is faked.
const remote = {
  '/companion/pet-sprite': () => ({ spriteId: 'a'.repeat(64), sprite: 'data:image/webp;base64,AAAA', slug: 'pet' }),
  '/companion/capabilities': () => ({ desktopWindows: true, rendererHost: true }),
}
const petHostBridge = async (path, body) => {
  calls.push(path)
  if (remote[path]) return remote[path](body)
  const response = await fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const text = await response.text()
  if (!response.ok) { errors.push(path + ' ' + response.status); throw new Error(response.status + ': ' + text) }
  return JSON.parse(text)
}
const listeners = {}
const window = {
  addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn) }, removeEventListener() {},
  dispatchEvent: event => { for (const fn of listeners[event.type] || []) fn(event) },
}
const companion = { hostWindows: true, wantPopOut: true }
const atom = value => ({ get: () => value })
const scope = vm.createContext({
  window, host: { state: { connectionId: atom('remote-a'), profile: atom('default') } },
  ctx: { storage: { get: () => null, set() {} }, rest: async () => ({ bots: {} }) },
  petCompanion: companion, petAtomGet: a => a?.get?.(), petProfileKey: v => String(v ?? '') || 'default',
  petHostBridge, probeHostWindows: () => Promise.resolve(true),
  petBotConnection: () => 'remote-a', petBotPlacement: () => 'desktop', petSizes: { pet: 100, bots: 100 }, petBotReset: 0,
  botTracker: { enabled: () => true, bots: () => [], showing: () => false },
  liveController: { snapshot: () => ({ lifecycle: 'idle', status: '', bands: [], capabilities: ['chat', 'bots'], muted: false }), action: async () => {} },
  HOST_POLL_MS: 100, HOST_FETCH_MS: 2000, CustomEvent: class { constructor(type) { this.type = type } },
  setTimeout, clearTimeout,
})
vm.runInContext(hosted + '\nglobalThis.dispose = installHostedBots(ctx)', scope)
await new Promise(resolve => setTimeout(resolve, runMs))
try { scope.dispose() } catch {}
const count = path => calls.filter(p => p === path).length
console.log(JSON.stringify({ claims: count('/companion/claim'), launches: count('/companion/launch'),
  userClosed: companion.userClosed === true, wantPopOut: companion.wantPopOut, open: companion.open === true, errors: [...new Set(errors)] }))
process.exit(0)
