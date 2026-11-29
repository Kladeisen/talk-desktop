// The pop-out's Close (X) must always close: the owner hides the pet when it can, otherwise the
// view asks its own helper to close, and the owner then treats the window as closed by the user.
// Runs the real companion/view.js (on a tiny DOM, no jsdom), the real installCompanionTransport and
// the real installHostedBots against fakes. Fake clock, no network.
// Run with: node --test tools/popout-close-test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(process.env.TALK_TEST_PLUGIN || new URL('../desktop/plugin.js', import.meta.url), 'utf8')
const viewSource = fs.readFileSync(new URL('../companion/view.js', import.meta.url), 'utf8')
const shared = source.split('// COMPANION_SHARED_BEGIN')[1].split('\n').slice(1).join('\n').split('// COMPANION_SHARED_END')[0]
const section = (from, to) => { const start = source.indexOf(from); assert.ok(start > 0, from + ' not found'); return source.slice(start, source.indexOf(to, start)) }
const transport = section('function installCompanionTransport(', '\n// ── Pet "needs you" badge')
const hosted = section('function installHostedBots(', '\n// ── Contribution registration')

// ── A small DOM: enough for view.js and the shared pet helpers ────────────
class Element {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase(); this.id = id; this.style = {}; this.dataset = {}; this.attributes = {}
    this.listeners = {}; this.children = []; this.hidden = false; this.disabled = false; this.textContent = ''; this.title = ''
    this.width = 192; this.height = 208
  }
  set innerHTML(value) { this._html = value } get innerHTML() { return this._html || '' }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) }
  dispatch(type, extra = {}) { const event = { type, target: this, stopPropagation() {}, preventDefault() {}, ...extra }; for (const fn of this.listeners[type] || []) fn(event); if (type === 'click') this.onclick?.(event) }
  click() { if (!this.disabled) this.dispatch('click') }
  setAttribute(name, value) { this.attributes[name] = String(value) } getAttribute(name) { return this.attributes[name] ?? null }
  removeAttribute(name) { delete this.attributes[name] }
  append(...nodes) { this.children.push(...nodes) } replaceChildren(...nodes) { this.children = nodes } remove() {}
  contains(node) { return node === this } querySelectorAll() { return [] } focus() {} setPointerCapture() {}
  get offsetWidth() { return 100 } get offsetHeight() { return 40 }
  getBoundingClientRect() { const n = key => parseFloat(this.style[key]) || 0; return { x: n('left'), y: n('top'), left: n('left'), top: n('top'), width: n('width') || 100, height: n('height') || 40 } }
  getContext() { return { clearRect() {}, drawImage() {}, getImageData: () => ({ data: this.pixels || [] }) } }
}
// The pet canvas reports opaque art inside this box of its 192x208 cell (a seated pet leaves margins),
// so the view places its controls from the visible art as it does with a real sheet.
const ART = { left: 36, top: 16, right: 156, bottom: 200 }
function artPixels() {
  const data = new Uint8ClampedArray(192 * 208 * 4)
  for (let y = ART.top; y < ART.bottom; y++) for (let x = ART.left; x < ART.right; x++) data[(y * 192 + x) * 4 + 3] = 255
  return data
}

