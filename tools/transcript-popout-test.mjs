// Pop-out live transcript, owner side: the LivePanel's pop-out button, the pulsed transcript state,
// the lease keep-alive and the window's commands. Renders the real plugin (registered whole, real
// installCompanionTransport) in jsdom against a fake SDK and a fake broker. No GTK, network or audio.
// Run with: TALK_TEST_DEPS=/path/to/isolated/node_modules node --test tools/transcript-popout-test.mjs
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
const utf8 = text => Buffer.byteLength(text, 'utf8')

async function setup({ desktopWindows = true } = {}) {
  const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'https://hermes.test', pretendToBeVisual: true })
  const w = dom.window
  Object.assign(globalThis, { window: w, document: w.document, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(w.navigator, 'mediaDevices', { value: { enumerateDevices: async () => [], getUserMedia: async () => { throw Error('No capture allowed') } } })
  w.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, drawImage() {} })
  const atom = initial => { let value = initial; const listeners = new Set(); return { get: () => value, set: next => { value = next; for (const fn of listeners) fn(next) }, listen: fn => { listeners.add(fn); return () => listeners.delete(fn) } } }
  const state = { focusedSessionId: atom('chat-A'), focusedStoredSessionId: atom('stored-A'), focusedSessionProfile: atom('default'), focusedSessionOwner: atom({ connectionId: 'local', profile: 'default' }), busyBySession: atom({}), connectionId: atom('local'), profile: atom('default') }
  // The pop-out gate probes THIS machine's backend over the app bridge; on a local route that is `rest`'s backend.
  w.hermesDesktop = { api: async request => { if (request.path.endsWith('/companion/capabilities')) return { desktopWindows, platform: 'linux', reason: '' }; throw new Error('Desktop bridge unavailable') } }
  const host = { state, openSession: async () => {}, onEvent: () => () => {}, notify: () => {}, request: async method => method === 'pet.info.meta' ? { enabled: true, scale: 0.33 } : {} }
  // The broker: claim / pulse (hands out queued commands) / launch / release.
  const broker = { calls: [], pulses: [], commands: [], leases: 0, released: 0 }
  const rest = async (path, options = {}) => {
    broker.calls.push(path)
    if (path === '/companion/capabilities') return { desktopWindows, platform: 'linux', reason: '' }
    if (path === '/companion/claim') { broker.leases++; return { token: 't' + broker.leases, generation: 'g' + broker.leases } }
    if (path === '/companion/launch') return { running: true }
    if (path === '/companion/release') { broker.released++; return {} }
    if (path === '/companion/pulse') { broker.pulses.push(options.body); return { generation: options.body.generation, commands: broker.commands.splice(0), helper: true } }
    if (path === '/companion/bots') return { bots: {} }
    return {}
  }
  const passthrough = ({ children }) => jsx('div', { children })
  const sdk = { host, useValue: x => x?.get ? React.useSyncExternalStore(x.listen, x.get) : x,
    Dialog: passthrough, DialogTitle: passthrough, DialogContent: () => null, Popover: passthrough, PopoverContent: () => null, PopoverTrigger: passthrough,
    Select: passthrough, SelectItem: passthrough, SelectContent: passthrough, SelectTrigger: passthrough, SelectValue: () => null, Switch: () => null,
    Button: ({ children, onClick, disabled }) => jsx('button', { onClick, disabled, children }) }
  const context = vm.createContext({ window: w, document: w.document, navigator: w.navigator, MutationObserver: w.MutationObserver, CustomEvent: w.CustomEvent, MouseEvent: w.MouseEvent, Image: w.Image, Event: w.Event, jsx, jsxs: jsx, sdk,
    useState: React.useState, useEffect: React.useEffect, useRef: React.useRef,
    requestAnimationFrame: w.requestAnimationFrame.bind(w), cancelAnimationFrame: w.cancelAnimationFrame.bind(w), performance: w.performance,
    setInterval, clearInterval, setTimeout, clearTimeout, console })
  vm.runInContext(source.replace(/^import .*\n/gm, '').replace('export default {', 'globalThis.plugin = {').replace(/^export (?=(?:async )?function |const |let |class )/gm, ''), context)
  const disposers = [], storage = new Map()
  const ctx = { onDispose: fn => disposers.push(fn), register: () => {}, storage: { get: k => storage.get(k), set: (k, v) => storage.set(k, v) }, rest, pet: { say: () => () => {}, clear: () => {} } }
  context.plugin.register(ctx)
  const run = code => vm.runInContext(code, context)
  const root = createRoot(w.document.getElementById('root'))
  let closed = 0
  await React.act(async () => root.render(jsx(run('LivePanel'), { onClose: () => { closed++ } })))
  const flush = async (fn, ms = 0) => React.act(async () => { await fn?.(); await wait(ms) })
  await flush(null, 50)
  return { w, run, flush, broker, closed: () => closed, button: () => w.document.querySelector('[data-talk-transcript-popout]'),
    cleanup: async () => { await React.act(async () => { root.unmount(); disposers.splice(0).forEach(fn => fn()) }); w.close() } }
}

