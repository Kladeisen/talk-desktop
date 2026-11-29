// Live updates during a voice call: the call speaks what happens in its linked chat (plan t_dbf4d131).
// Slices the real announcer code out of desktop/plugin.js (or $TALK_TEST_PLUGIN) and runs it in node:vm
// with fakes: event tap, channel (records every send), clock + timers (no real sleeps), bus
// (spkUser / spkBot) and the Kanban API. No npm deps, no browser, no network.
//
// Run strict (a passing todo is an error): bash tools/live-updates-test.sh
// Plain run:                               node --test tools/live-updates-test.mjs
//
// Contract for the implementation (card L2), so these cases can drive it unchanged:
// - `function installLiveUpdates(ctx, channel, eng, call, kanbanSpoken)` lives in the Kanban announcer
//   section (between the markers SECTION_KANBAN and SECTION_END below) or anywhere else as a top-level
//   function; it returns its release function (or an object the call site releases).
// - It is wired in both call sites: the block that runs from `const kanbanSpoken = new Map()` to the
//   `hold(installSubagentAnnouncer(` line, in the WebRTC path (`dc`) and the channel-adapter path
//   (`channel`). The harness runs that block as written, with `ctx, dc, channel, eng, call, hold, alive,
//   live, log` in scope. Keep all live-update wiring inside it.
// - Tunables, read from the source when declared as `const NAME = <numeric expression>` (e.g. `10 * 60_000`;
//   a non-constant right-hand side fails the run): LIVE_QUIET_MS (1500),
//   LIVE_MERGE_MS (10000), LIVE_MIN_GAP_MS (20000), LIVE_EXPIRY_MS (600000), LIVE_ITEM_CHARS (600),
//   LIVE_DELIVERY_CHARS (1200).
// - Turn-taking is observed through `bus.spkUser` / `bus.spkBot` (changed with `bus.set`, which also
//   dispatches `talk-desktop:state` on window, as the real bus does). Response-in-progress gating is
//   engine-specific and reported by L2, not asserted here.
// - Shared state between delegateToChat and the queue must live in the "Voice → Chat" region (from
//   `const sleep = ms =>` to `async function runVoiceTool(`) or the Kanban section, both sliced whole.
//   Helpers elsewhere are sliced by name (SLICE_BY_NAME); extend that list if L2 adds one, never weaken a case.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PLUGIN_JS = process.env.TALK_TEST_PLUGIN || fileURLToPath(new URL('../desktop/plugin.js', import.meta.url))
const src = readFileSync(PLUGIN_JS, 'utf8')
const L2 = 't_dbf4d131 L2'

// ── slicing (style of tools/board-watcher-test.mjs; a missing marker names itself) ───────────────────
const has = marker => src.indexOf(marker) !== -1
function must(i, marker) { if (i === -1) throw new Error(`marker not found in ${PLUGIN_JS.split('/').pop()}: ${marker}`); return i }
function sliceLine(prefix) {
  const i = must(src.indexOf('\n' + prefix), prefix)
  return src.slice(i + 1, src.indexOf('\n', i + 1))
}
function fnStart(name) {
  for (const kw of ['\nfunction ', '\nasync function ']) { const i = src.indexOf(kw + name + '('); if (i !== -1) return i }
  return -1
}
function sliceFn(name) {
  const i = must(fnStart(name), `function ${name}(`)
  const end = must(src.indexOf('\n}\n', i + 1), `closing brace of ${name}`)
  return src.slice(i + 1, end + 2)
}
function sliceRegion(from, to) {
  const i = must(src.indexOf(from), from)
  const j = must(src.indexOf(to, i + from.length), to)
  return [i, src.slice(i, j)]
}
const SECTION_KANBAN = '// ── Kanban announcer'
const SECTION_END = '// ── Animation loop'
const VOICE_FROM = '\nconst sleep = ms =>'
const VOICE_TO = '\nasync function runVoiceTool('
const SLICE_BY_NAME = ['_plainForVoice', '_liveSend', 'voiceCall']
const OPTIONAL_BY_NAME = ['installLiveUpdates', '_speakable']
const CALL_FROM = 'const kanbanSpoken = new Map()'
const CALL_TO = 'hold(installSubagentAnnouncer('

// The two call-site blocks (WebRTC first, then the channel adapter), each as the lines written.
function callSites() {
  const out = []
  let at = 0
  for (;;) {
    const i = src.indexOf(CALL_FROM, at)
    if (i === -1) break
    const j = must(src.indexOf(CALL_TO, i), CALL_TO + ' after ' + CALL_FROM)
    out.push(src.slice(src.lastIndexOf('\n', i) + 1, src.indexOf('\n', j)))
    at = j
  }
  if (out.length < 2) throw new Error(`marker not found twice in plugin.js: ${CALL_FROM} … ${CALL_TO} (WebRTC and channel-adapter call sites)`)
  return out.slice(0, 2)
}