function view({ width = 384, height = 320 } = {}) {
  let now = 1_000_000, serial = 0
  const timers = new Map(), posted = []
  const byId = { pet: new Element('canvas', 'pet'), status: new Element('div', 'status'), close: new Element('button', 'close') }
  byId.pet.pixels = artPixels()
  const document = {
    getElementById: id => byId[id] || null, createElement: tag => new Element(tag),
    head: new Element('head'), body: new Element('body'), documentElement: { style: { setProperty() {} } },
  }
  class ClockDate extends Date { static now() { return now } }
  const scope = vm.createContext({
    document, innerWidth: width, innerHeight: height, Date: ClockDate, CanvasRenderingContext2D: class {},
    Image: class { set src(v) { this._src = v; this.naturalWidth = 192 * 8; this.naturalHeight = 208 * 9; this.onload?.() } },
    performance: { now: () => now }, requestAnimationFrame: () => 0, addEventListener() {},
    webkit: { messageHandlers: { companion: { postMessage: text => posted.push(JSON.parse(text)) } } },
    setTimeout: (fn, ms) => { timers.set(++serial, { fn, when: now + (ms || 0) }); return serial },
    clearTimeout: id => timers.delete(id),
  })
  scope.window = scope
  vm.runInContext(shared + '\n' + viewSource, scope)
  const advance = ms => {
    const end = now + ms
    for (;;) {
      const next = [...timers].filter(([, t]) => t.when <= end).sort((a, b) => a[1].when - b[1].when)[0]
      if (!next) break
      now = next[1].when; timers.delete(next[0]); next[1].fn()
    }
    now = end
  }
  const close = byId.close
  return {
    posted, close, advance, receive: message => scope.petReceive(message),
    clickClose: () => close.click(),
    commands: () => posted.filter(p => p.type === 'command').map(p => p.command),
    closes: () => posted.filter(p => p.type === 'close').length,
    shape: () => posted.filter(p => p.type === 'shape').at(-1)?.rectangles || [],
    bubble: () => byId.status.textContent,
  }
}
const ownerState = (extra = {}) => ({ lifecycle: 'idle', status: '', muted: false, bands: [], capabilities: ['bots', 'hidePet'], petVisible: true, ...extra })

test('repro: with no owner presentation yet (no generation) the X still closes the window locally', () => {
  const v = view()
  v.clickClose()
  assert.deepEqual(v.commands(), [], 'nothing to ask the owner')
  assert.equal(v.closes(), 1, 'the helper is asked to close')
})

test('owner unavailable: after "Owner disconnected" the X closes locally instead of a dead hidePet', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState(), acks: {} })
  v.receive({ error: 'Owner disconnected' })
  v.clickClose()
  assert.deepEqual(v.commands(), [], 'no command to an owner that is gone')
  assert.equal(v.closes(), 1)
})

test('owner unavailable while the close is pending: the disconnect closes locally', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState(), acks: {} })
  v.clickClose()
  assert.equal(v.commands().length, 1)
  v.receive({ error: 'Owner disconnected' })
  assert.equal(v.closes(), 1)
})

test('an owner that does not offer hidePet (the hosted owner before this fix) still lets the X close', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState({ capabilities: ['chat', 'bots'] }), acks: {} })
  v.clickClose()
  assert.deepEqual(v.commands(), [])
  assert.equal(v.closes(), 1)
})

test('a rejected hidePet (the helper reports the failed command id) closes locally', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState(), acks: {} })
  v.clickClose()
  const [command] = v.commands()
  v.receive({ warning: 'Action unavailable', failed: 'someone-else' })
  assert.equal(v.closes(), 0, 'another command failing is not the close failing')
  v.receive({ warning: 'Action unavailable', failed: command.id })
  assert.equal(v.closes(), 1)
})

test('a negative owner acknowledgement closes locally', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState(), acks: {} })
  v.clickClose()
  const [command] = v.commands()
  v.receive({ generation: 'g1', state: ownerState(), acks: { [command.id]: { ok: false, error: 'Owner action unavailable' } } })
  assert.equal(v.closes(), 1)
})

test('stale generation: a new owner lease while the close is pending closes locally', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState(), acks: {} })
  v.clickClose()
  assert.equal(v.commands()[0].generation, 'g1')
  v.receive({ generation: 'g2', state: ownerState(), acks: {} })
  assert.equal(v.closes(), 1)
})

test('command timeout: no answer within the shared 16 s button timeout closes locally', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState(), acks: {} })
  v.clickClose()
  assert.equal(v.close.disabled, true, 'pending like the other buttons')
  assert.equal(v.close.getAttribute('aria-busy'), 'true')
  v.advance(15_999)
  assert.equal(v.closes(), 0)
  v.advance(1)
  assert.equal(v.closes(), 1)
  assert.equal(v.bubble(), 'Action timed out')
})

test('happy path: the owner hides the pet; no local close and no second command', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState(), acks: {} })
  v.clickClose()
  v.close.disabled = false; v.clickClose()  // even a forced second click is ignored while pending
  assert.equal(v.commands().length, 1, 'one hidePet')
  const [command] = v.commands()
  assert.deepEqual([command.action, command.generation], ['hidePet', 'g1'])
  v.receive({ generation: 'g1', state: ownerState({ petVisible: false }), acks: { [command.id]: { ok: true } } })
  assert.equal(v.close.disabled, false, 'pending cleared')
  v.advance(60_000)
  assert.equal(v.closes(), 0, 'no double close after the owner answered')
})

