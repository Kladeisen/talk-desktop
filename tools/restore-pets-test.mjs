// Restore pets: the teardown record (teardown.v1), its reason line and the Restore pets button in the
// status-bar Pets & voice panel. Real plugin.js (PetsPanel, local transport, hosted pump) on jsdom + React,
// against a fake local backend (ctx.rest) and a hostBridge stub for this machine's backend. No network.
// Run with: TALK_TEST_DEPS=/path/to/isolated/node_modules node --test tools/restore-pets-test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { test } from 'node:test'
const require = createRequire(`${process.env.TALK_TEST_DEPS}/../package.json`)
const { JSDOM } = require('jsdom')
const boot = new JSDOM('')
Object.assign(globalThis, { window: boot.window, document: boot.window.document })
const React = require('react')
const { jsx } = require('react/jsx-runtime')
const { createRoot } = require('react-dom/client')
const source = readFileSync(process.env.TALK_TEST_PLUGIN || new URL('../desktop/plugin.js', import.meta.url), 'utf8')
const wait = ms => new Promise(r => setTimeout(r, ms))
const OWNER_401 = "Error invoking remote method 'hermes:api': Error: 401: {\"detail\":\"Owner unavailable\"}"
const RUNTIME_503 = "Error invoking remote method 'hermes:api': Error: 503: {\"detail\":\"Missing native runtime: python-gobject, gtk3, webkit2gtk-4.1, gtk-layer-shell\"}"

// The local backend as ctx.rest reaches it: one lease, 401 for a token it does not hold.
function localBroker() {
  const b = { owner: null, helper: false, issued: 0, claimFail: null, launchFail: null, launchReply: { running: true, ready: true }, pulseFail: null, lastTeardown: null, userClose: false }
  b.auth = body => { if (!b.owner || body.token !== b.owner.token) throw Error(OWNER_401) }
  return b
}
// This machine's backend through the app bridge (hosted windows, capabilities probe).
// control.claimGate / control.launchGate: a promise the claim / launch waits for (late-answer tests).
function hostBridge(log, { hostWindows = true, reason = '', lastTeardown = null, hang = false, claimFail = null, launchReply = { running: true, ready: true }, launchFail = null, control = {} } = {}) {
  let owner = null, n = 0
  return async request => {
    if (control.dropOwner) { control.dropOwner = false; owner = null }  // a restarted backend / stale lease
    if (request.path.endsWith('/companion/claim') && control.claimGate) await control.claimGate
    if (request.path.endsWith('/companion/launch') && control.launchGate) await control.launchGate
    log.push({ path: request.path, body: request.body })
    if (request.path.endsWith('/companion/capabilities')) {
      if (hang) return new Promise(() => {})
      return { desktopWindows: hostWindows, rendererHost: true, platform: 'linux', reason: hostWindows ? '' : reason, ...(lastTeardown ? { lastTeardown } : {}) }
    }
    // control.claimFail (when set, also to null) overrides claimFail: a refusal that ends mid-test.
    if (request.path.endsWith('/companion/claim')) { const fail = control.claimFail !== undefined ? control.claimFail : claimFail; if (fail) throw Error(fail); owner = { token: 'h' + ++n, generation: 'hg' + n }; return { ...owner } }
    const auth = () => { if (!owner || request.body?.token !== owner.token) throw Error(OWNER_401) }
    if (request.path.endsWith('/companion/pulse')) { auth(); return { generation: owner.generation, commands: [], helper: true } }
    if (request.path.endsWith('/companion/launch')) { auth(); if (launchFail) throw Error(launchFail); return launchReply }
    if (request.path.endsWith('/companion/release')) { owner = null; return { released: true } }
    if (request.path.endsWith('/companion/host/image')) return { ok: true }
    if (request.path.endsWith('/companion/pet-sprite')) return { slug: 'pippa', spriteId: 'c'.repeat(64), sprite: 'data:image/webp;base64,UElQUA==' }
    return {}
  }
}