function pluginCode() {
  const [kAt, kanban] = sliceRegion(SECTION_KANBAN, SECTION_END)
  const [, voice] = sliceRegion(VOICE_FROM, VOICE_TO)
  const parts = [sliceLine('const petAtomGet'), sliceLine('const petProfileKey'), sliceLine('const _liveChannels'),
    voice, ...SLICE_BY_NAME.map(sliceFn), kanban]
  for (const n of OPTIONAL_BY_NAME) {
    const i = fnStart(n)
    if (i !== -1 && !(i >= kAt && i < kAt + kanban.length)) parts.push(sliceFn(n))
  }
  const sites = callSites()
  const wrap = body => '(function (ctx, dc, channel, eng, call, hold, alive, live, log) {\n' + body +
    '\n  return { kanbanSpoken, wired: ' + JSON.stringify(/installLiveUpdates\(/.test(body)) + ' }\n})'
  parts.push('globalThis.__sites = { webrtc: ' + wrap(sites[0]) + ', socket: ' + wrap(sites[1]) + ' }')
  parts.push('globalThis.__api = { delegateToChat, ownedByCall, voiceCall, ' +
    'installLiveUpdates: typeof installLiveUpdates === "function" ? installLiveUpdates : null }')
  return parts.join('\n')
}
const CODE = pluginCode()

// A tunable is read from its whole declaration (`const LIVE_EXPIRY_MS = 10 * 60_000` is 600000, not 10).
// Only numeric literals, + - * / and parentheses are evaluated; any other right-hand side fails loudly
// instead of silently falling back to the default.
function tunable(name, dflt) {
  const m = new RegExp('\\bconst ' + name + '\\s*=\\s*([^;\\n]*?)\\s*(?:;|//|\\n|$)').exec(src)
  if (!m) return dflt
  const expr = m[1].replace(/(\d)_(?=\d)/g, '$1')
  if (!/^[\d\s.+\-*/()]+$/.test(expr)) throw new Error(`tunable ${name} is not a constant numeric expression: ${m[1]}`)
  const v = Function('"use strict"; return (' + expr + ')')()
  if (!Number.isFinite(v) || v <= 0) throw new Error(`tunable ${name} evaluates to ${v}: ${m[1]}`)
  return v
}
const QUIET = tunable('LIVE_QUIET_MS', 1500)
const MERGE = tunable('LIVE_MERGE_MS', 10000)
const MIN_GAP = tunable('LIVE_MIN_GAP_MS', 20000)
const EXPIRY = tunable('LIVE_EXPIRY_MS', 600000)
const ITEM_CAP = tunable('LIVE_ITEM_CHARS', 600)
const DELIVERY_CAP = tunable('LIVE_DELIVERY_CHARS', 1200)
const SLACK = 1000 // a queue may check on a timer; it must deliver within QUIET + SLACK

// ── scrub assertion ───────────────────────────────────────────────────────────────────────
const SCRUB = [/\bt_[0-9a-f]{4,}\b/, /\blocal-[0-9a-f]{8,}/, /\b[0-9a-f]{7,}\b/, /(?:^|\s)[~.]?\/[\w.-]+\//, /https?:\/\//]
function assertSpeakable(text, what = 'delivered text') {
  for (const re of SCRUB) assert.ok(!re.test(text), `${what} matches ${re}: ${JSON.stringify(text)}`)
}

// ── fakes ────────────────────────────────────────────────────────────────────────────────
const OWNER = { runtimeId: 'sess-owner', profile: 'default', connection: 'local', storedId: 'stored-owner' }
const STAMP = { session_id: OWNER.runtimeId, profile: OWNER.profile, connectionId: OWNER.connection }
const T0 = 1_800_000_000_000
const atom = v => ({ get: () => v, set: n => { v = n } })

function env({ eng = 'codex', site = 'socket', boards = { b: [] }, current = 'b', extraBackends = {} } = {}) {
  // clock + timers
  const clock = { now: T0 }
  let seq = 0
  const timers = new Map()
  const addTimer = (fn, ms, every) => { const id = ++seq; timers.set(id, { fn, due: clock.now + Math.max(0, Number(ms) || 0), every, seq: id }); return id }
  const RealDate = Date
  class FakeDate extends RealDate { constructor(...a) { a.length ? super(...a) : super(clock.now) } static now() { return clock.now } }

  // Kanban API: one board set per backend (connectionId)
  const backends = { local: { boards, current }, ...extraBackends }
  const events = {} // `${conn}\0${board}\0${id}` -> [{ id, kind, payload, created_at }]
  let evSeq = 0
  const evKey = (conn, b, id) => conn + '\u0000' + b + '\u0000' + id
  const pushEvent = (conn, b, id, kind, payload = null) => {
    const k = evKey(conn, b, id)
    ;(events[k] ||= []).push({ id: ++evSeq, kind, payload, created_at: clock.now / 1000 })
  }
  for (const [conn, be] of Object.entries(backends)) for (const [b, tasks] of Object.entries(be.boards)) for (const t of tasks) pushEvent(conn, b, t.id, 'created')
  const apiCalls = []
  const api = req => {
    apiCalls.push(req)
    const be = backends[req.connectionId || 'local']
    if (!be) return Promise.reject(new Error('no backend ' + req.connectionId))
    const p = String(req.path).replace('/api/plugins/kanban', '')
    const slug = decodeURIComponent((/[?&]board=([^&]*)/.exec(p) || [])[1] || '')
    if (p === '/boards') return Promise.resolve({ boards: Object.keys(be.boards).map(s => ({ slug: s })), current: be.current })
    if (p.startsWith('/board?')) {
      if (!be.boards[slug]) return Promise.reject(new Error('404'))
      return Promise.resolve({ columns: [{ name: 'all', tasks: be.boards[slug].map(t => ({ ...t })) }] })
    }
    const m = /^\/tasks\/([^?]+)/.exec(p)
    if (m) {
      const id = decodeURIComponent(m[1]), t = (be.boards[slug] || []).find(x => x.id === id)
      if (!t) return Promise.reject(new Error('404'))
      return Promise.resolve({ task: { ...t }, events: (events[evKey(req.connectionId || 'local', slug, id)] || []).map(e => ({ ...e })) })
    }
    return Promise.reject(new Error('unknown path ' + p))
  }
  const kanban = {
    move(b, id, status, extra = {}, conn = 'local') {
      const t = backends[conn].boards[b].find(x => x.id === id)
      Object.assign(t, { status }, extra)
      pushEvent(conn, b, id, status === 'done' ? 'completed' : status === 'blocked' ? 'blocked' : 'status',
        status === 'blocked' ? { reason: extra.reason || '', kind: extra.kind || '' } : { status })
    },
    file(b, task, conn = 'local') { backends[conn].boards[b].push({ status: 'todo', assignee: 'worker', ...task }); pushEvent(conn, b, task.id, 'created') },
  }

  // event tap
  const handlers = new Map()
  const ctx = { onEvent: (name, fn) => { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(fn); return () => handlers.get(name).delete(fn) } }
  const emit = (name, ev) => { for (const fn of [...(handlers.get(name) || [])]) fn(ev) }

  // window + bus
  const winListeners = new Map()
  class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail } }
  const window = {
    hermesDesktop: { api },
    addEventListener: (t, fn) => { if (!winListeners.has(t)) winListeners.set(t, new Set()); winListeners.get(t).add(fn) },
    removeEventListener: (t, fn) => winListeners.get(t)?.delete(fn),
    dispatchEvent: e => { for (const fn of [...(winListeners.get(e.type) || [])]) try { fn(e) } catch {} ; return true },
  }
  const bus = {
    live: true, stage: 'connected', micLevel: 0, remoteLevel: 0, widget: true, err: '', muted: false,
    bands: [0, 0, 0, 0, 0, 0], remBands: [0, 0, 0, 0, 0, 0], transcriptRev: 0, spkUser: false, spkBot: false, botName: '',
    emit() { window.dispatchEvent(new CustomEvent('talk-desktop:state', { detail: { spkUser: this.spkUser, spkBot: this.spkBot, live: this.live } })) },
    set(patch) { Object.assign(this, patch); this.emit() },
  }

  // channel
  const channel = {
    readyState: 'open', sent: [],
    send(raw) { if (channel.readyState !== 'open') throw new Error('closed channel'); channel.sent.push({ at: clock.now, msg: JSON.parse(raw) }) },
  }

  const rows = [] // transcript rows pushed by the plugin
  const submits = []
  const sandbox = {
    console, Date: FakeDate, window, CustomEvent, bus,
    host: { state: { connectionId: atom('local'), profile: atom('default'), focusedSessionProfile: atom(OWNER.profile) },
      request: async (method, params) => { submits.push({ method, ...params }) }, notify: () => {} },
    transcript: [], petChat: null, liveController: null, associatePetChat: () => {},
    pushTranscript: (role, text) => rows.push({ at: clock.now, role, text: String(text) }),
    setTimeout: (fn, ms) => addTimer(fn, ms, 0), clearTimeout: id => { timers.delete(id) },
    setInterval: (fn, ms) => addTimer(fn, ms, Math.max(1, Number(ms) || 1)), clearInterval: id => { timers.delete(id) },
    queueMicrotask,
  }
  vm.createContext(sandbox)
  vm.runInContext(CODE, sandbox, { filename: 'plugin.js (sliced)' })
  const { delegateToChat, voiceCall } = sandbox.__api

  const drain = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)) }
  const advance = async ms => {
    const target = clock.now + ms
    for (;;) {
      await drain()
      let next = null
      for (const [id, t] of timers) if (t.due <= target && (!next || t.due < next.t.due || (t.due === next.t.due && t.seq < next.t.seq))) next = { id, t }
      if (!next) break
      clock.now = Math.max(clock.now, next.t.due)
      if (next.t.every) { next.t.due = clock.now + next.t.every; next.t.seq = ++seq } else timers.delete(next.id)
      try { next.t.fn() } catch {}
    }
    clock.now = target
    await drain()
  }

  const call = voiceCall(OWNER)
  const live = eng === 'hermes-live' ? { ended: false } : null
  const wired = sandbox.__sites[site](ctx, channel, channel, eng, call, call.hold, call.alive, live, () => {})
  // A queue that exists but is not wired at the call site is still exercised (wiring is its own case).
  if (!wired.wired && sandbox.__api.installLiveUpdates) call.hold(sandbox.__api.installLiveUpdates(ctx, channel, eng, call, wired.kanbanSpoken))

  // Deliveries: one per background notice, whatever the engine's transport.
  const deliveries = () => {
    const out = []
    for (const { at, msg } of channel.sent) {
      if (msg.type === 'session.context.append') out.push({ at, text: (msg.content || []).map(c => c.text || '').join('') })
      else if (msg.type === 'conversation.item.create' && msg.item?.role === 'system') out.push({ at, text: (msg.item.content || []).map(c => c.text || '').join('') })
      else if (msg.type === 'session.commentary.append') {
        const last = out[out.length - 1]
        if (last && last.at === at && last.commentary) last.text += msg.content
        else out.push({ at, text: String(msg.content || ''), commentary: true })
      }
    }
    return out
  }
  const sysRows = () => rows.filter(r => r.role === 'sys')
  const stamp = (o = {}) => ({ ...STAMP, ...o })
  const chat = {
    notice: (text, o = {}) => emit('status.update', { ...stamp(o), payload: { kind: o.kind || 'process', text, session_id: (o.session_id ?? STAMP.session_id) } }),
    status: (kind, text, o = {}) => emit('status.update', { ...stamp(o), payload: { kind, text } }),
    start: (o = {}) => emit('message.start', { ...stamp(o), payload: { session_id: o.session_id ?? STAMP.session_id } }),
    delta: (piece, o = {}) => emit('message.delta', { ...stamp(o), delta: piece, payload: { text: piece, session_id: o.session_id ?? STAMP.session_id } }),
    complete: (text, o = {}) => emit('message.complete', { ...stamp(o), text, payload: { text, session_id: o.session_id ?? STAMP.session_id } }),
    subagent: (p, o = {}) => emit('subagent.complete', { ...stamp(o), payload: p }),
    // A whole assistant turn: start, a few deltas, complete.
    async turn(text, o = {}, gapMs = 200) {
      chat.start(o)
      for (const piece of text.match(/.{1,40}/gs) || []) { chat.delta(piece, o); await advance(gapMs) }
      chat.complete(text, o)
    },
  }
  return { clock, advance, drain, channel, deliveries, rows, sysRows, chat, kanban, bus, call, sandbox, delegateToChat, ctx, apiCalls, submits, backends }
}
const texts = h => h.deliveries().map(d => d.text)
const card = (id, title, extra = {}) => ({ id, title, status: 'running', assignee: 'worker', ...extra })