test('the hidden pet (bot windows only) settles a pending close without closing the bots', () => {
  const v = view()
  v.receive({ generation: 'g1', state: ownerState({ bots: [{ id: 'alpha' }] }), acks: {} })
  v.clickClose()
  v.receive({ generation: 'g1', state: ownerState({ petVisible: false, bots: [{ id: 'alpha' }] }), acks: {} })
  v.advance(60_000)
  assert.equal(v.closes(), 0, 'the owner already hid the pet; the bot windows stay')
})

// The window size per Pets-panel size is native_platform.scaled_window: 100% = 384x320.
const scaledWindow = size => { const f = size / 100; return [Math.round(140 + 153.6 * f + 90.4), Math.round(80 + 166.4 * f + 73.6)] }

test('X hit region: the close button rectangle is part of the input shape at 100% and at larger pet sizes', () => {
  // POPOUT_SHAPE_DUMP: tests/test_popout_close.py replays these shapes through the real
  // normalize_regions and models clicks at output scale 1.6 (eDP-1 on the Legion).
  const dump = []
  for (const petSize of [100, 150, 200]) {
    const [width, height] = scaledWindow(petSize)
    const v = view({ width, height })
    const sheet = 'data:image/webp;base64,AAAA'
    v.receive({ generation: 'g1', state: ownerState({ petSize, pet: { sprite: sheet } }), acks: {} })
    v.advance(2000)  // a few animation frames: the view measures the visible art and re-lays out
    const r = v.close.getBoundingClientRect()
    assert.equal(v.close.style.visibility, 'visible', 'X visible at ' + width)
    const inside = (x, y) => v.shape().some(([l, t, w, h]) => l <= x && x < l + w && t <= y && y < t + h)
    assert.ok(inside(r.left + r.width / 2, r.top + r.height / 2), 'X centre takes clicks at ' + width)
    assert.ok(inside(r.left + 0.5, r.top + 0.5) && inside(r.left + r.width - 0.5, r.top + r.height - 0.5), 'X corners take clicks at ' + width)
    assert.ok(v.shape().length <= 8, 'the helper drops a shape with more than 8 rectangles')
    assert.ok(r.left >= 0 && r.top >= 0 && r.left + r.width <= width && r.top + r.height <= height, 'the helper clips regions to the window; the X lies inside it at ' + petSize + '%')
    dump.push({ petSize, width, height, close: [r.left, r.top, r.width, r.height], shape: v.shape() })
  }
  if (process.env.POPOUT_SHAPE_DUMP) fs.writeFileSync(process.env.POPOUT_SHAPE_DUMP, JSON.stringify(dump))
})