async function setup({ connection = 'local', profile = 'default', storage = new Map(), broker = localBroker(), bridge = null, log = [], focused = { connectionId: 'local', profile: 'default' }, clock = { skew: 0 } } = {}) {
  const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'https://hermes.test', pretendToBeVisual: true })
  const w = dom.window
  Object.assign(globalThis, { window: w, document: w.document, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(w.navigator, 'mediaDevices', { value: { enumerateDevices: async () => [], getUserMedia: async () => { throw Error('No capture allowed') } } })
  w.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, drawImage() {} })
  const atom = initial => { let value = initial; const listeners = new Set(); return { get: () => value, set: next => { value = next; for (const fn of listeners) fn(next) }, listen: fn => { listeners.add(fn); return () => listeners.delete(fn) } } }
  const state = { focusedSessionId: atom(''), focusedStoredSessionId: atom(''), focusedSessionProfile: atom(''), focusedSessionOwner: atom(focused), busyBySession: atom({}), connectionId: atom(connection), profile: atom(profile) }
  w.hermesDesktop = { api: bridge || hostBridge(log) }
  const notes = []
  const host = { state, openSession: async () => {}, onEvent: () => () => {}, notify: note => notes.push(note),
    request: async method => {
      if (method === 'pet.info.meta') return { enabled: true, scale: 0.33 }
      if (method === 'profiles.list') return { profiles: [{ name: 'alpha', display_name: 'Alpha', canonical_session: { id: 'chat-a' } }, { name: 'beta', display_name: 'Beta', canonical_session: { id: 'chat-b' } }] }
      return {}
    } }
  const calls = []
  const rest = async (path, options = {}) => {
    const body = options.body || {}
    calls.push({ path, body })
    if (path === '/companion/capabilities') return { desktopWindows: true, rendererHost: true, platform: 'linux', reason: '', ...(broker.lastTeardown ? { lastTeardown: broker.lastTeardown } : {}) }
    if (path === '/companion/claim') {
      const gate = broker.claimGate  // read once: a test may hand out one gate per claim
      if (gate) await gate
      if (broker.claimFail) throw Error(broker.claimFail)
      if (broker.owner) throw Error("Error invoking remote method 'hermes:api': Error: 409: {\"detail\":\"Companion already has an owner\"}")
      broker.owner = { token: 't' + ++broker.issued, generation: 'g' + broker.issued }
      return { ...broker.owner }
    }
    if (path === '/companion/pulse') {
      if (broker.pulseFail) throw Error(broker.pulseFail)
      broker.auth(body)
      return { generation: broker.owner.generation, commands: [], helper: broker.helper, ...(broker.userClose ? { userClosed: true } : {}) }
    }
    if (path === '/companion/launch') {
      broker.auth(body)
      if (broker.launchFail) throw Error(broker.launchFail)
      if (broker.launchReply.running === true) broker.helper = true
      return broker.launchReply
    }
    if (path === '/companion/release') { broker.auth(body); broker.owner = null; broker.helper = false; return { released: true } }
    if (path === '/companion/bots') return { bots: Object.fromEntries(body.bots.map(name => [name, {}])) }
    if (path === '/hermeslive/status') return { ok: true, available: false, reason: '' }
    if (/session/.test(path)) throw Error('settings must never start a voice session')
    return {}
  }
  const PopoverContext = React.createContext(null), SelectContext = React.createContext(null)
  const passthrough = ({ children }) => jsx('div', { children })
  const sdk = { host, useValue: x => x?.get ? React.useSyncExternalStore(x.listen, x.get) : x,
    Dialog: ({ open, onOpenChange, children }) => jsx(PopoverContext.Provider, { value: { open, onOpenChange }, children }),
    DialogTitle: ({ children }) => jsx('h2', { children }),
    DialogContent: ({ children, ...props }) => React.useContext(PopoverContext).open ? require('react-dom').createPortal(jsx('section', { role: 'dialog', ...props, children }), w.document.body) : null,
    Popover: ({ open, onOpenChange, children }) => jsx(PopoverContext.Provider, { value: { open, onOpenChange }, children }),
    PopoverContent: ({ children, ...props }) => React.useContext(PopoverContext).open ? require('react-dom').createPortal(jsx('div', { 'data-test-popover': '', ...props, children }), w.document.body) : null,
    PopoverTrigger: ({ children }) => { const s = React.useContext(PopoverContext); return React.cloneElement(children, { 'aria-expanded': s.open, onClick: () => s.onOpenChange(!s.open) }) },
    Select: ({ value, onValueChange, children }) => jsx(SelectContext.Provider, { value: { value, onValueChange }, children: jsx('div', { 'data-select-value': value, children }) }),
    SelectItem: ({ value, disabled, children }) => { const s = React.useContext(SelectContext); return jsx('button', { 'data-select-item': value, disabled, onClick: () => s.onValueChange(value), children }) },
    SelectContent: passthrough, SelectTrigger: ({ children, ...props }) => jsx('div', { ...props, children }), SelectValue: () => null,
    Switch: ({ checked, onCheckedChange, ...props }) => jsx('button', { ...props, role: 'switch', 'aria-checked': checked, onClick: () => onCheckedChange(!checked) }),
    Button: ({ children, onClick, disabled }) => jsx('button', { onClick, disabled, children }) }
  class ClockDate extends Date { constructor(...args) { super(...(args.length ? args : [Date.now() + clock.skew])) } static now() { return Date.now() + clock.skew } }
  const context = vm.createContext({ window: w, document: w.document, navigator: w.navigator, MutationObserver: w.MutationObserver, CustomEvent: w.CustomEvent, MouseEvent: w.MouseEvent, Image: w.Image, Event: w.Event, jsx, jsxs: jsx, sdk,
    useState: React.useState, useEffect: React.useEffect, useRef: React.useRef, Date: ClockDate,
    requestAnimationFrame: w.requestAnimationFrame.bind(w), cancelAnimationFrame: w.cancelAnimationFrame.bind(w), performance: w.performance,
    setInterval, clearInterval, setTimeout, clearTimeout, console })
  vm.runInContext(source.replace(/^import .*\n/gm, '').replace('export default {', 'globalThis.plugin = {').replace(/^export (?=(?:async )?function |const |let |class )/gm, ''), context)
  const contributions = [], disposers = []
  const ctx = { onDispose: fn => disposers.push(fn), register: c => contributions.push(c), storage: { get: k => storage.get(k), set: (k, v) => storage.set(k, v) }, rest, pet: { say: () => () => {}, clear: () => {} } }
  context.plugin.register(ctx)
  const root = createRoot(w.document.getElementById('root'))
  const panel = contributions.find(c => c.id === 'pets-panel')
  await React.act(async () => root.render(panel.render()))
  const flush = async (fn, ms = 0) => React.act(async () => { await fn?.(); await wait(ms) })
  const run = code => vm.runInContext(code, context)
  const $ = selector => w.document.querySelector(selector)
  await flush(null, 20)
  return { w, run, $, flush, storage, broker, calls, log, state, notes, clock, contributions,
    record: () => { const raw = storage.get('teardown.v1'); return raw ? JSON.parse(raw) : null },
    button: text => [...w.document.querySelectorAll('button')].find(b => b.textContent === text),
    restoreButton: () => [...w.document.querySelectorAll('[data-talk-restore] button')][0] || null,
    line: () => $('[data-talk-teardown]')?.textContent || '',
    alert: () => $('[data-talk-restore-error]')?.textContent || '',
    open: () => flush(() => $('[data-talk-pets]').click(), 20),
    botsOn: () => flush(async () => { run('botTracker.setEnabled(true)'); await run('petCompanion.syncBots()') }, 60),
    claims: () => calls.filter(c => c.path === '/companion/claim').length,
    cleanup: async () => { await React.act(async () => { root.unmount(); disposers.splice(0).forEach(fn => fn()) }); w.close() } }
}
const hhmm = at => { const d = new Date(at * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') }
const routeRecord = (extra = {}) => JSON.stringify({ at: 1795935660, reason: 'route', detail: 'remote-screen', wantPopOut: true, botsEnabled: true, placement: 'auto', bots: ['alpha', 'beta'], ...extra })

test('happy path: a route switch saves the pre-teardown pets; Restore pets claims, launches and puts them all back', async () => {
  const storage = new Map(), broker = localBroker()
  let h = await setup({ storage, broker })
  try {
    await h.botsOn()
    await h.flush(() => h.run('petCompanion.toggle()'), 60)
    assert.equal(h.run('petCompanion.open'), true, 'Pippa is popped out')
    assert.equal(h.record(), null, 'nothing recorded while the pets are up')
    // Hermes switches profile (a fresh bot chat): the next pulse sees the route gone.
    await h.flush(() => h.state.profile.set('remote-screen'), 500)
    assert.equal(h.run('petCompanion.open'), false)
    const record = h.record()
    assert.equal(record.reason, 'route')
    assert.equal(record.detail, 'remote-screen')
    assert.deepEqual([record.wantPopOut, record.botsEnabled, record.placement, record.bots], [true, true, 'auto', ['alpha', 'beta']], 'the state BEFORE the teardown')
  } finally { await h.cleanup() }
  // A reload on the owner route: bot switches are off again, the record survives in storage.
  broker.owner = null; broker.helper = false
  h = await setup({ storage, broker })
  try {
    assert.equal(h.run('botTracker.enabled()'), false, 'a reload turned the bot switch off')
    await h.open()
    assert.match(h.line(), /^Closed when Hermes switched to remote-screen \(\d\d:\d\d\)$/)
    assert.doesNotMatch(h.line(), /crash|error/i)
    const button = h.restoreButton()
    assert.equal(button.textContent, 'Restore')
    assert.equal(button.getAttribute('aria-label'), 'Restore pets', 'the short header action keeps its full accessible name')
    assert.equal(button.disabled, false)
    const claimsBefore = h.claims()
    let letClaim
    broker.claimGate = new Promise(resolve => { letClaim = resolve })
    await h.flush(() => button.click(), 20)
    assert.equal(h.restoreButton().textContent, 'Restoring\u2026', 'the click shows progress at once')
    assert.equal(h.restoreButton().disabled, true)
    assert.equal(h.run('petCompanion.open'), false, 'intent alone never hides the in-app pet')
    broker.claimGate = null; letClaim()
    await h.flush(null, 150)
    assert.equal(h.claims(), claimsBefore + 1, 'one fresh claim')
    assert.ok(h.calls.some(c => c.path === '/companion/launch'))
    assert.equal(h.run('petCompanion.open'), true, 'open only after launch answered running:true')
    assert.equal(h.run('botTracker.enabled()'), true, 'the bot switch is restored from the record')
    assert.equal(h.run('petBotsOnDesktop()'), true)
    assert.equal(h.record(), null, 'record cleared')
    assert.equal(h.line(), '', 'reason line cleared')
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})

test('claim refused (401 Owner unavailable): button re-enabled, server reason shown, in-app pet stays, record kept', async () => {
  const storage = new Map([['teardown.v1', routeRecord()]]), broker = localBroker()
  broker.claimFail = OWNER_401
  const h = await setup({ storage, broker })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 150)
    assert.equal(h.restoreButton().textContent, 'Restore')
    assert.equal(h.restoreButton().disabled, false, 'the button can be tried again')
    assert.equal(h.alert(), 'Owner unavailable (401)')
    assert.equal(h.run('petCompanion.open'), false, 'the in-app pet is not hidden')
    assert.equal(h.run('petCompanion.helper'), false)
    assert.ok(!h.calls.some(c => c.path === '/companion/launch'), 'no launch without a lease')
    assert.equal(h.record().reason, 'route', 'the record is kept for the next try')
    assert.match(h.line(), /remote-screen/)
  } finally { await h.cleanup() }
})

test('no connection resolved: no claim is attempted and the message says what to do', async () => {
  const storage = new Map([['teardown.v1', routeRecord()]])
  const h = await setup({ storage, connection: '' })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 100)
    assert.equal(h.claims(), 0)
    assert.ok(!h.log.some(c => c.path.endsWith('/companion/claim')), 'no host claim either')
    assert.match(h.alert(), /No Hermes connection is selected yet/)
    assert.equal(h.restoreButton().disabled, false)
    assert.equal(h.run('petCompanion.open'), false)
    assert.ok(h.record(), 'record kept')
  } finally { await h.cleanup() }
})