// ════════════════════════════════════════════════════════════════════════════════════════════
// Passing on master (normal tests): filtering, noise, grunt, hang-up, topology, transport.
// ════════════════════════════════════════════════════════════════════════════════════════════

test('filter: another chat, profile or connection is never spoken (notice, turn, sub-agent)', async () => {
  const h = env({ boards: { b: [card('t_1', 'Deploy script')] } })
  await h.drain()
  h.kanban.move('b', 't_1', 'done')
  for (const other of [{ session_id: 'sess-other' }, { profile: 'worker' }, { connectionId: 'ssh-thinkpad' }, { session_id: '' }, { connectionId: '' }]) {
    h.chat.notice('✔ [b] @worker Kanban t_1 done — Shipped', other)
    await h.chat.turn('Another chat finished its work.', other)
    h.chat.subagent({ subagent_id: 'sa-' + JSON.stringify(other), goal: 'other goal', status: 'completed', summary: 'Other result.' }, other)
  }
  await h.advance(5000) // before the board poll at 15 s
  assert.deepEqual(texts(h), [])
})

test('noise: heartbeat and loop status updates and non-card notices are never spoken', async () => {
  const h = env()
  await h.drain()
  h.chat.status('heartbeat', '♥ heartbeat #3 firing…')
  h.chat.status('loop', '↻ loop iteration 2 of 5')
  h.chat.status('process', 'Running tests…')
  h.chat.status('process', 'Background process finished: npm test')
  await h.advance(60000)
  assert.deepEqual(texts(h), [])
})