// ── Local owner transport (installCompanionTransport) ─────────────────────
// companion/connection/onEvent let one test run this transport and the hosted pump on shared state.
function localOwner({ bots = false, companion = {}, connection = { id: 'local' }, onEvent = () => {} } = {}) {
  let now = 1_000_000, serial = 0, owner = null, issued = 0, closedByUser = null
  const timers = new Map(), requests = [], contributions = []
  const broker = { helper: false, terminations: 0 }
  const close = () => { owner = null; if (broker.helper) { broker.helper = false; broker.terminations++ } }
  const auth = body => {
    if (owner && now - owner.pulse > 8000) close()
    if (!owner || body.token !== owner.token) {
      if (closedByUser && body.token === closedByUser) throw Error('410: {"detail":"Pop-out closed by the user"}')
      throw Error('401: {"detail":"Owner unavailable"}')
    }
  }
  const ops = {
    claim: () => { owner = { token: 't' + ++issued, generation: 'g' + issued, pulse: now }; return { token: owner.token, generation: owner.generation } },
    pulse: body => { auth(body); owner.pulse = now; return { generation: owner.generation, commands: [], helper: broker.helper, ...(closedByUser === owner.token ? { userClosed: true } : {}) } },
    launch: body => { auth(body); broker.helper = true; return { running: true, ready: true } },
    release: body => { auth(body); close(); return { released: true } },
  }
  const atom = value => ({ get: () => value })
  const ctx = { register: c => contributions.push(c), rest: async (url, options = {}) => { const op = url.split('/').pop(); requests.push(op); return ops[op](options.body || {}) } }
  const controller = { owner: () => null, startTarget: () => null, action: async () => {},
    snapshot: () => ({ lifecycle: 'idle', status: '', muted: false, bands: [], capabilities: ['bots'], botsEnabled: bots, bots: [] }) }
  class ClockDate extends Date { static now() { return now } }
  const scope = vm.createContext({
    host: { state: { connectionId: { get: () => connection.id }, profile: atom('default'), focusedSessionOwner: atom({ connectionId: 'local', profile: 'default' }) }, notify() {} },
    ctx, controller, petCompanion: companion, petAtomGet: a => a?.get?.(), petProfileKey: v => String(v ?? '') || 'default', petChat: null,
    botTracker: { enabled: () => bots, refresh: async () => {}, showing: () => false }, petBotsOnDesktop: () => bots,
    petPopOutHint: 'hint', sdk: {}, document: { documentElement: {} },
    window: { dispatchEvent: event => onEvent(event.type), getComputedStyle: () => ({ getPropertyValue: () => '' }) },
    CustomEvent: class { constructor(type) { this.type = type } }, Date: ClockDate,
    setTimeout: (fn, ms) => { timers.set(++serial, { fn, when: now + (ms || 0) }); return serial }, clearTimeout: id => timers.delete(id),
  })
  vm.runInContext(transport + '\nglobalThis.dispose = installCompanionTransport(ctx, controller)', scope)
  const flush = async () => { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)) }
  const advance = async ms => {
    const end = now + ms
    for (;;) {
      const next = [...timers].filter(([, t]) => t.when <= end).sort((a, b) => a[1].when - b[1].when)[0]
      if (!next) break
      now = next[1].when; timers.delete(next[0]); await next[1].fn(); await flush()
    }
    now = end
  }
  return {
    companion, requests, broker, flush, advance,
    open: async () => { await contributions.find(c => c.id === 'pet-pop-out').data.run(); await flush() },
    syncBots: async () => { await companion.syncBots(); await flush() },
    // The helper's local close: the broker remembers the token, then the helper exits and the lease ends.
    userCloses: ({ exit = true } = {}) => { closedByUser = owner.token; if (exit) close() },
    dispose: () => { try { scope.dispose() } catch {} },
  }
}

for (const exit of [true, false]) {
  test(`local owner: a user close ${exit ? 'after the helper exited (410)' : 'seen on a pulse before the exit'} ends the pop-out and never relaunches`, async () => {
    for (const bots of [false, true]) {
      const h = localOwner({ bots })
      try {
        await h.open()
        assert.deepEqual([h.companion.open, h.companion.helper], [true, true])
        h.userCloses({ exit })
        await h.advance(1000)
        assert.deepEqual([h.companion.open, h.companion.helper], [false, false], 'owner state follows the user close')
        await h.advance(30_000)
        assert.deepEqual(h.requests.filter(op => op === 'claim' || op === 'launch'), ['claim', 'launch'], 'no relaunch, no new lease (bots ' + bots + ')')
        assert.equal(h.broker.helper, false)
        await h.open()
        assert.equal(h.companion.open, true, 'an explicit pop-out afterwards still works')
      } finally { h.dispose() }
    }
  })
}

