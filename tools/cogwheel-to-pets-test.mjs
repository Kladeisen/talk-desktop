// The composer gear is gone; everything it held lives once in the status-bar 🐾 Pets & voice panel.
// Renders the real plugin (composer-live and pets-panel contributions) in jsdom against a fake SDK.
// No GTK, network, microphone or voice session.
// Run with: TALK_TEST_DEPS=/path/to/isolated/node_modules node --test tools/cogwheel-to-pets-test.mjs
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
// The usage reads (/codex/usage, /voice/usage) went with the Account section (t_475409de): never read.
const SETTINGS_PATHS = ['/status', '/codex/status']
const REMOVED_PATHS = ['/codex/usage', '/voice/usage']

async function setup() {
  const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'https://hermes.test', pretendToBeVisual: true })
  const w = dom.window
  Object.assign(globalThis, { window: w, document: w.document, IS_REACT_ACT_ENVIRONMENT: true })
  const deviceReads = []
  Object.defineProperty(w.navigator, 'mediaDevices', { value: { enumerateDevices: async () => { deviceReads.push(1); return [] }, getUserMedia: async () => { throw Error('No capture allowed') } } })
  w.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, drawImage() {} })
  const atom = initial => { let value = initial; const listeners = new Set(); return { get: () => value, set: next => { value = next; for (const fn of listeners) fn(next) }, listen: fn => { listeners.add(fn); return () => listeners.delete(fn) } } }
  const state = { focusedSessionId: atom(''), focusedStoredSessionId: atom(''), focusedSessionProfile: atom(''), focusedSessionOwner: atom(null), busyBySession: atom({}), connectionId: atom('local'), profile: atom('default') }
  const events = new Map()
  const host = { state, openSession: async () => {}, onEvent: (type, fn) => { const handlers = events.get(type) || new Set(); events.set(type, handlers); handlers.add(fn); return () => handlers.delete(fn) }, notify: () => {},
    request: async method => {
      if (method === 'pet.info.meta') return { enabled: true, scale: 0.33 }
      if (method === 'pet.gallery') return { enabled: true, active: 'custom-pippa', pets: [{ slug: 'custom-pippa', installed: true }] }
      if (method === 'profiles.list') return { profiles: [] }
      return {}
    } }
  const calls = []
  const rest = async (path, options = {}) => {
    calls.push(path)
    if (path === '/companion/capabilities') return { desktopWindows: true, platform: 'linux', reason: '' }
    if (path === '/companion/claim') return { token: 't', generation: 'g' }
    if (path === '/companion/launch') return { running: true }
    if (path === '/companion/pulse') return { generation: 'g', commands: [], helper: true }
    if (path === '/companion/bots') return { bots: {} }
    if (path === '/status') return { ok: true }
    if (path === '/codex/status') return { lane: 'codex-oauth', codexOauth: 'valid' }
    if (path === '/codex/usage') return { ok: true, plan: 'pro', windows: { Weekly: { usedPercent: 12 } } }
    if (path === '/voice/usage') return { ok: true, rolling5h: { minutes: 3 }, rolling24h: { minutes: 5 }, week: { sessions: 2, minutes: 9 } }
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
    PopoverContent: ({ children, style }) => React.useContext(PopoverContext).open ? require('react-dom').createPortal(jsx('div', { 'data-test-popover': '', 'data-width': String(style?.width ?? ''), children }), w.document.body) : null,
    PopoverTrigger: ({ children }) => { const s = React.useContext(PopoverContext); return React.cloneElement(children, { 'aria-expanded': s.open, onClick: () => s.onOpenChange(!s.open) }) },
    Select: ({ value, onValueChange, children }) => jsx(SelectContext.Provider, { value: { value, onValueChange }, children: jsx('div', { 'data-select-value': value, children }) }),
    SelectItem: ({ value, disabled, children }) => { const s = React.useContext(SelectContext); return jsx('button', { 'data-select-item': value, disabled, onClick: () => s.onValueChange(value), children }) },
    SelectContent: passthrough, SelectTrigger: ({ children, ...props }) => jsx('div', { ...props, children }), SelectValue: () => null,
    Switch: ({ checked, onCheckedChange, disabled, ...props }) => jsx('button', { ...props, role: 'switch', disabled, 'aria-checked': checked, onClick: () => onCheckedChange(!checked) }),
    Button: ({ children, onClick, disabled }) => jsx('button', { onClick, disabled, children }) }
  const context = vm.createContext({ window: w, document: w.document, navigator: w.navigator, MutationObserver: w.MutationObserver, CustomEvent: w.CustomEvent, MouseEvent: w.MouseEvent, Image: w.Image, Event: w.Event, jsx, jsxs: jsx, sdk,
    useState: React.useState, useEffect: React.useEffect, useRef: React.useRef,
    requestAnimationFrame: w.requestAnimationFrame.bind(w), cancelAnimationFrame: w.cancelAnimationFrame.bind(w), performance: w.performance,
    setInterval, clearInterval, setTimeout, clearTimeout, console })
  vm.runInContext(source.replace(/^import .*\n/gm, '').replace('export default {', 'globalThis.plugin = {').replace(/^export (?=(?:async )?function |const |let |class )/gm, ''), context)
  const contributions = [], disposers = [], storage = new Map()
  const ctx = { onDispose: fn => disposers.push(fn), register: c => contributions.push(c), storage: { get: k => storage.get(k), set: (k, v) => storage.set(k, v) }, rest, pet: { say: () => () => {}, clear: () => {} } }
  context.plugin.register(ctx)
  const root = createRoot(w.document.getElementById('root'))
  const composer = contributions.find(c => c.id === 'composer-live'), panel = contributions.find(c => c.id === 'pets-panel')
  assert.ok(composer && panel, 'both contributions are registered')
  await React.act(async () => root.render(jsx(React.Fragment, { children: [jsx('div', { 'data-test-composer': '', children: composer.render() }, 'c'), jsx('div', { 'data-test-status': '', children: panel.render() }, 'p')] })))
  const flush = async (fn, ms = 0) => React.act(async () => { await fn?.(); await wait(ms) })
  const run = code => vm.runInContext(code, context)
  const $ = selector => w.document.querySelector(selector)
  // Text nodes whose own value is exactly `text`, inside `scope`.
  const texts = (scope, text) => { const out = [], walk = w.document.createTreeWalker(scope, w.NodeFilter.SHOW_TEXT); let n; while ((n = walk.nextNode())) if (n.nodeValue.trim() === text) out.push(n); return out }
  return { w, run, $, flush, root, storage, calls, deviceReads, texts,
    popover: () => $('[data-test-popover]'),
    open: () => flush(() => $('[data-talk-pets]').click(), 30),
    cleanup: async () => { await React.act(async () => { root.unmount(); disposers.splice(0).forEach(fn => fn()) }); w.close() } }
}