test('noise: message.delta alone and an empty message.complete are never spoken', async () => {
  const h = env()
  await h.drain()
  h.chat.start(); h.chat.delta('Partial words that never complete')
  await h.advance(30000)
  h.chat.complete('   ')
  h.chat.complete('')
  await h.advance(60000)
  assert.deepEqual(texts(h), [])
})

test('grunt: a grunt card moving to done or filed new is not spoken', async () => {
  const h = env({ boards: { b: [card('t_9', 'Sub step', { assignee: 'grunt' })] } })
  await h.drain()                                                  // baseline
  h.kanban.move('b', 't_9', 'done')
  h.kanban.file('b', { id: 't_10', title: 'Another sub step', assignee: 'grunt' })
  await h.advance(60000)
  assert.deepEqual(texts(h), [])
})

test('reply returned as delegateToChat tool output is not spoken again', async () => {
  const h = env()
  await h.drain()
  const out = h.delegateToChat('please check the build', OWNER, h.ctx)
  await h.advance(2000)
  assert.equal(h.submits.length, 1, 'the request went to the owner chat')
  await h.chat.turn('The build is green and the release notes are written.')
  const reply = await Promise.race([out, h.advance(1000).then(() => 'still pending')])
  assert.equal(reply, 'The build is green and the release notes are written.')
  await h.advance(120000)
  assert.ok(!texts(h).some(t => /release notes/.test(t)), 'tool output spoken a second time: ' + texts(h).join(' | '))
})

test('hang-up: nothing is sent after the call ends, even with items pending and the channel still open', async () => {
  const h = env({ boards: { b: [card('t_1', 'Deploy script'), card('t_2', 'Write docs')] } })
  await h.drain()
  h.bus.set({ spkUser: true })                                     // the queue (L2) holds everything
  h.kanban.move('b', 't_1', 'done')
  h.chat.notice('✔ [b] @worker Kanban t_1 done — Shipped')
  await h.chat.turn('I finished the deploy script.')
  h.chat.subagent({ subagent_id: 'sa1', goal: 'check logs', status: 'completed', summary: 'Logs are clean.' })
  await h.advance(2000)
  const before = h.channel.sent.length
  h.call.close('hangup')
  assert.equal(h.call.active, false)
  h.bus.set({ spkUser: false })
  h.kanban.move('b', 't_2', 'done')                                // would be seen by the next poll
  h.chat.notice('✔ [b] @worker Kanban t_2 done — Docs')
  await h.chat.turn('Docs are written too.')
  h.chat.subagent({ subagent_id: 'sa2', goal: 'more', status: 'completed', summary: 'More.' })
  await h.advance(15 * 60000)
  assert.equal(h.channel.sent.length, before, 'sent after hang-up: ' + JSON.stringify(h.channel.sent.slice(before).map(s => s.msg.type)))
})

test('topology: after a backend switch mid-call, a Kanban notice is spoken only when stamped with the owner\'s connection', async () => {
  const h = env({ boards: { b: [card('t_1', 'Deploy script')] }, extraBackends: { 'ssh-thinkpad': { boards: { b: [card('t_1', 'Remote card')] }, current: 'b' } } })
  await h.drain()
  h.sandbox.host.state.connectionId = atom('ssh-thinkpad')          // the user switches the window's backend
  h.kanban.move('b', 't_1', 'done', {}, 'ssh-thinkpad')
  h.chat.notice('✔ [b] @worker Kanban t_1 done — Remote', { connectionId: 'ssh-thinkpad' })
  await h.advance(14000)
  assert.deepEqual(texts(h), [], 'same session id on another connection')
  h.kanban.move('b', 't_1', 'done')
  h.chat.notice('✔ [b] @worker Kanban t_1 done — Local', { connectionId: 'local' })
  await h.advance(MERGE + QUIET + SLACK + 1000)
  assert.equal(texts(h).filter(t => /Local|Deploy script/.test(t)).length, 1, texts(h).join(' | '))
})

test('notices: done, blocked, gave up and crashed notices for the owner chat are spoken (once each)', async () => {
  const h = env({ boards: { b: [card('t_1', 'One'), card('t_2', 'Two'), card('t_3', 'Three'), card('t_4', 'Four')] } })
  await h.drain()
  h.kanban.move('b', 't_1', 'done'); h.chat.notice('✔ [b] @worker Kanban t_1 done — Finished one')
  await h.advance(MIN_GAP + MERGE + QUIET + SLACK)
  h.kanban.move('b', 't_2', 'blocked'); h.chat.notice('⏸ [b] @worker Kanban t_2 blocked: waiting on a dependency')
  await h.advance(MIN_GAP + MERGE + QUIET + SLACK)
  h.kanban.move('b', 't_3', 'blocked'); h.chat.notice('✖ [b] Kanban t_3 gave up after repeated spawn failures')
  await h.advance(MIN_GAP + MERGE + QUIET + SLACK)
  h.chat.notice('✖ [b] Kanban t_4 worker crashed (pid gone); dispatcher will retry')
  await h.advance(MIN_GAP + MERGE + QUIET + SLACK)
  const all = texts(h).join('\n')
  for (const re of [/one/i, /two|dependency/i, /three|gave up/i, /four|crash/i]) assert.match(all, re)
  assert.ok(h.deliveries().length <= 4, all)
})