// ── Hosted owner (installHostedBots: windows on this machine for a remote chat) ──
function hostedOwner({ bots = true, companion = { hostWindows: true, wantPopOut: true } } = {}) {
  let now = 1_000_000, serial = 0, owner = null, issued = 0, closedByUser = null, helper = false
  const desk = { on: bots }
  const timers = new Map(), calls = [], listeners = {}, actions = []
  const auth = body => {
    if (!owner || body.token !== owner.token) {
      if (closedByUser && body.token === closedByUser) throw Error("Error invoking remote method 'hermes:api': Error: 410: {\"detail\":\"Pop-out closed by the user\"}")
      throw Error("Error invoking remote method 'hermes:api': Error: 401: {\"detail\":\"Owner unavailable\"}")
    }
  }
  let state = null
  const pending = []
  const broker = {
    '/companion/claim': () => { owner = { token: 't' + ++issued, generation: 'g' + issued }; return { ...owner } },
    '/companion/pulse': body => { auth(body); state = body.state; for (const a of body.acks || []) pending.splice(pending.findIndex(c => c.id === a.id), 1); return { generation: owner.generation, commands: [...pending], helper, ...(closedByUser === owner.token ? { userClosed: true } : {}) } },
    '/companion/launch': body => { auth(body); helper = true; return { running: true, ready: true } },
    '/companion/release': body => { auth(body); owner = null; helper = false; return { released: true, ...(closedByUser === body.token ? { userClosed: true } : {}) } },
    '/companion/host/image': body => { auth(body); return { ok: true } },
    '/companion/pet-sprite': () => ({ spriteId: 'a'.repeat(64), sprite: 'data:image/webp;base64,AAAA', slug: 'pet' }),
    '/companion/capabilities': () => ({ desktopWindows: true, rendererHost: true }),
  }
  // Mirrors the broker's command gate: an action the presentation does not advertise is refused.
  const command = action => {
    if (!state || !owner) throw Error('410 Voice owner disconnected')
    if (!['botChat', 'botDismiss'].includes(action) && !state.capabilities.includes(action)) throw Error('409 Action unavailable')
    pending.push({ id: 'c' + ++serial, generation: owner.generation, action })
  }
  const atom = value => ({ get: () => value })
  const window = {
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn) }, removeEventListener() {},
    dispatchEvent: event => { for (const fn of listeners[event.type] || []) fn(event) },
  }
  class ClockDate extends Date { static now() { return now } }
  const scope = vm.createContext({
    window, host: { state: { connectionId: atom('remote-a'), profile: atom('default') } },
    ctx: { storage: { get: () => null, set() {} }, rest: async () => ({ bots: {} }) },
    petCompanion: companion, petAtomGet: a => a?.get?.(), petProfileKey: v => String(v ?? '') || 'default',
    petHostBridge: async (path, body) => { calls.push(path); return broker[path](body) }, probeHostWindows: () => Promise.resolve(true),
    petBotConnection: () => 'remote-a', petBotPlacement: () => 'desktop', petSizes: { pet: 100, bots: 100 }, petBotReset: 0,
    botTracker: { enabled: () => desk.on, bots: () => [], showing: () => false },
    liveController: { snapshot: () => ({ lifecycle: 'idle', status: '', bands: [], capabilities: ['chat', 'bots'], muted: false }),
      action: async c => { actions.push(c.action); if (c.action === 'hidePet') { companion.wantPopOut = false; window.dispatchEvent({ type: 'talk-desktop:bots' }) } } },
    HOST_POLL_MS: 2000, HOST_FETCH_MS: 8000, CustomEvent: class { constructor(type) { this.type = type } }, Date: ClockDate,
    setTimeout: (fn, ms) => { timers.set(++serial, { fn, when: now + (ms || 0) }); return serial }, clearTimeout: id => timers.delete(id),
  })
  vm.runInContext(hosted + '\nglobalThis.dispose = installHostedBots(ctx)', scope)
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }
  const advance = async ms => {
    const end = now + ms
    for (;;) {
      const next = [...timers].filter(([, t]) => t.when <= end).sort((a, b) => a[1].when - b[1].when)[0]
      if (!next) break
      now = next[1].when; timers.delete(next[0]); await next[1].fn(); await flush()
    }
    now = end
  }
  return {
    companion, calls, actions, advance, flush, command, state: () => state, helper: () => helper,
    claims: () => calls.filter(p => p === '/companion/claim').length,
    // reaped:false = the broker recorded the close but watch() has not reaped the helper yet.
    userCloses: ({ reaped = true } = {}) => { closedByUser = owner.token; if (reaped) { owner = null; helper = false } },
    desk, emit: type => window.dispatchEvent({ type }),
    dispose: () => { try { scope.dispose() } catch {} },
  }
}

test('hosted owner: the presentation offers hidePet, so the X reaches the owner and hides the pet', async () => {
  const h = hostedOwner()
  try {
    await h.flush(); await h.advance(2000)
    assert.equal(h.helper(), true)
    assert.ok(h.state().capabilities.includes('hidePet'), 'hidePet is advertised: ' + JSON.stringify(h.state().capabilities))
    h.command('hidePet')
    await h.advance(4000)
    assert.deepEqual(h.actions, ['hidePet'], 'the owner ran hidePet once')
    assert.equal(h.companion.wantPopOut, false)
    assert.equal(h.state().petVisible, false, 'the helper is told to hide the pet; bot windows stay')
  } finally { h.dispose() }
})