test('a remote chat whose machine cannot host windows: no button, the capabilities reason instead, no claim', async () => {
  const log = [], storage = new Map([['teardown.v1', routeRecord()]])
  const h = await setup({ connection: 'remote-host', storage, log, bridge: hostBridge(log, { hostWindows: false, reason: 'Desktop pet windows need a Wayland layer-shell compositor' }) })
  try {
    await h.open()
    assert.equal(h.restoreButton(), null, 'Restore pets is hidden')
    assert.equal(h.$('[data-talk-restore-reason]').textContent, 'Desktop pet windows need a Wayland layer-shell compositor')
    await h.flush(() => h.contributions.find(c => c.id === 'pet-pop-out').data.run(), 100)
    assert.ok(!log.some(c => c.path.endsWith('/companion/claim')), 'nothing claims a host lease')
    assert.equal(h.claims(), 0)
  } finally { await h.cleanup() }
})

test('hostWindows not known yet: the button is disabled and says Checking\u2026', async () => {
  const log = []
  const h = await setup({ storage: new Map([['teardown.v1', routeRecord()]]), log, bridge: hostBridge(log, { hang: true }) })
  try {
    await h.open()
    assert.equal(h.run('petCompanion.hostWindows'), undefined)
    assert.equal(h.restoreButton().textContent, 'Checking\u2026')
    assert.equal(h.restoreButton().disabled, true)
    assert.equal(h.claims(), 0)
  } finally { await h.cleanup() }
})