test('LivePanel has the pop-out button; popping out pulses transcriptOut with a transcript of ≤ 8000 bytes and keeps the pet hidden', async () => {
  const h = await setup()
  try {
    // A long conversation: more than 40 items, some with over 600 characters and multi-byte text.
    h.run("for (let i = 0; i < 70; i++) _push(i % 2 ? 'bot' : 'user', 'Zeile ' + i + ' — ' + 'ä€😀'.repeat(i % 5 ? 20 : 300), true)")
    const button = h.button()
    assert.ok(button, 'data-talk-transcript-popout is rendered')
    assert.equal(button.title, 'Pop out transcript')
    await h.flush(() => button.click(), 400)
    assert.equal(h.closed(), 1, 'the popover closes')
    assert.equal(h.broker.leases, 1, 'the helper is claimed through the pop-out path')
    assert.ok(h.broker.calls.includes('/companion/launch'))
    const last = h.broker.pulses.at(-1).state
    assert.equal(last.transcriptOut, true)
    assert.equal(last.petVisible, false, 'popping out the transcript does not show a hidden pet')
    assert.ok(last.capabilities.includes('transcriptIn'))
    assert.ok(utf8(JSON.stringify(last.transcript)) <= 8000, 'transcript JSON ≤ 8000 bytes')
    assert.ok(last.transcript.items.length > 0 && last.transcript.items.length <= 40)
    assert.ok(last.transcript.items.every(item => item.text.length <= 600 && ['user', 'bot', 'tool', 'sys'].includes(item.role) && typeof item.done === 'boolean'))
    assert.match(last.transcript.items.at(-1).text, /^Zeile 69/, 'the newest items are kept, the oldest trimmed')
    assert.equal(h.run('petCompanion.open'), false, 'the in-app pet stays where it is')
    assert.equal(h.button().title, 'Dock transcript')
  } finally { await h.cleanup() }
})

test('the lease stays while only the transcript is out; Hang up runs the controller stop; transcriptIn releases it', async () => {
  const h = await setup()
  try {
    await h.flush(() => h.button().click(), 400)
    await h.flush(null, 800)
    assert.equal(h.broker.released, 0, 'not released while the transcript is out')
    const pulses = h.broker.pulses.length
    assert.ok(pulses >= 3, 'the lease keeps pulsing')
    // Hang up from the window: the existing stop action, through liveController.action.
    const actions = []
    const controller = h.run('liveController'), snapshot = controller.snapshot
    controller.action = async command => { actions.push(command.action) }
    // A call in progress (the fake has no real handle): the controller offers stop.
    controller.snapshot = () => { const s = snapshot(); return { ...s, lifecycle: 'connected', capabilities: [...s.capabilities, 'stop'] } }
    await h.flush(null, 300)
    const generation = h.broker.pulses.at(-1).generation
    h.broker.commands.push({ id: 'tr-stop-0001', generation, action: 'stop' })
    await h.flush(null, 600)
    assert.deepEqual(actions, ['stop'])
    assert.ok(h.broker.pulses.some(p => (p.acks || []).some(a => a.id === 'tr-stop-0001' && a.ok)))
    // Close (X) from the window: transcriptIn. Nothing else is open, so the lease goes.
    h.broker.commands.push({ id: 'tr-close-0001', generation, action: 'transcriptIn' })
    await h.flush(null, 600)
    assert.equal(h.run('petCompanion.transcriptOut'), false)
    assert.equal(h.broker.released, 1, 'released once nothing is open')
    assert.equal(h.button().title, 'Pop out transcript')
  } finally { await h.cleanup() }
})