test('hosted owner: a user close is final; the pump does not re-claim or relaunch the windows', async () => {
  const h = hostedOwner()
  try {
    await h.flush(); await h.advance(2000)
    assert.equal(h.claims(), 1)
    h.userCloses()
    await h.advance(30_000)
    assert.equal(h.claims(), 1, 'no new lease after the user closed the pop-out')
    assert.equal(h.helper(), false)
    assert.deepEqual([h.companion.wantPopOut, h.companion.open], [false, false])
  } finally { h.dispose() }
})

test('hosted owner: a release that lands before the helper is reaped still keeps the user close (no re-claim)', async () => {
  const h = hostedOwner()
  try {
    await h.flush(); await h.advance(2000)
    assert.equal(h.claims(), 1)
    h.userCloses({ reaped: false })
    // Roster/connection churn: the owner stops hosting for a moment and releases before its next pulse.
    h.desk.on = false; h.companion.wantPopOut = false; h.emit('talk-desktop:bots'); await h.flush()
    assert.ok(h.calls.includes('/companion/release'))
    h.desk.on = true; h.emit('talk-desktop:bots')
    await h.advance(30_000)
    assert.equal(h.claims(), 1, 'the release reply (userClosed) latched the close')
    assert.equal(h.companion.userClosed, true)
  } finally { h.dispose() }
})

// Cross-transport: an X close on a local pop-out must survive a switch to a chat on another connection.
// Both transports run on one shared petCompanion; the hosted pump must not claim or launch the windows
// the user closed until an explicit reopen.
for (const reopen of ['pop-out', 'bots']) {
  test(`local X close then a switch to a remote chat with desktop bots: no claim or launch until an explicit ${reopen} reopen`, async () => {
    const shared = { hostWindows: true }
    const connection = { id: 'local' }
    let remote = null
    const local = localOwner({ bots: true, companion: shared, connection, onEvent: type => remote?.emit(type) })
    try {
      await local.open()
      assert.deepEqual([shared.open, shared.helper], [true, true])
      local.userCloses()
      await local.advance(2000)
      assert.deepEqual([shared.open, shared.helper, shared.userClosed, shared.wantPopOut], [false, false, true, false], 'the local close latches on the shared state')
      // Hermes switches to a chat on another connection; no user action follows.
      connection.id = 'remote-a'
      remote = hostedOwner({ bots: true, companion: shared })
      await remote.flush(); await remote.advance(30_000)
      remote.emit('talk-desktop:state'); remote.emit('talk-desktop:bots'); await remote.advance(10_000)
      assert.equal(remote.claims(), 0, 'no hosted lease for windows the user closed')
      assert.equal(remote.helper(), false, 'no hosted helper')
      assert.ok(!remote.calls.includes('/companion/launch'))
      // An explicit reopen on the remote chat goes through the real launch() and hosts the windows again.
      if (reopen === 'pop-out') await local.open()
      else await local.syncBots()
      await remote.flush(); await remote.advance(4000)
      assert.equal(shared.userClosed, false, 'the explicit reopen clears the latch')
      assert.equal(remote.claims(), 1, 'the reopen claims a hosted lease')
      assert.equal(remote.helper(), true)
      assert.equal(remote.state()?.petVisible, reopen === 'pop-out', 'the pet comes back only for a pop-out')
    } finally { local.dispose(); remote?.dispose() }
  })
}

test('control: a switch to a remote chat without a user close still hosts the bot windows there', async () => {
  const shared = { hostWindows: true }
  const connection = { id: 'local' }
  let remote = null
  const local = localOwner({ bots: true, companion: shared, connection, onEvent: type => remote?.emit(type) })
  try {
    await local.open()
    connection.id = 'remote-a'
    remote = hostedOwner({ bots: true, companion: shared })
    await remote.flush(); await remote.advance(4000)
    assert.notEqual(shared.userClosed, true)
    assert.equal(remote.claims(), 1, 'without a user close the bot windows follow the chat')
    assert.equal(remote.helper(), true)
  } finally { local.dispose(); remote?.dispose() }
})