for (const [label, change, expected] of [
  ['launch answers running:false', b => { b.launchReply = { running: false } }, /did not start/],
  ['launch fails with 503 missing runtime', b => { b.launchFail = RUNTIME_503 }, /^Missing native runtime: .* \(503\)$/],
]) {
  test(`local route, ${label}: open stays false, reason shown, record kept`, async () => {
    const broker = localBroker(); change(broker)
    const h = await setup({ storage: new Map([['teardown.v1', routeRecord()]]), broker })
    try {
      await h.open()
      await h.flush(() => h.restoreButton().click(), 150)
      assert.equal(h.run('petCompanion.open'), false)
      assert.match(h.alert(), expected)
      assert.ok(h.alert().length <= 120)
      assert.equal(h.restoreButton().disabled, false)
      assert.ok(h.record(), 'record kept')
    } finally { await h.cleanup() }
  })
}

test('a claim that never answers times out: the button comes back with a message and the pet stays in-app', async () => {
  const broker = localBroker()
  broker.claimGate = new Promise(() => {})
  const h = await setup({ storage: new Map([['teardown.v1', routeRecord()]]), broker })
  try {
    h.run('PET_RESTORE_MS = 80')
    await h.open()
    await h.flush(() => h.restoreButton().click(), 200)
    assert.match(h.alert(), /timed out/)
    assert.equal(h.restoreButton().disabled, false)
    assert.equal(h.run('petCompanion.open'), false)
    assert.ok(h.record())
  } finally { await h.cleanup() }
})