test('Dock from the window opens the in-app transcript; the in-app Dock button closes the window', async () => {
  const h = await setup()
  try {
    let opened = 0
    h.w.addEventListener('talk-desktop:open-transcript', () => { opened++ })
    await h.flush(() => h.button().click(), 400)
    const generation = h.broker.pulses.at(-1).generation
    h.broker.commands.push({ id: 'tr-dock-0001', generation, action: 'transcriptIn', dock: true })
    await h.flush(null, 600)
    assert.equal(opened, 1, 'the owner opens the in-app transcript')
    assert.equal(h.run('petCompanion.transcriptOut'), false)
    // Pop out again, then dock from the app.
    await h.flush(() => h.button().click(), 500)
    assert.equal(h.run('petCompanion.transcriptOut'), true)
    await h.flush(() => h.button().click(), 500)
    assert.equal(h.run('petCompanion.transcriptOut'), false)
    assert.ok(h.broker.released >= 2)
  } finally { await h.cleanup() }
})

test('no pop-out button where no desktop pop-out exists', async () => {
  const h = await setup({ desktopWindows: false })
  try {
    await h.flush(null, 100)
    assert.equal(h.run('petCompanion.desktopWindows'), false)
    assert.equal(h.button(), null)
  } finally { await h.cleanup() }
})

test('the pop-out page renders the shared bubbles, Hang up / Call ended and Owner disconnected', async () => {
  const shared = source.split('// COMPANION_SHARED_BEGIN')[1].split('\n').slice(1).join('\n').split('// COMPANION_SHARED_END')[0]
  const page = readFileSync(new URL('../companion/transcriptview.js', import.meta.url), 'utf8')
  const html = readFileSync(new URL('../companion/transcriptview.html', import.meta.url), 'utf8')
    .replaceAll('TRANSCRIPT_NONCE', 'n').replace('<script nonce="n">TRANSCRIPT_SCRIPT</script>', '')
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true })
  const w = dom.window, posts = []
  w.webkit = { messageHandlers: { companion: { postMessage: raw => posts.push(JSON.parse(raw)) } } }
  w.eval(shared + '\n' + page)
  assert.deepEqual(posts.at(-1), { type: 'ready' })
  const $ = id => w.document.getElementById(id)
  const items = [{ role: 'user', text: 'Hello there', done: true }, { role: 'bot', text: 'Hi!', done: false }, { role: 'tool', text: 'working in the chat…', done: true }]
  w.transcriptReceive({ generation: 'g1', acks: {}, state: { lifecycle: 'connected', capabilities: ['stop', 'transcriptIn'], transcript: { rev: 1, speaker: 'Hermes', items } } })
  assert.equal($('status').textContent, 'live')
  assert.equal($('list').children.length, 3)
  assert.match($('list').textContent, /YouHello there/)
  assert.equal($('hangup').textContent, 'Hang up'); assert.equal($('hangup').disabled, false)
  $('hangup').click()
  assert.deepEqual({ ...posts.at(-1).command, id: 'x' }, { id: 'x', generation: 'g1', action: 'stop' })
  assert.equal($('hangup').disabled, true, 'pending until acknowledged')
  w.transcriptReceive({ generation: 'g1', acks: { [posts.at(-1).command.id]: { ok: true } }, state: { lifecycle: 'idle', capabilities: ['transcriptIn'], transcript: { rev: 1, speaker: 'Hermes', items } } })
  assert.equal($('hangup').textContent, 'Call ended'); assert.equal($('hangup').disabled, true)
  assert.equal($('list').children.length, 3, 'the final transcript stays after the call')
  w.transcriptReceive({ error: 'Owner disconnected' })
  assert.equal($('status').textContent, 'Owner disconnected'); assert.equal($('hangup').disabled, true)
  $('close').click(); $('dock').click()
  assert.deepEqual(posts.slice(-2), [{ type: 'close' }, { type: 'dock' }])
  w.close()
})
