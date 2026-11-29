// The pet's chat button opens the pet's linked chat and never relinks it silently; the 🐾 panel's
// Link this chat (controller action linkChat, in-app only) is the explicit switch.
// Runs the REAL createLiveController, trackPetChat and installHostedBots (whole plugin in vm) against
// a fake host SDK, a fake app bridge (the viewer's own broker) and a fake clock. No DOM, network or audio.
// Run with: node --test tools/pet-chat-test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(process.env.TALK_TEST_PLUGIN || new URL('../desktop/plugin.js', import.meta.url), 'utf8')
// Values from the vm realm: compare their plain JSON shape.
const plain = value => JSON.parse(JSON.stringify(value))
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve() }

function setup({ connection = 'local', profile = 'default', focused = ['chat-B', 'stored-B'], hosted = false } = {}) {
  let now = 1_000_000, serial = 0
  const timers = new Map(), events = new Map(), opened = [], bridge = [], notices = []
  const atom = value => { const fns = new Set(); return { get: () => value, set: next => { value = next; for (const fn of [...fns]) fn(next) }, listen: fn => { fns.add(fn); return () => fns.delete(fn) } } }
  const state = { focusedSessionId: atom(focused?.[0] || ''), focusedStoredSessionId: atom(focused?.[1] || ''), focusedSessionProfile: atom(focused ? profile : ''),
    focusedSessionOwner: atom(focused ? { connectionId: connection, profile } : null), connectionId: atom(connection), profile: atom(profile), busyBySession: atom({}) }
  const host = { state, notify: n => notices.push(n), openSession: async (storedId, options) => { opened.push({ storedId, options }) },
    onEvent: (type, fn) => { if (!events.has(type)) events.set(type, new Set()); events.get(type).add(fn); return () => events.get(type).delete(fn) },
    request: async () => ({}) }
  const store = {}
  // The viewer's own backend (the hosted pump's bridge): a broker that hands out queued commands.
  const commands = []
  const pulses = []
  const api = async request => {
    const path = request.path.replace(/^\/api\/plugins\/talk-desktop/, '')
    bridge.push({ path, connectionId: request.connectionId })
    if (path === '/companion/capabilities') return { desktopWindows: true, rendererHost: true }
    if (path === '/companion/claim') return { token: 'tok', generation: 'g1' }
    if (path === '/companion/pulse') { pulses.push(request.body); const out = commands.splice(0); return { generation: 'g1', commands: out, helper: true } }
    if (path === '/companion/launch') return { running: true, ready: true }
    if (path === '/companion/host/image' || path === '/companion/release') return {}
    throw Error('unexpected bridge ' + path)
  }
  const ctx = {
    storage: { get: key => store[key], set: (key, value) => { store[key] = value } }, onDispose: () => {},
    rest: async path => {
      if (path === '/companion/pet-sprite') return { sprite: 'data:image/webp;base64,AAAA', spriteId: 'a'.repeat(64), slug: 'pippa' }
      return {}
    }
  }
  class ClockDate extends Date { constructor(...args) { super(...(args.length ? args : [now])) } static now() { return now } }
  class DetailEvent extends Event { constructor(type, init = {}) { super(type); this.detail = init.detail } }
  const win = new EventTarget()
  if (hosted) win.hermesDesktop = { api }
  const sandbox = vm.createContext({
    window: win, CustomEvent: DetailEvent, console, ctx, Date: ClockDate, performance: { now: () => now },
    sdk: { host }, jsx: () => null, jsxs: () => null, useState: () => [], useEffect: () => {}, useRef: () => ({}),
    navigator: {}, setTimeout: (fn, delay) => { timers.set(++serial, { fn, at: now + (delay || 0) }); return serial }, clearTimeout: id => timers.delete(id),
    setInterval: () => 0, clearInterval: () => {}, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  })
  vm.runInContext(source.replace(/^import .*\n/gm, '').replace('export default {', 'globalThis.plugin = {').replace(/^export (?=(?:async )?function |const |let |class )/gm, ''), sandbox)
  const run = code => vm.runInContext(code, sandbox)
  run('liveController = createLiveController(ctx); trackPetChat(ctx)')
  const advance = async ms => {
    const end = now + ms
    for (;;) {
      const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0]
      if (!next) break
      const [id, timer] = next; now = timer.at; timers.delete(id)
      timer.fn(); await flush()
    }
    now = end; await flush()
  }
  const focus = (runtime, stored, p = profile, c = connection) => { state.focusedSessionId.set(runtime); state.focusedStoredSessionId.set(stored); state.focusedSessionProfile.set(p); state.focusedSessionOwner.set({ connectionId: c, profile: p }) }
  // Link a chat the way the pet does on first use.
  const link = (runtime, stored) => { focus(runtime, stored); run(`associatePetChat(${JSON.stringify(runtime)}, '')`) }
  return { run, controller: run('liveController'), state, opened, focus, link, advance, commands, pulses, bridge, notices, linked: () => run('petChat && petChat.runtimeId') }
}

test('(a) linked A, focused B, idle: chat opens A and the link stays A', async () => {
  const h = setup()
  h.link('chat-A', 'stored-A')
  h.focus('chat-B', 'stored-B')
  await h.controller.action({ action: 'chat' })
  assert.deepEqual(h.opened.map(o => o.storedId), ['stored-A'])
  assert.equal(h.linked(), 'chat-A')
})