test('remote chat: Restore pets goes through the hosted claim and launch; running:false keeps the pet in-app', async () => {
  const log = []
  const h = await setup({ connection: 'remote-host', storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), log, bridge: hostBridge(log, { launchReply: { running: false } }) })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 200)
    assert.ok(log.some(c => c.path.endsWith('/companion/claim') && c.body.host === 'renderer'), 'the hosted claim path')
    assert.ok(log.some(c => c.path.endsWith('/companion/launch')))
    assert.equal(h.run('petCompanion.open'), false, 'no window, no hidden pet')
    assert.match(h.alert(), /did not start/)
    assert.ok(h.record())
    assert.equal(h.claims(), 0, 'the remote chat backend is never asked for a local lease')
  } finally { await h.cleanup() }
})

test('remote chat happy path: hosted claim, launch running:true, then open, and the record is cleared', async () => {
  const log = []
  const h = await setup({ connection: 'remote-host', storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), log, bridge: hostBridge(log) })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 250)
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.record(), null)
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})

test('a remote chat whose hosted claim is refused (409) reports it and keeps the record', async () => {
  const log = []
  const h = await setup({ connection: 'remote-host', storage: new Map([['teardown.v1', routeRecord()]]), log,
    bridge: hostBridge(log, { claimFail: "Error invoking remote method 'hermes:api': Error: 409: {\"detail\":\"Companion already has an owner\"}" }) })
  try {
    // A 409 from an owner that is going away is asked again until a second before the restore's own
    // timeout (t_ab8ab88a); one that persists is reported then. 1.5 s leaves room for one retry.
    h.run('PET_RESTORE_MS = 1500')
    await h.open()
    await h.flush(() => h.restoreButton().click(), 1300)
    assert.ok(log.filter(c => c.path.endsWith('/companion/claim')).length >= 2, 'the refused claim was asked again')
    assert.equal(h.alert(), 'Companion already has an owner (409)')
    assert.equal(h.run('petCompanion.open'), false)
    assert.ok(h.record())
  } finally { await h.cleanup() }
})

test('a hosted pop-out torn down by a switch to the local backend saves a route record first', async () => {
  const log = []
  const h = await setup({ connection: 'remote-host', log, bridge: hostBridge(log) })
  try {
    await h.flush(() => h.contributions.find(c => c.id === 'pet-pop-out').data.run(), 250)
    assert.equal(h.run('petCompanion.open'), true)
    await h.flush(() => { h.state.connectionId.set('local'); h.w.dispatchEvent(new h.w.CustomEvent('talk-desktop:state')) }, 100)
    const record = h.record()
    assert.equal(record?.reason, 'route')
    assert.equal(record.detail, 'default')
    assert.equal(record.wantPopOut, true, 'recorded before standDown dropped the intent')
  } finally { await h.cleanup() }
})

test('user close clears the record and writes none (palette hide, then the window X)', async () => {
  const broker = localBroker()
  const h = await setup({ storage: new Map([['teardown.v1', routeRecord()]]), broker })
  try {
    await h.open()
    assert.ok(h.line())
    await h.flush(() => h.run('petCompanion.toggle()'), 100)  // explicit pop-out: the pets are up
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.record(), null, 'a successful launch clears it')
    h.storage.set('teardown.v1', routeRecord())
    await h.flush(() => h.contributions.find(c => c.id === 'pet-pop-in').data.run(), 100)
    assert.equal(h.run('petCompanion.open'), false)
    assert.equal(h.record(), null, 'palette hide clears it')
    await h.flush(null, 400)
    assert.equal(h.record(), null, 'and nothing is written afterwards')
    // The window's own X: the broker reports userClosed on the next pulse.
    await h.flush(() => h.run('petCompanion.toggle()'), 100)
    h.storage.set('teardown.v1', routeRecord())
    broker.userClose = true
    await h.flush(null, 400)
    assert.equal(h.run('petCompanion.open'), false)
    assert.equal(h.record(), null, 'the X clears it too')
    assert.equal(h.line(), '')
  } finally { await h.cleanup() }
})

test('a lease that stops answering on the same route is recorded; the broker tells a dead helper apart', async () => {
  for (const [brokerSays, reason, text] of [[null, 'lease-expired', /^Closed after the pop-out lost its connection \(\d\d:\d\d\)$/], ['helper-exited', 'helper-exited', /^Pop-out helper exited \(\d\d:\d\d\)$/]]) {
    const broker = localBroker(), clock = { skew: 0 }
    const h = await setup({ broker, clock })
    try {
      await h.flush(() => h.run('petCompanion.toggle()'), 100)
      assert.equal(h.run('petCompanion.open'), true)
      broker.pulseFail = OWNER_401
      if (brokerSays) broker.lastTeardown = { at: 1795935660, reason: brokerSays, connection: 'local', profile: 'default' }
      await h.flush(null, 300)
      clock.skew += 7000
      await h.flush(null, 500)
      assert.equal(h.run('petCompanion.open'), false)
      assert.equal(h.record()?.reason, reason)
      assert.equal(h.record().wantPopOut, true)
      await h.open()
      assert.match(h.line(), text)
      if (reason !== 'helper-exited') assert.doesNotMatch(h.line(), /crash|error/i)
    } finally { await h.cleanup() }
  }
})