for (const eng of ['codex', 'openai', 'hermes-live']) {
  test(`transport (${eng}): a notice goes out on the engine's own background channel`, async () => {
    const h = env({ eng, boards: { b: [card('t_1', 'Deploy script')] } })
    await h.drain()
    h.kanban.move('b', 't_1', 'done')
    h.chat.notice('✔ [b] @worker Kanban t_1 done — Shipped')
    await h.advance(MERGE + QUIET + SLACK)
    const types = h.channel.sent.map(s => s.msg.type)
    const want = { codex: ['session.context.append'], openai: ['conversation.item.create', 'response.create'], 'hermes-live': ['session.commentary.append'] }[eng]
    assert.deepEqual(types, want)
    assert.equal(h.deliveries().length, 1)
    assert.equal(h.sysRows().length, 1, 'one transcript row per delivery')
  })
}

// ════════════════════════════════════════════════════════════════════════════════════════════
// Todo until card L2 lands (installLiveUpdates). Each must fail on master.
// ════════════════════════════════════════════════════════════════════════════════════════════

test('wiring: installLiveUpdates(ctx, dc|channel, eng, call, kanbanSpoken) is installed in both call sites', { todo: L2 }, () => {
  must(fnStart('installLiveUpdates'), 'function installLiveUpdates(')
  const [webrtc, socket] = callSites()
  assert.match(webrtc, /installLiveUpdates\(ctx, dc, eng, call, kanbanSpoken\)/, 'WebRTC call site')
  assert.match(socket, /installLiveUpdates\(ctx, channel, eng, call, kanbanSpoken\)/, 'channel-adapter call site')
})

for (const site of ['socket', 'webrtc']) {
  test(`agent turn (${site}): an owner-chat assistant turn not started by voice is spoken once`, { todo: L2 }, async () => {
    const h = env({ site })
    await h.drain()
    await h.chat.turn('I finished the refactor and all tests pass.')
    await h.advance(QUIET + SLACK)
    assert.equal(h.deliveries().length, 1, texts(h).join(' | '))
    assert.match(texts(h)[0], /refactor/)
    await h.advance(5 * 60000)
    assert.equal(h.deliveries().length, 1, 'spoken once')
  })
}

test('agent turn: a reply landing after delegateToChat gave up (240 s) is spoken', { todo: L2 }, async () => {
  const h = env()
  await h.drain()
  const out = h.delegateToChat('run the long migration', OWNER, h.ctx)
  await h.advance(241000)
  assert.match(await out, /still working/)
  await h.chat.turn('The long migration finished; every table moved.')
  await h.advance(QUIET + SLACK)
  assert.equal(texts(h).filter(t => /migration/.test(t)).length, 1, texts(h).join(' | '))
})

test('noise: heartbeat / loop kinds are dropped even when their text looks like a card notice', { todo: L2 }, async () => {
  const h = env({ boards: { b: [card('t_1', 'Deploy script')] } })
  await h.drain()
  h.kanban.move('b', 't_1', 'done')
  h.chat.status('loop', '🔄 [b] @worker Kanban t_1 → done')
  h.chat.status('heartbeat', '✔ [b] @worker Kanban t_1 done — heartbeat echo')
  await h.advance(14000)                                           // before the board watcher's poll
  assert.deepEqual(texts(h), [], 'master speaks a card-shaped status.update whatever its kind')
})