test('(b) nothing linked, focused B: the first use links B and opens B', async () => {
  const h = setup()
  assert.ok(h.controller.snapshot().capabilities.includes('chat'), 'a first-use link advertises chat')
  await h.controller.action({ action: 'chat' })
  assert.deepEqual(h.opened.map(o => o.storedId), ['stored-B'])
  assert.equal(h.linked(), 'chat-B')
})

test('(c) nothing linked, nothing focused: Chat unavailable', async () => {
  const h = setup({ focused: null })
  assert.ok(!h.controller.snapshot().capabilities.includes('chat'))
  await assert.rejects(h.controller.action({ action: 'chat' }), /Chat unavailable/)
  assert.equal(h.opened.length, 0)
})

test('(d) hosted dispatch of chat on a remote route opens the linked chat with a route the stock host accepts', async () => {
  const h = setup({ connection: 'hermes-remote', hosted: true })
  h.link('chat-A', 'stored-A')
  h.focus('chat-B', 'stored-B')
  h.run('petCompanion.wantPopOut = true; petCompanion.hostWindows = true')
  h.run('installHostedBots(ctx)')
  await h.advance(100)
  assert.ok(h.pulses.length >= 1, 'the hosted pump pulses the viewer\'s broker')
  // The linked chat is on the lease's route, so the window's chat tooltip can name it.
  assert.deepEqual(plain(h.pulses.at(-1).state.owner), { runtimeId: 'chat-A', storedId: 'stored-A', profile: 'default', connection: 'hermes-remote' })
  h.commands.push({ id: 'cmd-1', action: 'chat', generation: 'g1' })
  await h.advance(5000)
  assert.equal(h.opened.length, 1)
  const { storedId, options } = h.opened[0]
  assert.equal(storedId, 'stored-A')
  // Stock SDK openSession: an explicit route {connectionId, profile, mode} dials openGatewayForAgent(connectionId,
  // profile) and then navigates with the intent ('in-place' is one of its OpenSessionIntent values).
  assert.deepEqual(plain(options), { profile: 'default', intent: 'in-place', route: { connectionId: 'hermes-remote', profile: 'default', mode: 'remote' } })
  assert.equal(h.linked(), 'chat-A')
  const ack = h.pulses.flatMap(p => p.acks || []).find(a => a.id === 'cmd-1')
  assert.deepEqual(plain(ack), { id: 'cmd-1', ok: true })
  // linkChat is never a window command, not even on the hosted path.
  h.commands.push({ id: 'cmd-2', action: 'linkChat', generation: 'g1' })
  await h.advance(5000)
  assert.equal(h.pulses.flatMap(p => p.acks || []).find(a => a.id === 'cmd-2')?.ok, false)
  assert.equal(h.linked(), 'chat-A')
})

test('(e) linkChat relinks only when canRetarget() holds', async () => {
  const h = setup()
  h.link('chat-A', 'stored-A')
  assert.equal(h.controller.linkInfo().blocked, 'This chat is already linked')
  await assert.rejects(h.controller.action({ action: 'linkChat' }), /already linked/)
  h.focus('chat-B', 'stored-B')
  // A reply in flight on the linked chat: no relink.
  h.run("petChat.status = 'Working'")
  assert.equal(h.controller.linkInfo().blocked, 'A call or reply is in flight')
  await assert.rejects(h.controller.action({ action: 'linkChat' }), /in flight/)
  assert.equal(h.linked(), 'chat-A')
  // The linked chat busy in Hermes: no relink either.
  h.run("petChat.status = ''")
  h.state.busyBySession.set({ 'chat-A': true })
  await assert.rejects(h.controller.action({ action: 'linkChat' }), /in flight/)
  h.state.busyBySession.set({})
  // A call in progress: no relink.
  h.run('bus.live = true')
  await assert.rejects(h.controller.action({ action: 'linkChat' }), /in flight/)
  h.run('bus.live = false')
  assert.equal(h.controller.linkInfo().blocked, '')
  await h.controller.action({ action: 'linkChat' })
  assert.equal(h.linked(), 'chat-B')
  assert.equal(h.opened.length, 0, 'linking does not open anything')
  // linkChat is not a pop-out capability.
  assert.ok(!h.controller.snapshot().capabilities.includes('linkChat'))
})

test('(f) chat tooltip and explainer copy', () => {
  const h = setup()
  const title = state => h.run('petChatTitle')(state)
  assert.equal(title({ owner: { storedId: 'stored-A', profile: 'default' }, capabilities: ['chat'] }), 'Open linked chat: stored-A · default')
  assert.equal(title({ capabilities: ['chat'] }), 'Link and open the selected chat')
  assert.equal(title({ capabilities: [] }), 'No associated chat yet')
  assert.ok(source.includes(`"Voice talks to the pet's linked chat. The pet's chat button opens it; use Link this chat to switch."`))
  assert.ok(!/chat button to link|Open selected chat/.test(source), 'no copy says the chat button links the chat')
  // The pet's own state only carries an owner while a chat is linked.
  assert.equal(h.controller.linkInfo().linked, null)
  h.link('chat-A', 'stored-A')
  assert.deepEqual(plain(h.controller.linkInfo().linked), { storedId: 'stored-A', profile: 'default' })
})