test('the broker note explains a teardown the renderer slept through; the renderer record wins when both exist', async () => {
  const at = 1795935660
  const note = { at, reason: 'lease-expired', connection: 'local', profile: 'default' }
  let log = []
  let h = await setup({ log, bridge: hostBridge(log, { lastTeardown: note }) })
  try {
    await h.open()
    assert.equal(h.line(), 'Closed after the pop-out lost its connection (' + hhmm(at) + ')')
    assert.equal(h.restoreButton().textContent, 'Restore')
  } finally { await h.cleanup() }
  log = []
  h = await setup({ log, storage: new Map([['teardown.v1', routeRecord()]]), bridge: hostBridge(log, { lastTeardown: note }) })
  try {
    await h.open()
    assert.match(h.line(), /^Closed when Hermes switched to remote-screen/)
  } finally { await h.cleanup() }
})

test('without a record (e.g. after a reload) the button still shows while Pippa is not popped out, and restores her', async () => {
  const h = await setup()
  try {
    await h.open()
    assert.equal(h.line(), '', 'no reason line without a teardown')
    assert.equal(h.restoreButton().textContent, 'Restore')
    await h.flush(() => h.restoreButton().click(), 150)
    assert.equal(h.run('petCompanion.open'), true, 'fallback: Pippa pop-out on')
    assert.equal(h.run('botTracker.enabled()'), false, 'bots as they are configured now')
    assert.equal(h.restoreButton(), null, 'nothing to restore while she is out')
  } finally { await h.cleanup() }
})

// ── Review round 2: late answers, server reasons, persisted dismissal ──

test('local: a claim that answers after the timeout launches nothing, keeps the record, and a retry works', async () => {
  const broker = localBroker()
  let letClaim
  broker.claimGate = new Promise(resolve => { letClaim = resolve })
  const h = await setup({ storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), broker })
  try {
    h.run('PET_RESTORE_MS = 80')
    await h.open()
    await h.flush(() => h.restoreButton().click(), 200)
    assert.match(h.alert(), /timed out/)
    assert.equal(h.run('petCompanion.open'), false)
    assert.ok(h.record(), 'record kept at the timeout')
    // The held claim now answers: it must be handed back, not launched on.
    broker.claimGate = null; letClaim()
    await h.flush(null, 300)
    assert.equal(h.calls.filter(c => c.path === '/companion/launch').length, 0, 'no late launch')
    assert.equal(h.run('petCompanion.open'), false, 'no late open')
    assert.equal(h.run('petCompanion.helper'), false)
    assert.ok(h.record(), 'no late erase of the record')
    assert.match(h.alert(), /timed out/, 'the timeout message stands')
    assert.equal(broker.owner, null, 'the stale lease was released')
    assert.equal(h.calls.filter(c => c.path === '/companion/release').length, 1)
    // A retry claims afresh and succeeds.
    await h.flush(() => h.restoreButton().click(), 200)
    assert.equal(h.claims(), 2)
    assert.equal(h.calls.filter(c => c.path === '/companion/launch').length, 1, 'exactly one launch, from the retry')
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.record(), null)
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})

test('local: a retry that is in flight is not disturbed when the old timed-out claim answers late', async () => {
  const broker = localBroker()
  let letFirst, letSecond
  const first = new Promise(resolve => { letFirst = resolve }), second = new Promise(resolve => { letSecond = resolve })
  // The first claim is held; it reaches the broker only after the retry got its lease.
  let n = 0
  Object.defineProperty(broker, 'claimGate', { get: () => (++n === 1 ? first : n === 2 ? second : null), configurable: true })
  const h = await setup({ storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), broker })
  try {
    h.run('PET_RESTORE_MS = 80')
    await h.open()
    await h.flush(() => h.restoreButton().click(), 200)
    assert.match(h.alert(), /timed out/)
    h.run('PET_RESTORE_MS = 5000')
    await h.flush(() => h.restoreButton().click(), 20)  // retry: its claim waits on `second`
    letSecond(); await h.flush(null, 150)
    assert.equal(h.run('petCompanion.open'), true, 'the retry is up')
    const held = broker.owner
    letFirst(); await h.flush(null, 200)  // the old claim answers 409 now (the retry holds the lease)
    assert.equal(broker.owner, held, 'the retry keeps its lease')
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.record(), null)
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})

test('hosted: a claim that answers after the timeout is released, launches nothing, keeps the record; a retry works', async () => {
  const log = [], control = {}
  let letClaim
  control.claimGate = new Promise(resolve => { letClaim = resolve })
  const h = await setup({ connection: 'remote-host', storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), log, bridge: hostBridge(log, { control }) })
  try {
    h.run('PET_RESTORE_MS = 80')
    await h.open()
    await h.flush(() => h.restoreButton().click(), 200)
    assert.match(h.alert(), /timed out/)
    assert.equal(h.run('petCompanion.open'), false)
    assert.equal(h.run('petCompanion.wantPopOut'), false, 'the intent went back')
    assert.ok(h.record())
    control.claimGate = null; letClaim()
    await h.flush(null, 400)
    assert.ok(!log.some(c => c.path.endsWith('/companion/launch')), 'no late launch')
    assert.ok(log.some(c => c.path.endsWith('/companion/release')), 'the stale hosted lease was released')
    assert.equal(h.run('petCompanion.open'), false)
    assert.ok(h.record(), 'no late erase of the record')
    await h.flush(() => h.restoreButton().click(), 300)
    assert.equal(h.run('petCompanion.open'), true, 'the retry is up')
    assert.equal(log.filter(c => c.path.endsWith('/companion/launch')).length, 1)
    assert.equal(h.record(), null)
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})