test('scrub: an agent turn is spoken without card ids, session ids, hashes, paths, URLs, code or ledgers', { todo: L2 }, async () => {
  const h = env()
  await h.drain()
  await h.chat.turn([
    'I merged t_5c2d1d6b into the plan and the gate is green. See ~/projects/talk-desktop/desktop/plugin.js and https://example.com/pr/7 for details.',
    '',
    '```js\nconst zebraSentinel = 1\n```',
    '',
    '| quokkaLedger | state |', '|---|---|', '| t_aaaa1111 | done |',
    '',
    '- commit d7257ba36f',
    '- session local-ab3b697a19a817cb0776',
  ].join('\n'))
  await h.advance(QUIET + SLACK)
  assert.equal(h.deliveries().length, 1)
  assertSpeakable(texts(h)[0])
  assert.match(texts(h)[0], /merged/)
  assert.match(texts(h)[0], /not from the user/)
  assert.match(texts(h)[0], /identifiers/i, 'the instruction asks the model not to read identifiers aloud')
  assert.equal(h.sysRows().length, 1)
  assertSpeakable(h.sysRows()[0].text, 'transcript row')
  // Code blocks and table ledgers are removed whole, not just their ids: sentinels inside them must not
  // survive in what is sent or in the transcript, while the prose before them does.
  for (const [what, t] of [['delivered text', texts(h)[0]], ['transcript row', h.sysRows()[0].text]]) {
    assert.doesNotMatch(t, /zebraSentinel|const\s+\w+\s*=/, `${what} keeps the code block: ${JSON.stringify(t)}`)
    assert.doesNotMatch(t, /quokkaLedger|\|/, `${what} keeps the table ledger: ${JSON.stringify(t)}`)
    assert.doesNotMatch(t, /```/, `${what} keeps a code fence: ${JSON.stringify(t)}`)
  }
  assert.match(h.sysRows()[0].text, /merged/, 'transcript row keeps the prose')
  assert.match(h.sysRows()[0].text, /gate is green/, 'transcript row keeps the prose')
})

test('scrub: a Kanban notice is spoken by card title, never by id or hash', { todo: L2 }, async () => {
  const h = env({ boards: { 'talk-desktop': [card('t_569171a5', 'Small fixes')] }, current: 'talk-desktop' })
  await h.drain()
  h.kanban.move('talk-desktop', 't_569171a5', 'done', { latest_summary: 'Approved d836046. Tests pass.' })
  h.chat.notice('✔ [talk-desktop] @worker Kanban t_569171a5 done — Approved d836046. Tests pass.')
  await h.advance(MERGE + QUIET + SLACK + 20000)
  assert.equal(h.deliveries().length, 1, texts(h).join(' | '))
  assertSpeakable(texts(h)[0])
  assert.match(texts(h)[0], /Small fixes/)
})

test('scrub: board-watcher and sub-agent speech is scrubbed too', { todo: L2 }, async () => {
  const h = env({ boards: { b: [card('t_77aa', 'Release notes')] } })
  await h.drain()
  h.kanban.move('b', 't_77aa', 'done', { latest_summary: 'Merged 4f3e2d1c0b into master at ./desktop/plugin.js.' })
  await h.advance(15000)                                           // board watcher poll
  h.chat.subagent({ subagent_id: 'sa1', goal: 'audit the logs', status: 'completed', summary: 'Wrote /tmp/audit/report.md; see https://example.com/a and run 0123abcd9.' })
  await h.advance(MIN_GAP + MERGE + QUIET + SLACK)
  const all = texts(h)
  assert.ok(all.length >= 1)
  for (const t of all) assertSpeakable(t)
  assert.match(all.join('\n'), /Release notes/)
  assert.match(all.join('\n'), /audit/)
})

// The content actually sent = a delivery's text minus its fixed framing (the prompt text before the first item
// and after the last). The framing is measured by running the same flow with tiny marked turns; the long run
// must carry the very same framing strings, so extra text cannot hide in them. The caps are exact on what goes
// out on the channel (ITEM / DELIVERY chars, not one more), so clipping only the transcript cannot pass.
async function capsFlow(turnText) {
  const h = env()
  await h.drain()
  await h.chat.turn(turnText(0), {}, 1)
  await h.advance(QUIET + SLACK)
  h.bus.set({ spkUser: true })
  await h.advance(MIN_GAP)
  for (let k = 1; k <= 3; k++) await h.chat.turn(turnText(k), {}, 1)
  h.bus.set({ spkUser: false })
  await h.advance(MIN_GAP + QUIET + SLACK)
  return h
}
test('caps: one item at most ITEM chars, one delivery at most DELIVERY chars, measured on the sent content', { todo: L2 }, async () => {
  const words = ['alpha', 'bravo', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india']
  // One long comma-run sentence per turn (no full stop), so a "first two sentences" rule cannot shorten it.
  const long = k => 'Update ' + k + ' covers ' + Array.from({ length: 160 }, (_, i) => words[i % words.length] + ' step').join(', ')
  const tiny = k => 'Plover ' + k
  const small = await capsFlow(tiny), big = await capsFlow(long)
  for (const h of [small, big]) {
    assert.equal(h.deliveries().length, 2, 'one delivery, then the three held turns as one: ' + texts(h).map(t => t.length).join(', '))
    assert.equal(h.sysRows().length, 2, 'one transcript row per delivery')
  }
  const caps = [ITEM_CAP, DELIVERY_CAP], firstMark = [tiny(0), tiny(1)], lastMark = [tiny(0), tiny(3)]
  for (let n = 0; n < 2; n++) {
    const s = small.deliveries()[n].text, b = big.deliveries()[n].text
    const i = s.indexOf(firstMark[n]), j = s.lastIndexOf(lastMark[n])
    assert.ok(i >= 0 && j >= i, `delivery ${n}: tiny items not found in ${JSON.stringify(s)}`)
    const prefix = s.slice(0, i), suffix = s.slice(j + lastMark[n].length)
    assert.ok(b.length >= prefix.length + suffix.length && b.startsWith(prefix) && b.endsWith(suffix),
      `delivery ${n}: framing differs between the short and the long run`)
    // Separators between merged items lie between the markers, so they are content and count against the cap.
    const content = b.slice(prefix.length, b.length - suffix.length)
    assert.ok(content.length <= caps[n], `sent content of delivery ${n} is ${content.length} chars > ${caps[n]}`)
    assert.match(content, n === 0 ? /Update 0/ : /Update 1/, `delivery ${n} lost its material: ${JSON.stringify(content.slice(0, 80))}`)
    // The transcript row is the scrubbed text that was sent, not a separately clipped copy.
    const row = big.sysRows()[n].text
    assert.ok(row.length <= caps[n], `transcript row ${n} length ${row.length} > ${caps[n]}`)
    assert.ok(b.includes(row), `transcript row ${n} is not part of the sent text`)
    assert.ok(row.includes(content), `sent content of delivery ${n} is missing from its transcript row`)
  }
})

for (const flag of ['spkUser', 'spkBot']) {
  test(`turn-taking (${flag}): nothing is sent while it is set, and only ${QUIET} ms after it clears`, { todo: L2 }, async () => {
    const h = env({ boards: { b: [card('t_1', 'Deploy script')] } })
    await h.drain()
    h.bus.set({ [flag]: true })
    await h.chat.turn('The nightly build passed.')
    h.kanban.move('b', 't_1', 'done'); h.chat.notice('✔ [b] @worker Kanban t_1 done — Shipped')
    h.chat.subagent({ subagent_id: 'sa1', goal: 'check logs', status: 'completed', summary: 'Logs are clean.' })
    await h.advance(60000)
    assert.deepEqual(texts(h), [], 'cut in while ' + flag)
    h.bus.set({ [flag]: false })
    await h.advance(QUIET - 500)
    h.bus.set({ [flag]: true })                                    // talking again: the quiet window restarts
    await h.advance(QUIET + SLACK)
    assert.deepEqual(texts(h), [], 'cut in after a short pause')
    h.bus.set({ [flag]: false })
    await h.advance(QUIET - 100)
    assert.deepEqual(texts(h), [], `sent before ${QUIET} ms of quiet`)
    await h.advance(SLACK + 100)
    assert.equal(h.deliveries().length, 1, 'everything pending goes out as one delivery: ' + texts(h).join(' | '))
    const t = texts(h)[0]
    for (const re of [/nightly build/, /Deploy script/, /logs/i]) assert.match(t, re)
  })
}

test('merge: a Kanban notice followed within 10 s by the wake turn is one delivery holding both', { todo: L2 }, async () => {
  const h = env({ boards: { b: [card('t_1', 'Deploy script')] } })
  await h.drain()
  h.kanban.move('b', 't_1', 'done', { latest_summary: 'Shipped.' })
  h.chat.notice('✔ [b] @worker Kanban t_1 done — Shipped')
  await h.advance(3000)
  await h.chat.turn('The deploy script card is finished and I merged its work.', {}, 1000)
  await h.advance(60000)                                           // board poll at 15 s sees the same move
  assert.equal(h.deliveries().length, 1, texts(h).join(' | '))
  assert.match(texts(h)[0], /merged/)
  assert.match(texts(h)[0], /Deploy script/)
})

test('merge: with no wake turn a Kanban item waits LIVE_MERGE_MS, then goes out alone', { todo: L2 }, async () => {
  const h = env({ boards: { b: [card('t_1', 'Deploy script')] } })
  await h.drain()
  h.kanban.move('b', 't_1', 'done')
  h.chat.notice('✔ [b] @worker Kanban t_1 done — Shipped')
  await h.advance(MERGE - 500)
  assert.deepEqual(texts(h), [], 'did not wait for a wake turn')
  await h.advance(500 + QUIET + SLACK)
  assert.equal(h.deliveries().length, 1)
  assert.match(texts(h)[0], /Deploy script/)
})

test('merge: while an owner-chat turn is running, Kanban items are held past LIVE_MERGE_MS and join it', { todo: L2 }, async () => {
  const h = env({ boards: { b: [card('t_1', 'Deploy script')] } })
  await h.drain()
  h.kanban.move('b', 't_1', 'done')
  h.chat.notice('✔ [b] @worker Kanban t_1 done — Shipped')
  await h.advance(2000)
  h.chat.start()
  for (let i = 0; i < 8; i++) { h.chat.delta('still working on it '); await h.advance(5000) }
  assert.deepEqual(texts(h), [], 'Kanban item went out while the turn was running')
  h.chat.complete('Everything for the deploy script is merged.')
  await h.advance(QUIET + SLACK)
  assert.equal(h.deliveries().length, 1)
  assert.match(texts(h)[0], /merged/)
  assert.match(texts(h)[0], /Deploy script/)
})

test('filed: three new cards in one poll are one delivery naming all three', { todo: L2 }, async () => {
  const h = env({ boards: { b: [card('t_1', 'Existing')] } })
  await h.drain()                                                  // baseline
  for (const [id, title] of [['t_a1', 'Alpha task'], ['t_b2', 'Bravo task'], ['t_c3', 'Charlie task']]) h.kanban.file('b', { id, title })
  await h.advance(15000 + MERGE + QUIET + SLACK)
  assert.equal(h.deliveries().length, 1, texts(h).join(' | '))
  for (const re of [/Alpha task/, /Bravo task/, /Charlie task/]) assert.match(texts(h)[0], re)
  assertSpeakable(texts(h)[0])
})

test('filed: five new cards name at most three titles, then "and 2 more"', { todo: L2 }, async () => {
  const h = env({ boards: { b: [] } })
  await h.drain()
  for (const [i, title] of ['Alpha task', 'Bravo task', 'Charlie task', 'Delta task', 'Echo task'].entries()) h.kanban.file('b', { id: 't_e' + i, title })
  h.kanban.file('b', { id: 't_g1', title: 'Grunt chore', assignee: 'grunt' })
  await h.advance(15000 + MERGE + QUIET + SLACK)
  assert.equal(h.deliveries().length, 1, texts(h).join(' | '))
  const t = texts(h)[0]
  const named = ['Alpha task', 'Bravo task', 'Charlie task', 'Delta task', 'Echo task'].filter(x => t.includes(x))
  assert.equal(named.length, 3, t)
  assert.match(t, /\b(2|two) more\b/i)
  assert.ok(!t.includes('Grunt chore'))
})

test('blocked needs_input: the speech asks for the user\'s answer', { todo: L2 }, async () => {
  const h = env({ boards: { b: [card('t_1', 'Pick the Unity version')] } })
  await h.drain()
  h.kanban.move('b', 't_1', 'blocked', { kind: 'needs_input', reason: 'Which Unity version should I target?', latest_summary: 'Which Unity version should I target?' })
  h.chat.notice('⏸ [b] @worker Kanban t_1 blocked: needs input — Which Unity version should I target?')
  await h.advance(MERGE + QUIET + SLACK)
  assert.equal(h.sysRows().length, 1)
  assert.match(h.sysRows()[0].text, /needs your (answer|input)|your answer/i)
  assert.match(h.sysRows()[0].text, /Pick the Unity version/)
})

test('rate: a burst of 5 events in 5 s gives at most one delivery per LIVE_MIN_GAP_MS and loses none', { todo: L2 }, async () => {
  const h = env()
  await h.drain()
  const words = ['apple', 'banana', 'cherry', 'grape', 'lemon']
  for (const w of words) { await h.chat.turn(`The ${w} step is done.`, {}, 100); await h.advance(800) }
  await h.advance(3 * MIN_GAP)
  const d = h.deliveries()
  assert.ok(d.length >= 1 && d.length <= 3, d.length + ' deliveries')
  for (let i = 1; i < d.length; i++) assert.ok(d[i].at - d[i - 1].at >= MIN_GAP, 'gap ' + (d[i].at - d[i - 1].at))
  const all = d.map(x => x.text).join('\n')
  for (const w of words) assert.match(all, new RegExp(w))
  assert.equal(h.sysRows().length, d.length, 'one transcript row per delivery')
})

// Expiry on both sides of LIVE_EXPIRY_MS (read from the source): an item held just under it is spoken; one
// held just over it is dropped while a younger held item (150 s old, so a short fixed expiry fails) goes out.
const holdFor = async (h, ms) => { for (let left = ms; left > 0; left -= Math.min(left, 60000)) await h.advance(Math.min(left, 60000)) }
test('expiry: an item held for just under LIVE_EXPIRY_MS is still spoken', { todo: L2 }, async () => {
  const h = env()
  await h.drain()
  h.bus.set({ spkUser: true })
  await h.chat.turn('The patient update about the parser.')
  await holdFor(h, EXPIRY - 30000)
  assert.deepEqual(texts(h), [], 'sent while the user was talking')
  h.bus.set({ spkUser: false })
  await h.advance(QUIET + SLACK)
  assert.equal(h.deliveries().length, 1, 'an item younger than the expiry was dropped: ' + texts(h).join(' | '))
  assert.match(texts(h)[0], /parser/)
})

test('expiry: an item older than LIVE_EXPIRY_MS is dropped, a younger held one still goes out', { todo: L2 }, async () => {
  const h = env()
  await h.drain()
  h.bus.set({ spkUser: true })
  await h.chat.turn('The stale update about the parser.')
  await holdFor(h, EXPIRY - 120000)
  await h.chat.turn('The younger update about the lexer.')        // 150 s old at release
  await holdFor(h, 150000)                                         // the parser item is now EXPIRY + 30 s old
  assert.deepEqual(texts(h), [], 'sent while the user was talking')
  h.bus.set({ spkUser: false })
  await h.advance(QUIET + SLACK)
  assert.equal(h.deliveries().length, 1, texts(h).join(' | '))
  assert.match(texts(h)[0], /lexer/, 'the younger item was dropped with the stale one')
  assert.doesNotMatch(texts(h)[0], /parser/, 'an item older than the expiry was spoken')
  await h.chat.turn('The fresh update about the linker.')
  await h.advance(MIN_GAP + QUIET + SLACK)
  assert.equal(h.deliveries().length, 2, texts(h).join(' | '))
  assert.match(texts(h)[1], /linker/)
})

test('sub-agent: a result goes through the queue (held while the user talks)', { todo: L2 }, async () => {
  const h = env()
  await h.drain()
  h.bus.set({ spkUser: true })
  h.chat.subagent({ subagent_id: 'sa1', goal: 'check logs', status: 'completed', summary: 'Logs are clean.' })
  await h.advance(30000)
  assert.deepEqual(texts(h), [])
  h.bus.set({ spkUser: false })
  await h.advance(QUIET + SLACK)
  assert.equal(h.deliveries().length, 1)
  assert.match(texts(h)[0], /logs/i)
})

test('topology: after a backend switch, agent turns are spoken only from the owner\'s connection', { todo: L2 }, async () => {
  const h = env({ extraBackends: { 'ssh-thinkpad': { boards: {}, current: '' } } })
  await h.drain()
  h.sandbox.host.state.connectionId = atom('ssh-thinkpad')
  await h.chat.turn('Remote chat says hello.', { connectionId: 'ssh-thinkpad' })
  await h.advance(QUIET + SLACK)
  assert.deepEqual(texts(h), [])
  await h.chat.turn('The owner chat finished the report.')
  await h.advance(QUIET + SLACK)
  assert.equal(h.deliveries().length, 1)
  assert.match(texts(h)[0], /report/)
})

// ════════════════════════════════════════════════════════════════════════════════════════════
// Existing behaviour on master the harness exposes (new findings, todo until fixed).
// ════════════════════════════════════════════════════════════════════════════════════════════

test('finding F1: a sub-agent result heard while the channel is closed is marked seen and never spoken', { todo: L2 + ' finding F1' }, async () => {
  // The Kanban announcer records a notice only after delivery succeeded ("a closed channel records nothing");
  // installSubagentAnnouncer adds the id to `seen` before it checks the channel, so a redelivered copy is muted.
  const h = env()
  await h.drain()
  h.channel.readyState = 'closing'
  h.chat.subagent({ subagent_id: 'sa1', goal: 'check logs', status: 'completed', summary: 'Logs are clean.' })
  await h.advance(QUIET + SLACK)
  h.channel.readyState = 'open'
  h.chat.subagent({ subagent_id: 'sa1', goal: 'check logs', status: 'completed', summary: 'Logs are clean.' })
  await h.advance(MERGE + QUIET + SLACK)
  assert.equal(h.deliveries().length, 1, 'the result was lost')
})

test('finding F2: after a backend switch the board watcher speaks the newly active backend\'s cards, not the call owner\'s', { todo: L2 + ' finding F2' }, async () => {
  // installBoardWatcher reads _kanbanScope() (the window's active backend) on every poll, while every chat
  // source is filtered by the owner's connection. Decision for L2 / the lead: follow the owner (asserted here).
  const h = env({ boards: { b: [card('t_1', 'Local card')] }, extraBackends: { 'ssh-thinkpad': { boards: { r: [card('t_r', 'Remote card')] }, current: 'r' } } })
  await h.drain()
  h.sandbox.host.state.connectionId = atom('ssh-thinkpad')
  await h.advance(15000)                                           // poll baselines the remote boards
  h.kanban.move('r', 't_r', 'done', {}, 'ssh-thinkpad')
  h.kanban.move('b', 't_1', 'done')
  await h.advance(15000 + MERGE + QUIET + SLACK)
  assert.ok(!texts(h).some(t => /Remote card/.test(t)), 'spoke another backend\'s card: ' + texts(h).join(' | '))
  assert.ok(texts(h).some(t => /Local card/.test(t)), 'missed the owner backend\'s card: ' + texts(h).join(' | '))
})