test('the composer has no gear and no settings popover, only the call, mute and transcript controls', async () => {
  const h = await setup()
  try {
    const composer = h.$('[data-test-composer]')
    assert.equal(composer.querySelector('[data-talk-live-gear]'), null, 'no gear button')
    assert.ok(composer.querySelector('[data-talk-live-toggle]'), 'the mic/start toggle stays')
    // Right-clicking the mic used to toggle the gear popover: nothing opens now.
    await h.flush(() => composer.querySelector('[data-talk-live-toggle]').dispatchEvent(new h.w.MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
    assert.equal(h.popover(), null, 'no settings popover from the composer')
    await h.flush(() => h.w.dispatchEvent(new h.w.CustomEvent('talk-desktop:open-controls')))
    assert.equal(h.popover(), null, 'the old open-controls event opens nothing')
    await h.flush(() => h.run('bus.set({ live: true, stage: "connected" })'))
    assert.ok(composer.querySelector('[data-talk-live-mute]'), 'mute stays')
    assert.ok(composer.querySelector('[data-talk-live-transcript]'), 'transcript stays')
    assert.equal(composer.querySelector('[data-talk-live-gear]'), null, 'no gear while live either')
    assert.equal(composer.textContent.includes('Start Live Voice'), false)
  } finally { await h.cleanup() }
})

test('every former gear item appears exactly once in the Pets & voice panel, in the decided order', async () => {
  const h = await setup()
  try {
    const trigger = h.$('[data-talk-pets]')
    assert.equal(trigger.textContent, '\u{1F43E} Pets & voice')
    assert.match(trigger.title, /Pets, voice and audio settings/)
    await h.open()
    const pop = h.popover()
    assert.ok(pop, 'panel opens'); assert.equal(pop.dataset.width, '300')
    // The Account section (session, usage, sign-in/out) is gone by the user's decision (t_475409de).
    const once = ['Start call', 'Work in the chat', 'Ask before sending', 'Mic', 'Output', 'Test',
      'Pet', 'Bot pets', 'Audio', 'Pets & voice']
    for (const text of once) assert.equal(h.texts(pop, text).length, 1, `"${text}" appears exactly once`)
    for (const gone of ['Account', 'Session', 'Usage', 'Restart sign-in', 'Sign out', 'Start Live Voice', 'connected'])
      assert.equal(h.texts(pop, gone).length, 0, `"${gone}" is gone`)
    assert.equal(h.texts(pop, 'Live Voice').length, 0, 'the old popover title is gone')
    assert.equal(h.texts(pop, 'Mute microphone').length + h.texts(pop, 'Unmute microphone').length, 0, 'no extra mute button')
    const body = pop.textContent
    assert.equal(body.includes('moved to the'), false, 'neither "moved to the" note')
    // Order: header (title, call pill), Pet, Bot pets, Voice (engine, voice, linked chat, toggles), Audio.
    const first = text => h.texts(pop, text)[0] || assert.fail('missing ' + text)
    const seq = [first('Pets & voice'), first('Start call'), first('Pet'), first('Show Hermes pet'), first('Bot pets'), pop.querySelector('[aria-label="Where bot pets appear"]'),
      first('Voice'), pop.querySelector('[aria-label="Voice engine"]'), pop.querySelector('[aria-label="Voice"]'), pop.querySelector('[data-talk-linked-chat]'),
      first('Work in the chat'), first('Ask before sending'),
      first('Audio'), first('Mic'), first('Test'), first('Output')]
    for (let i = 1; i < seq.length; i++) {
      assert.ok(seq[i - 1] && seq[i], 'node ' + i + ' present')
      assert.ok(seq[i - 1].compareDocumentPosition(seq[i]) & h.w.Node.DOCUMENT_POSITION_FOLLOWING, 'item ' + i + ' follows item ' + (i - 1))
    }
  } finally { await h.cleanup() }
})

test('the Voice section names the linked chat and Link this chat links the focused one', async () => {
  const h = await setup()
  try {
    await h.open()
    const pop = h.popover()
    const link = () => h.texts(pop, 'Link this chat')[0]?.parentElement
    assert.equal(h.texts(pop, 'No linked chat').length, 1)
    assert.equal(link().disabled, true, 'nothing focused: nothing to link')
    // The explainer is the row's tooltip now (no visible subtitle).
    const row = pop.querySelector('[data-talk-linked-chat]')
    assert.equal(row.getAttribute('title'), "Voice talks to the pet's linked chat. The pet's chat button opens it; use Link this chat to switch.")
    assert.ok(row.contains(link()), 'the Link this chat action sits in that row')
    await h.flush(() => h.run("host.state.focusedSessionOwner.set({ connectionId: 'local', profile: 'default' }); host.state.focusedSessionProfile.set('default'); host.state.focusedStoredSessionId.set('stored-A'); host.state.focusedSessionId.set('chat-A')"), 20)
    assert.equal(link().disabled, false)
    await h.flush(() => link().click(), 20)
    assert.equal(h.texts(pop, 'Linked chat: stored-A · default').length, 1)
    assert.equal(link().disabled, true, 'already linked')
    // A call in flight keeps the link: another focused chat cannot be linked until it ends.
    await h.flush(() => h.run("host.state.focusedStoredSessionId.set('stored-B'); host.state.focusedSessionId.set('chat-B'); bus.set({ live: true, stage: 'connected' })"), 20)
    assert.equal(link().disabled, true, 'call in flight')
    await h.flush(() => h.run("bus.set({ live: false, stage: 'idle' })"), 20)
    assert.equal(link().disabled, false)
  } finally { await h.cleanup() }
})

test('settings keep their keys; Ask stays disabled while Work is off', async () => {
  const h = await setup()
  try {
    await h.open()
    const work = () => h.popover().querySelectorAll('[role="switch"]')
    const ask = () => h.$('[aria-label="Ask before sending to chat"]')
    const workSwitch = [...work()].find(s => s.parentElement.textContent.startsWith('Work in the chat'))
    assert.equal(ask().disabled, false)
    await h.flush(() => workSwitch.click())
    assert.equal(h.storage.get('chatwork.v1'), '0', 'Work writes its existing key')
    assert.equal(ask().disabled, true, 'Ask is disabled while Work is off')
    await h.flush(() => ask().click())
    assert.notEqual(h.storage.get('askBeforeChat.v1'), '0', 'a disabled Ask cannot change')
  } finally { await h.cleanup() }
})

test('the panel call button uses the same controller start/stop path as the composer toggle', async () => {
  const h = await setup()
  try {
    h.run('globalThis.__actions = []; liveController.action = async a => { globalThis.__actions.push(a.action) }')
    await h.flush(() => h.$('[data-talk-live-toggle]').click())
    await h.open()
    const call = h.texts(h.popover(), 'Start call')[0].parentElement
    await h.flush(() => call.click())
    assert.deepEqual([...h.run('globalThis.__actions')], ['start', 'start'])
    await h.flush(() => h.run('bus.set({ live: true, stage: "connected" })'))
    assert.equal(h.texts(h.popover(), 'Hang up').length, 1)
    await h.flush(() => h.texts(h.popover(), 'Hang up')[0].parentElement.click())
    assert.deepEqual([...h.run('globalThis.__actions')], ['start', 'start', 'stop'])
  } finally { await h.cleanup() }
})

test('the panel call button shows Connecting… while the call negotiates, then an enabled Hang up', async () => {
  const h = await setup()
  try {
    await h.open()
    const button = () => h.popover().querySelector('[data-talk-voice-call] button')
    assert.equal(button().textContent, 'Start call'); assert.equal(button().disabled, false)
    // Both call paths publish this state during negotiation.
    await h.flush(() => h.run('bus.set({ live: true, stage: "offering" })'))
    assert.equal(button().textContent, 'Connecting…', 'negotiating shows Connecting…')
    assert.equal(button().disabled, true)
    assert.equal(h.texts(h.popover(), 'Hang up').length, 0, 'no Hang up while negotiating')
    await h.flush(() => h.run('bus.set({ live: true, stage: "connected" })'))
    assert.equal(button().textContent, 'Live · Hang up', 'connected shows Hang up')
    assert.equal(button().disabled, false, 'Hang up is enabled once connected')
    await h.flush(() => h.run('bus.set({ live: false, stage: "idle" })'))
    assert.equal(button().textContent, 'Start call')
  } finally { await h.cleanup() }
})

test('the composer mic carries no gear-only ref', () => {
  const start = source.indexOf('function ComposerLiveButton')
  const body = source.slice(start, source.indexOf('\nfunction ', start + 10))
  assert.ok(body.includes("'data-talk-live-toggle'"))
  assert.equal(/btnRef/.test(body), false)
})

test('settings reads (status, session, usage, devices) run only while the panel is open', async () => {
  const h = await setup()
  try {
    await h.flush(null, 30)
    assert.deepEqual(h.calls.filter(p => SETTINGS_PATHS.includes(p)), [], 'nothing read before opening')
    assert.equal(h.deviceReads.length, 0)
    await h.open()
    for (const p of SETTINGS_PATHS) assert.ok(h.calls.includes(p), p + ' read while open')
    for (const p of REMOVED_PATHS) assert.ok(!h.calls.includes(p), p + ' is never read (no usage UI)')
    assert.ok(h.deviceReads.length > 0, 'devices read while open')
    await h.flush(() => h.$('[data-talk-pets]').click(), 30)
    assert.equal(h.popover(), null, 'closed')
    const before = h.calls.length, devs = h.deviceReads.length
    await h.flush(null, 60)
    assert.deepEqual(h.calls.slice(before).filter(p => SETTINGS_PATHS.includes(p)), [], 'nothing read after closing')
    assert.equal(h.deviceReads.length, devs)
  } finally { await h.cleanup() }
})