test('hosted: a launch that answers running:true after the timeout takes the window down again and keeps the record', async () => {
  const log = [], control = {}
  let letLaunch
  control.launchGate = new Promise(resolve => { letLaunch = resolve })
  const h = await setup({ connection: 'remote-host', storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), log, bridge: hostBridge(log, { control }) })
  try {
    h.run('PET_RESTORE_MS = 120')
    await h.open()
    await h.flush(() => h.restoreButton().click(), 250)
    assert.match(h.alert(), /timed out/)
    control.launchGate = null; letLaunch()
    await h.flush(null, 300)
    assert.equal(h.run('petCompanion.open'), false, 'no late open')
    assert.ok(h.record(), 'no late erase of the record')
    assert.ok(log.some(c => c.path.endsWith('/companion/release')), 'the late window is released')
  } finally { await h.cleanup() }
})

test('running:false with a server reason shows that reason on both transports', async () => {
  const reply = { running: false, reason: 'Runtime temporarily unavailable' }
  const broker = localBroker(); broker.launchReply = reply
  let h = await setup({ storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), broker })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 150)
    assert.equal(h.alert(), 'Runtime temporarily unavailable', 'local')
    assert.equal(h.run('petCompanion.open'), false)
    assert.ok(h.record())
  } finally { await h.cleanup() }
  const log = []
  h = await setup({ connection: 'remote-host', storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), log, bridge: hostBridge(log, { launchReply: { running: false, detail: 'Runtime temporarily unavailable' } }) })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 200)
    assert.equal(h.alert(), 'Runtime temporarily unavailable', 'hosted')
    assert.equal(h.run('petCompanion.open'), false)
    assert.ok(h.record())
  } finally { await h.cleanup() }
  // A long server reason is bounded.
  const long = localBroker(); long.launchReply = { running: false, reason: 'x'.repeat(300) }
  h = await setup({ storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), broker: long })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 150)
    assert.ok(h.alert().length <= 120 && h.alert().startsWith('xxx'))
  } finally { await h.cleanup() }
})

test('a broker note the user closed stays dismissed after a reload; a newer note still shows', async () => {
  const at = 1795935660, storage = new Map()
  // Pin the plugin's clock to the fixture's instant: the close is stamped with "now", so a fixed `at`
  // must not drift into the past relative to the wall clock.
  const clock = { skew: at * 1000 - Date.now() }
  const note = { at, reason: 'lease-expired', connection: 'local', profile: 'default' }
  let log = []
  let h = await setup({ storage, log, clock, bridge: hostBridge(log, { lastTeardown: note }) })
  try {
    await h.open()
    assert.match(h.line(), /lost its connection/)
    await h.flush(() => h.contributions.find(c => c.id === 'pet-pop-in').data.run(), 100)
    assert.equal(h.line(), '', 'palette Close dismisses it')
  } finally { await h.cleanup() }
  log = []
  h = await setup({ storage, log, clock, bridge: hostBridge(log, { lastTeardown: note }) })
  try {
    await h.open()
    assert.equal(h.line(), '', 'the same note stays dismissed after a reload')
  } finally { await h.cleanup() }
  log = []
  h = await setup({ storage, log, clock, bridge: hostBridge(log, { lastTeardown: { ...note, at: at + 60, reason: 'helper-exited' } }) })
  try {
    await h.open()
    assert.equal(h.line(), 'Pop-out helper exited (' + hhmm(at + 60) + ')', 'a newer teardown is explained again')
  } finally { await h.cleanup() }
})

// ── t_ab8ab88a: Restore pets after a lost lease, a reload or a restarted backend ──
const OWNER_409 = "Error invoking remote method 'hermes:api': Error: 409: {\"detail\":\"Companion already has an owner\"}"
const REFUSED = "Error invoking remote method 'hermes:api': Error: connect ECONNREFUSED 127.0.0.1:9119"
const launches = h => h.calls.filter(c => c.path === '/companion/launch').length

test('local: Restore pets on a lease the broker no longer honours claims afresh instead of failing on it', async () => {
  const broker = localBroker()
  const h = await setup({ broker })
  try {
    await h.botsOn()
    await h.flush(() => h.run('petCompanion.toggle()'), 100)
    assert.equal(h.run('petCompanion.open'), true)
    // The backend restarted (or the generation went stale): the old token now answers 401.
    broker.owner = null; broker.helper = false
    const claims = h.claims()
    await h.flush(() => h.run('petCompanion.restore()'), 300)
    assert.equal(h.claims(), claims + 1, 'one fresh claim')
    assert.equal(h.run('petCompanion.open'), true, 'the pets are back on the new lease')
    assert.equal(h.alert(), '', 'no "Owner unavailable (401)"')
  } finally { await h.cleanup() }
})

test('local: a claim refused by an owner that is going away (a reload\'s old renderer) is asked again', async () => {
  const broker = localBroker()
  broker.owner = { token: 'old', generation: 'g-old' }  // the reloaded renderer's lease, not expired yet
  const h = await setup({ storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), broker })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 700)
    assert.equal(h.restoreButton().textContent, 'Restoring\u2026', 'still trying, no error yet')
    assert.equal(h.alert(), '')
    broker.owner = null  // the old lease expired
    await h.flush(null, 700)
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.alert(), '')
    assert.equal(h.record(), null)
    assert.equal(launches(h), 1)
  } finally { await h.cleanup() }
})

test('local: after a backend that stopped answering, Restore pets waits for its helper to give up before launching', async () => {
  const broker = localBroker()
  const h = await setup({ broker })
  try {
    await h.botsOn()
    await h.flush(() => h.run('petCompanion.toggle()'), 100)
    assert.equal(h.run('petCompanion.helper'), true)
    // The backend is gone: nothing answers (no HTTP status), while its helper may still be up.
    broker.pulseFail = REFUSED
    await h.flush(null, 400)
    broker.pulseFail = null; broker.owner = null; broker.helper = false  // a new backend, no lease
    const before = launches(h)
    await h.flush(() => { void h.run('petCompanion.restore()') }, 500)
    assert.equal(launches(h), before, 'no second helper while the orphan may live')
    assert.equal(h.run('petCompanion.restoring'), true)
    await h.flush(null, 6500)
    assert.equal(launches(h), before + 1, 'launched once the orphan has given up')
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})

test('hosted: a claim refused by an owner that is going away is asked again and the pop-out comes back', async () => {
  const log = [], control = { claimFail: OWNER_409 }
  const h = await setup({ connection: 'remote-host', storage: new Map([['teardown.v1', routeRecord({ botsEnabled: false, bots: [] })]]), log, bridge: hostBridge(log, { control }) })
  try {
    await h.open()
    await h.flush(() => h.restoreButton().click(), 700)
    assert.equal(h.alert(), '', 'no error while the old owner may still go away')
    control.claimFail = null
    await h.flush(null, 900)
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.alert(), '')
    assert.equal(h.record(), null)
  } finally { await h.cleanup() }
})

test('hosted: the palette\'s Pop out pet brings Pippa onto the running bot helper (no second launch), whatever the record says', async () => {
  const log = []
  // The record kept Pippa closed (the user's X) while the bot windows were up.
  const storage = new Map([['teardown.v1', routeRecord({ wantPopOut: false, botsEnabled: true, placement: 'desktop' })], ['botPlacement.v1', 'desktop']])
  const h = await setup({ connection: 'remote-host', storage, log, bridge: hostBridge(log) })
  try {
    await h.flush(() => { h.run('botTracker.setEnabled(true)'); h.w.dispatchEvent(new h.w.CustomEvent('talk-desktop:bots')) }, 300)
    assert.equal(log.filter(c => c.path.endsWith('/companion/launch')).length, 1, 'the bot windows are up')
    assert.equal(h.run('petCompanion.open'), false)
    await h.flush(() => h.contributions.find(c => c.id === 'pet-pop-out').data.run(), 400)
    assert.equal(h.run('petCompanion.wantPopOut'), true)
    assert.equal(h.run('petCompanion.open'), true, 'Pippa joined the running helper')
    assert.equal(log.filter(c => c.path.endsWith('/companion/launch')).length, 1, 'no second launch')
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})

test('hosted: Restore pets on a lease whose pulses fail hands it back and claims afresh, keeping the pop-out intent', async () => {
  const log = [], control = {}
  const h = await setup({ connection: 'remote-host', log, bridge: hostBridge(log, { control }) })
  try {
    await h.flush(() => h.contributions.find(c => c.id === 'pet-pop-out').data.run(), 300)
    assert.equal(h.run('petCompanion.open'), true)
    const claims = () => log.filter(c => c.path.endsWith('/companion/claim')).length, before = claims()
    control.dropOwner = true  // the broker forgot the lease: the next pulse answers 401
    await h.flush(null, 120)
    await h.flush(() => h.run('petCompanion.restore()'), 400)
    assert.equal(claims(), before + 1, 'a fresh hosted claim')
    assert.equal(h.run('petCompanion.wantPopOut'), true, 'the stand-down of the old lease kept the intent')
    assert.equal(h.run('petCompanion.open'), true)
    assert.equal(h.alert(), '')
  } finally { await h.cleanup() }
})
