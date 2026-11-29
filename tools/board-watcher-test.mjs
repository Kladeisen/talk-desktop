// Board watcher unit tests: slice the pure helpers out of the real desktop/plugin.js and run them
// in node:vm. No npm deps, no browser.  Run: node --test tools/board-watcher-test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const PLUGIN_JS = fileURLToPath(new URL('../desktop/plugin.js', import.meta.url))
const src = readFileSync(PLUGIN_JS, 'utf8')

function sliceLine(prefix) {
  const i = src.indexOf('\n' + prefix)
  assert.ok(i !== -1, `${prefix} not found in plugin.js`)
  return src.slice(i + 1, src.indexOf('\n', i + 1))
}
function sliceFn(name) {
  const i = src.indexOf('\nfunction ' + name + '(')
  assert.ok(i !== -1, `function ${name} not found in plugin.js`)
  const end = src.indexOf('\n}\n', i + 1)
  assert.ok(end !== -1, `closing brace of ${name} not found`)
  return src.slice(i + 1, end + 2)
}

const code = [
  sliceLine('const BOARD_WATCH_QUIET'),
  sliceFn('_boardSpeech'),
  sliceFn('_boardTransitions'),
  '({ BOARD_WATCH_QUIET, _boardSpeech, _boardTransitions })',
].join('\n')
const { BOARD_WATCH_QUIET, _boardSpeech, _boardTransitions } = vm.runInNewContext(code, {})

// Scope, parallel pass and shared dedupe, sliced the same way. `sandbox` stands in for the
// renderer globals the real plugin reads (`window.hermesDesktop.api`, the SDK `host`).
const sandbox = { window: { hermesDesktop: {} }, host: { state: {} } }
const sliceAsync = name => src.slice(src.indexOf('\nasync function ' + name + '(') + 1, src.indexOf('\n}\n', src.indexOf('\nasync function ' + name + '(')) + 2)
const extra = vm.runInNewContext([
  sliceLine('const petAtomGet'),
  sliceLine('const petProfileKey'),
  sliceLine('const _KANBAN_RE'),
  sliceLine('const _KANBAN_ENTERS'),
  src.slice(src.indexOf('\nconst _KANBAN_LEAVES') + 1, src.indexOf('])\n', src.indexOf('\nconst _KANBAN_LEAVES')) + 3),
  sliceLine('const BOARD_WATCH_QUIET'),
  sliceFn('_kanbanSpeech'),
  sliceFn('_kanbanNotice'),
  sliceFn('_kanbanEventStatus'),
  sliceFn('_kanbanEventOf'),
  sliceFn('_kanbanNs'),
  sliceAsync('_kanbanResolve'),
  sliceFn('_kanbanAnnounce'),
  sliceFn('_kanbanScope'),
  sliceFn('_kanbanApi'),
  sliceFn('_boardTransitions'),
  sliceAsync('_boardWatchPass'),
  '({ _kanbanSpeech, _kanbanNotice, _kanbanEventOf, _kanbanNs, _kanbanResolve, _kanbanAnnounce, _kanbanScope, _kanbanApi, _boardWatchPass })',
].join('\n'), sandbox)
const { _kanbanSpeech, _kanbanNotice, _kanbanEventOf, _kanbanNs, _kanbanResolve, _kanbanAnnounce, _kanbanScope, _kanbanApi, _boardWatchPass } = extra
const plain = v => JSON.parse(JSON.stringify(v)) // vm-realm object -> main-realm for deepStrictEqual
const atomOf = value => ({ get: () => value })

// ── a) profile / connection ────────────────────────────────────────────────────────────
test('a: Kanban calls use the renderer\'s active connection and profile', async () => {
  const calls = []
  sandbox.window.hermesDesktop.api = req => { calls.push(req); return Promise.resolve({ boards: [] }) }
  sandbox.host.state = { connectionId: atomOf('ssh-thinkpad'), profile: atomOf('worker') }
  assert.deepEqual(plain(_kanbanScope()), { connectionId: 'ssh-thinkpad', profile: 'worker' })
  await _kanbanApi('/boards')
  assert.equal(calls[0].connectionId, 'ssh-thinkpad')
  assert.equal(calls[0].profile, 'worker')
  assert.equal(calls[0].path, '/api/plugins/kanban/boards')
  assert.equal(calls[0].timeoutMs, 8000)
  await _kanbanApi('/board?board=x', { connectionId: 'local', profile: 'pinned' }, 4000)
  assert.equal(calls[1].profile, 'pinned', 'an explicit scope (one per poll) wins')
  assert.equal(calls[1].timeoutMs, 4000)
})

test('a: falls back to local / default when the host exposes no scope', () => {
  for (const state of [{}, { connectionId: atomOf(''), profile: atomOf(null) },
    { connectionId: { get() { throw new Error('gone') } }, profile: atomOf('  ') }]) {
    sandbox.host.state = state
    assert.deepEqual(plain(_kanbanScope()), { connectionId: 'local', profile: 'default' })
  }
  sandbox.host = undefined
  assert.deepEqual(plain(_kanbanScope()), { connectionId: 'local', profile: 'default' })
  sandbox.host = { state: {} }
})

// ── b) parallel board reads ────────────────────────────────────────────────────────────
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b }); return { p, resolve, reject } }
const boardOf = (...tasks) => ({ columns: [{ name: 'x', tasks }] })

test('b: boards are read concurrently and a slow board does not delay the others', async () => {
  const slow = deferred(), requested = [], spoken = []
  const boards = { slow: () => slow.p, fast: () => Promise.resolve(boardOf({ id: 't_f', title: 'F', status: 'done', assignee: 'worker' })) }
  const fetchApi = path => {
    requested.push(path)
    if (path === '/boards') return Promise.resolve({ boards: [{ slug: 'slow' }, { slug: 'fast' }, { slug: 'fast' }, {}] })
    return boards[decodeURIComponent(path.split('board=')[1])]()
  }
  const seen = new Map([['S\u0000fast', new Map([['t_f', 'running']])], ['S\u0000slow', new Map([['t_s', 'running']])]])
  const pass = _boardWatchPass(fetchApi, 'S', seen, (slug, t) => spoken.push(slug + ':' + t.id))
  await new Promise(r => setTimeout(r, 0))
  assert.deepEqual(requested, ['/boards', '/board?board=slow', '/board?board=fast'], 'all boards requested before any answers; duplicates and empty slugs dropped')
  assert.deepEqual(spoken, ['fast:t_f'], 'fast board spoken while the slow one is still pending')
  slow.resolve(boardOf({ id: 't_s', title: 'S', status: 'blocked', assignee: 'worker' }))
  await pass
  assert.deepEqual(spoken, ['fast:t_f', 'slow:t_s'])
})

test('b: a failing board is skipped; the rest still update', async () => {
  const spoken = []
  const fetchApi = path => path === '/boards' ? Promise.resolve({ boards: [{ slug: 'bad' }, { slug: 'ok' }] })
    : path.endsWith('bad') ? Promise.reject(new Error('timeout'))
    : Promise.resolve(boardOf({ id: 't_1', status: 'done', assignee: 'worker' }))
  const seen = new Map([['S\u0000ok', new Map([['t_1', 'running']])]])
  const settled = await _boardWatchPass(fetchApi, 'S', seen, (slug, t) => spoken.push(slug + ':' + t.id))
  assert.deepEqual(Array.from(settled, s => s.status), ['rejected', 'fulfilled'])
  assert.deepEqual(spoken, ['ok:t_1'])
  assert.ok(!seen.has('S\u0000bad'), 'a failed board keeps no baseline, so it baselines on its next good read')
})

test('b: boards are baselined per scope, so a backend switch does not announce the other gateway\'s cards', async () => {
  const spoken = [], seen = new Map()
  const fetchApi = status => path => path === '/boards' ? Promise.resolve({ boards: [{ slug: 'default' }] })
    : Promise.resolve(boardOf({ id: 't_1', status, assignee: 'worker' }))
  await _boardWatchPass(fetchApi('running'), 'local\u0000default', seen, (s, t) => spoken.push(t.id))
  await _boardWatchPass(fetchApi('done'), 'remote\u0000default', seen, (s, t) => spoken.push(t.id))
  assert.deepEqual(spoken, [], 'first read on the new scope is a silent baseline')
})

// ── c) one announcement per real transition, identity from the card's own events ───────
test('c: chat notice text parses to board, id and entered status', () => {
  assert.deepEqual(plain(_kanbanNotice('✔ [talk-desktop] @worker Kanban t_569171a5 done — Small fixes')),
    { board: 'talk-desktop', id: 't_569171a5', status: 'done', event: '' })
  assert.deepEqual(plain(_kanbanNotice('⏸ @worker Kanban t_ab12 blocked: needs input')), { board: '', id: 't_ab12', status: 'blocked', event: '' })
  assert.deepEqual(plain(_kanbanNotice('🔄 [b] Kanban t_1 → done')), { board: 'b', id: 't_1', status: 'done', event: '' })
  assert.deepEqual(plain(_kanbanNotice('✖ [b] Kanban t_1 gave up after repeated spawn failures')), { board: 'b', id: 't_1', status: 'blocked', event: '' })
  assert.deepEqual(plain(_kanbanNotice('✖ [b] Kanban t_1 worker crashed (pid gone); dispatcher will retry')), { board: 'b', id: 't_1', status: 'crashed', event: 'crashed' })
  assert.deepEqual(plain(_kanbanNotice('⏱ [b] Kanban t_1 timed out (max_runtime=60s); will retry')), { board: 'b', id: 't_1', status: 'timed_out', event: 'timed_out' })
  assert.equal(_kanbanNotice('hello'), null)
  assert.equal(_kanbanSpeech('⏸ [b] @worker Kanban t_ab12 blocked: needs input'), 'A Kanban card blocked: needs input',
    'board capture group did not shift the spoken text, and the card id is not spoken')
})

const E = (id, kind, payload, at = id) => ({ id, kind, payload: payload || null, created_at: at })
test('c: event identity is the first event of the latest run into the status', () => {
  const evs = [E(1, 'created', { status: 'ready' }), E(2, 'claimed'), E(3, 'heartbeat'), E(4, 'blocked', { reason: 'q1' }),
    E(5, 'commented'), E(6, 'unblocked'), E(7, 'claimed'), E(8, 'blocked', { reason: 'q2' })]
  const at = (evs, notice) => _kanbanEventOf(evs, notice)?.id ?? null
  assert.equal(at(evs.slice(0, 5), { status: 'blocked' }), 4)
  assert.equal(at(evs.slice(0, 7), { status: 'blocked' }), 4, 'unblocked since: still names block 1')
  assert.equal(at(evs, { status: 'blocked' }), 8, 'a re-block is a new event')
  assert.equal(at(evs, { status: 'done' }), null, 'never entered done')
  const done = [E(1, 'claimed'), E(2, 'completed', { summary: 's' }), E(3, 'status', { status: 'done' })]
  assert.equal(at(done, { status: 'done' }), 2, 'completed then → done is one transition')
  const gave = [E(1, 'claimed'), E(2, 'gave_up')]
  assert.equal(at(gave, { status: 'blocked' }), 2, 'gave up enters blocked')
  const crash = [E(1, 'claimed'), E(2, 'crashed'), E(3, 'claimed'), E(4, 'crashed')]
  assert.equal(at(crash, { status: 'crashed', event: 'crashed' }), 4)
})

const S = { connectionId: 'local', profile: 'default' }
const R = (board, id, at = id, scope = S) => ({ ns: _kanbanNs(scope, board), ev: { id, created_at: at } }) // resolved
const U = (board, scope = S) => ({ ns: _kanbanNs(scope, board), ev: null })                              // no identity
const brief = r => plain({ ns: r.ns, ev: r.ev && { id: r.ev.id, created_at: r.ev.created_at } })
test('c: _kanbanResolve reads the card on its named board, or on the current board for a board-less notice', async () => {
  const asked = []
  const ok = p => { asked.push(p); return Promise.resolve(p === '/boards' ? { boards: [], current: 'cur' } : { task: { id: 't_1' }, events: [E(9, 'blocked')] }) }
  assert.deepEqual(brief(await _kanbanResolve(ok, S, 'talk desktop', 't_1', { status: 'blocked' })), plain(R('talk desktop', 9)))
  assert.deepEqual(brief(await _kanbanResolve(ok, S, '', 't_1', { status: 'blocked' })), plain(R('cur', 9)), 'board-less: placed on the current board')
  assert.deepEqual(asked, ['/tasks/t_1?board=talk%20desktop', '/boards', '/tasks/t_1?board=cur'])
  const fail = () => Promise.reject(new Error('timeout'))
  assert.deepEqual(brief(await _kanbanResolve(fail, S, 'b', 't_1', { status: 'blocked' })), plain(U('b')), 'named board kept on a failed read')
  assert.deepEqual(brief(await _kanbanResolve(fail, S, '', 't_1', { status: 'blocked' })), plain(U(null)), 'board-less, /boards failed: unknown board')
  const noCur = p => Promise.resolve(p === '/boards' ? { boards: [] } : { events: [E(9, 'blocked')] })
  assert.deepEqual(brief(await _kanbanResolve(noCur, S, '', 't_1', { status: 'blocked' })), plain(U(null)), 'no current board: unknown board')
  const cardFails = p => p === '/boards' ? Promise.resolve({ current: 'cur' }) : Promise.reject(new Error('404'))
  assert.deepEqual(brief(await _kanbanResolve(cardFails, S, '', 't_1', { status: 'blocked' })), plain(U(null)), 'card not readable on the current board: unknown board, not cur')
  const noEvent = p => Promise.resolve(p === '/boards' ? { current: 'cur' } : { task: { id: 't_1' }, events: [E(1, 'claimed')] })
  assert.deepEqual(brief(await _kanbanResolve(noEvent, S, '', 't_1', { status: 'blocked' })), plain(U(null)), 'current board has no such block: unknown board')
  const other = p => Promise.resolve({ task: { id: 't_2' }, events: [E(9, 'blocked')] })
  assert.deepEqual(brief(await _kanbanResolve(other, S, 'b', 't_1', { status: 'blocked' })), plain(U('b')), 'a reply about another card is not used')
})

test('c: an event is spoken once, by whichever source gets there first; only after delivery succeeded', () => {
  const reg = new Map(), k1 = R('b', 4), k2 = R('b', 8)
  let out = 0
  const ok = () => { out++; return true }
  assert.equal(_kanbanAnnounce(reg, k1, 't_1', 'blocked', 0, () => false), false, 'closed channel: not delivered')
  assert.equal(reg.size, 0, 'an undelivered notice is not recorded as spoken')
  assert.equal(_kanbanAnnounce(reg, k1, 't_1', 'blocked', 0, ok), true, 'a later copy can still be spoken')
  assert.equal(_kanbanAnnounce(reg, k1, 't_1', 'blocked', 0, ok), false, 'same event again (other source, late copy): muted')
  assert.equal(_kanbanAnnounce(reg, k2, 't_1', 'blocked', 0, ok), true, 'a new event is spoken')
  assert.equal(out, 2)
})

test('c: board read failed -> spoken once as unknown; the next resolved read adopts it unless its event is newer', () => {
  const reg = new Map()
  let out = 0
  const ok = () => { out++; return true }
  assert.equal(_kanbanAnnounce(reg, U('b'), 't_1', 'blocked', 1000, ok), true, 'fallback: spoken once')
  assert.equal(_kanbanAnnounce(reg, U('b'), 't_1', 'blocked', 1001, ok), false, 'another unresolved copy: muted')
  assert.equal(_kanbanAnnounce(reg, R('b', 4, 998), 't_1', 'blocked', 1002, ok), false, 'board read of the same block: adopted, muted')
  assert.equal(_kanbanAnnounce(reg, R('b', 4, 998), 't_1', 'blocked', 1003, ok), false)
  assert.equal(_kanbanAnnounce(reg, U('b'), 't_1', 'blocked', 1100, ok), true, 'unknown was consumed: a later unresolved block speaks')
  assert.equal(_kanbanAnnounce(reg, R('b', 9, 1200), 't_1', 'blocked', 1201, ok), true, 'an event newer than the unknown one is a new transition')
  const before = reg.size
  assert.equal(_kanbanAnnounce(reg, U('b'), 't_1', 'blocked', 1300, () => false), false)
  assert.equal(reg.size, before, 'an undelivered fallback is not recorded')
  assert.equal(out, 3)
})

// Adversarial pass over every key: identical card ids, event ids and timestamps that differ only
// in board, profile or backend must never share an entry; resolved and fallback alike.
test('c: two boards with the same card id, event id and time are two transitions (resolved and failed reads)', () => {
  let reg = new Map(), out = []
  const say = b => () => { out.push(b); return true }
  assert.equal(_kanbanAnnounce(reg, R('alpha', 8, 1000), 't_1', 'blocked', 1000, say('alpha')), true)
  assert.equal(_kanbanAnnounce(reg, R('beta', 8, 1000), 't_1', 'blocked', 1000, say('beta')), true)
  assert.equal(_kanbanAnnounce(reg, R('alpha', 8, 1000), 't_1', 'blocked', 1001, say('alpha')), false, 'each board still dedupes itself')
  assert.equal(_kanbanAnnounce(reg, R('beta', 8, 1000), 't_1', 'blocked', 1001, say('beta')), false)
  assert.deepEqual(out, ['alpha', 'beta'])
  reg = new Map(); out = []
  assert.equal(_kanbanAnnounce(reg, U('alpha'), 't_1', 'blocked', 1000, say('alpha')), true)
  assert.equal(_kanbanAnnounce(reg, U('beta'), 't_1', 'blocked', 1000, say('beta')), true, 'failed read on beta: not muted by alpha\'s fallback')
  assert.equal(_kanbanAnnounce(reg, U('beta'), 't_1', 'blocked', 1001, say('beta')), false)
  assert.equal(_kanbanAnnounce(reg, R('alpha', 8, 999), 't_1', 'blocked', 1002, say('alpha')), false, 'alpha read adopts alpha\'s fallback only')
  assert.equal(_kanbanAnnounce(reg, R('beta', 8, 999), 't_1', 'blocked', 1002, say('beta')), false, 'beta read adopts beta\'s fallback only')
  assert.deepEqual(out, ['alpha', 'beta'])
  reg = new Map(); out = []
  _kanbanAnnounce(reg, R('alpha', 8, 1000), 't_1', 'blocked', 1000, say('alpha'))
  assert.equal(_kanbanAnnounce(reg, U('beta'), 't_1', 'blocked', 1000, say('beta')), true, 'resolved alpha does not mute a fallback on beta')
  assert.equal(_kanbanAnnounce(reg, R('alpha', 9, 2000), 't_1', 'blocked', 2000, say('alpha')), true, 'beta\'s fallback is not adopted by an alpha read')
  assert.equal(_kanbanAnnounce(reg, R('beta', 8, 999), 't_1', 'blocked', 2001, say('beta')), false, 'beta adopts its own')
  assert.deepEqual(out, ['alpha', 'beta', 'alpha'])
})

test('c: same board, card, event and time on two profiles or two backends are two transitions', () => {
  const reg = new Map(), out = []
  const say = s => () => { out.push(s); return true }
  const scopes = [{ connectionId: 'local', profile: 'default' }, { connectionId: 'local', profile: 'worker' },
    { connectionId: 'ssh-thinkpad', profile: 'default' }]
  for (const sc of scopes) assert.equal(_kanbanAnnounce(reg, R('b', 8, 1000, sc), 't_1', 'blocked', 1000, say(sc.connectionId + '/' + sc.profile)), true)
  for (const sc of scopes) assert.equal(_kanbanAnnounce(reg, R('b', 8, 1000, sc), 't_1', 'blocked', 1001, say('again')), false)
  for (const sc of scopes) assert.equal(_kanbanAnnounce(reg, U('b', sc), 't_1', 'done', 1000, say('u:' + sc.profile)), true, 'fallbacks are per backend too')
  assert.equal(out.length, 6, out.join(' | '))
})

test('c: a board-less notice whose board is unknown has its own namespace, never merged with a named board', () => {
  const reg = new Map(), out = []
  const say = s => () => { out.push(s); return true }
  assert.equal(_kanbanAnnounce(reg, U(null), 't_1', 'blocked', 1000, say('?')), true, 'unknown board: spoken once')
  assert.equal(_kanbanAnnounce(reg, U(null), 't_1', 'blocked', 1001, say('?')), false, 'another unknown-board copy: muted')
  assert.equal(_kanbanAnnounce(reg, U('b'), 't_1', 'blocked', 1002, say('b?')), true, 'a named board\'s fallback is not muted by it')
  assert.equal(_kanbanAnnounce(reg, R('c', 4, 999), 't_1', 'blocked', 1003, say('c')), true, 'nor is a named board\'s resolved event')
  assert.equal(_kanbanAnnounce(reg, U(null), 't_1', 'blocked', 1004, say('?')), false, 'and no named board consumed the unknown-board entry')
  assert.deepEqual(out, ['?', 'b?', 'c'])
})

test('c: keys are tuples: a slug, id or profile containing separators cannot spell another key', () => {
  const reg = new Map(), out = []
  const say = s => () => { out.push(s); return true }
  const pairs = [
    [R('b', 8, 1000, { connectionId: 'a\u0000b', profile: 'c' }), R('b', 8, 1000, { connectionId: 'a', profile: 'b\u0000c' })],
    [R('x","y', 8, 1000), R('x', 8, 1000)],
    [R('null', 8, 1000), R(null, 8, 1000)],
    [U('null'), U(null)],
  ]
  for (const [a, b] of pairs) {
    assert.equal(_kanbanAnnounce(reg, a, 't_1', 'blocked', 1000, say('a')), true)
    assert.equal(_kanbanAnnounce(reg, b, 't_1', 'blocked', 1000, say('b')), true, JSON.stringify(plain(b)))
  }
  assert.equal(_kanbanAnnounce(reg, R('b', 8, 1000), 't_10', 'blocked', 1000, say('t_10')), true, 'card id prefix')
  assert.equal(_kanbanAnnounce(reg, R('b', 80, 1000), 't_1', 'blocked', 1000, say('80')), true, 'event id prefix')
  assert.equal(_kanbanAnnounce(reg, R('b', 8, 100), 't_1', 'blocked', 1000, say('100')), true, 'same event id, other time')
  assert.equal(out.length, 11)
})

// Drive the real installKanbanAnnouncer and installBoardWatcher together on one card, poll by
// poll, against a fake board that keeps the card's event log, and count what is spoken.
// Every board holds a card t_1 with its own event log; ids and times start at 1 on each board,
// so two boards' events collide on purpose.
function liveHarness({ readFails = () => false, boards = ['b'], current = boards[0], boardsFail = () => false } = {}) {
  const said = [], handlers = {}, timers = [], asked = []
  const cards = Object.fromEntries(boards.map(b => [b, { state: 'running', nextId: 2, events: [E(1, 'claimed')] }]))
  const slugOf = path => decodeURIComponent((/[?&]board=([^&]*)/.exec(path) || [])[1] || '')
  const dc = { readyState: 'open', send() {} }
  const box = {
    window: { hermesDesktop: { api: req => {
      asked.push(req)
      if (req.path.endsWith('/boards')) {
        if (boardsFail(req)) return Promise.reject(new Error('timeout'))
        return Promise.resolve({ boards: boards.map(slug => ({ slug })), current })
      }
      if (req.path.startsWith('/api/plugins/kanban/tasks/')) {
        const c = cards[slugOf(req.path)]
        if (readFails(req)) return Promise.reject(new Error('timeout'))
        if (!c) return Promise.reject(new Error('404'))
        return Promise.resolve({ task: { id: 't_1', status: c.state }, events: c.events.map(e => ({ ...e })) })
      }
      const c = cards[slugOf(req.path)]
      return Promise.resolve({ columns: [{ name: 'x', tasks: [{ id: 't_1', title: 'Card', status: c.state, assignee: 'worker' }] }] })
    } } },
    host: { state: {} },
    eventTap: () => (name, fn) => { handlers[name] = fn; return () => {} },
    ownedByCall: () => true,
    pushTranscript: (role, text) => said.push(text),
    _liveSend: () => {},
    setTimeout: fn => { timers.push(fn); return timers.length },
    clearTimeout: () => {},
  }
  vm.runInNewContext([
    sliceLine('const petAtomGet'), sliceLine('const petProfileKey'), sliceLine('const _KANBAN_RE'),
    sliceLine('const _KANBAN_ENTERS'),
    src.slice(src.indexOf('\nconst _KANBAN_LEAVES') + 1, src.indexOf('])\n', src.indexOf('\nconst _KANBAN_LEAVES')) + 3),
    sliceLine('const KANBAN_READ_MS'), sliceLine('const BOARD_WATCH_MS'), sliceLine('const BOARD_WATCH_QUIET'),
    sliceFn('_kanbanSpeech'), sliceFn('_kanbanCardSpeech'), sliceFn('_kanbanNotice'), sliceFn('_kanbanEventStatus'), sliceFn('_kanbanEventOf'), sliceFn('_kanbanNs'),
    sliceAsync('_kanbanResolve'), sliceFn('_kanbanAnnounce'), sliceFn('_liveTransport'), sliceFn('_kanbanDeliver'),
    sliceFn('installKanbanAnnouncer'), sliceFn('_kanbanScope'), sliceFn('_kanbanApi'), sliceAsync('_boardWatchPass'),
    sliceFn('_boardSpeech'), sliceFn('_boardTransitions'), sliceFn('installBoardWatcher'),
    'globalThis.start = (dc, reg) => { installKanbanAnnouncer({}, dc, "openai", {}, reg); installBoardWatcher(dc, "openai", { active: true }, reg) }',
  ].join('\n'), box)
  box.start(dc, new Map())
  const flush = async () => { for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r)) }
  return {
    said, dc, asked,
    // Move the card the way the kanban kernel does: one event per status change.
    block: (b = boards[0]) => { const c = cards[b]; c.state = 'blocked'; c.events.push(E(c.nextId++, 'blocked')) },
    unblock: (b = boards[0]) => { const c = cards[b]; c.state = 'running'; c.events.push(E(c.nextId++, 'unblocked'), E(c.nextId++, 'claimed')) },
    chat: async (text, stamp = {}) => { handlers['status.update']({ payload: { text }, ...stamp }); await flush() },
    poll: async () => { const fn = timers.shift(); fn && fn(); await flush() },
    first: () => flush(),
  }
}
const blocks = h => h.said.filter(t => /blocked/.test(t))

test('c: running → blocked → running → blocked at 15 s polls, chat first: two blocks spoken, not one or four', async () => {
  const h = liveHarness()
  await h.first()                                   // poll 1: baseline, running
  assert.deepEqual(h.said, [])
  h.block(); await h.chat('⏸ [b] @worker Kanban t_1 blocked: first question')
  await h.poll()                                    // poll 2: board sees blocked
  h.unblock(); await h.poll()                       // poll 3: board sees running
  h.block(); await h.chat('⏸ [b] @worker Kanban t_1 blocked: second question')
  await h.poll()                                    // poll 4: board sees blocked again
  assert.equal(h.said.length, 2, h.said.join(' | '))
  assert.match(h.said[0], /first question/)
  assert.match(h.said[1], /second question/)
})

test('c: same four polls with the board ahead of the chat: still two blocks', async () => {
  const h = liveHarness()
  await h.first()
  h.block(); await h.poll()                         // board speaks block 1
  await h.chat('⏸ [b] @worker Kanban t_1 blocked: q1') // chat copy of block 1: muted
  h.unblock(); await h.poll()
  h.block(); await h.poll()                         // board speaks block 2
  await h.chat('⏸ [b] @worker Kanban t_1 blocked: q2') // chat copy of block 2: muted
  await h.chat('⏸ [b] @worker Kanban t_1 blocked: q1') // a delayed redelivery of block 1: muted
  assert.equal(blocks(h).length, 2, h.said.join(' | '))
})

test('c: review regression on 9ed18c2: a delayed chat copy after an unblock is not a second block', async () => {
  const h = liveHarness()
  await h.first()                                   // baseline running
  h.block(); await h.chat('⏸ [b] @worker Kanban t_1 blocked: first question')
  await h.poll()                                    // poll blocked
  h.unblock(); await h.poll()                       // poll running
  await h.chat('🔄 [b] @worker Kanban t_1 → blocked') // the old copy arrives late
  await h.poll()                                    // poll running again
  assert.deepEqual(h.said, ['A Kanban card on project b is blocked: first question'])
})

test('c: the same late copy before any unblock (board still blocked) is muted too', async () => {
  const h = liveHarness()
  await h.first()
  h.block(); await h.chat('⏸ [b] @worker Kanban t_1 blocked: q')
  await h.chat('⏸ [b] @worker Kanban t_1 blocked: q')
  await h.chat('⏸ Kanban t_1 blocked: q')            // board-less copy maps to the same event
  await h.poll()
  assert.equal(h.said.length, 1, h.said.join(' | '))
})

test('c: a closed channel records nothing, so the notice can be spoken once it is open', async () => {
  const h = liveHarness()
  await h.first()
  h.dc.readyState = 'closing'
  h.block(); await h.chat('⏸ [b] @worker Kanban t_1 blocked: q')
  await h.poll()                                    // board sees the block while closed
  assert.deepEqual(h.said, [])
  h.dc.readyState = 'open'
  await h.chat('⏸ [b] @worker Kanban t_1 blocked: q') // redelivered once open
  assert.deepEqual(h.said, ['A Kanban card on project b is blocked: q'], 'not muted by the undelivered observations')
})

test('c: board read fails for the chat notice: spoken once from the chat text, and the board watcher does not repeat it', async () => {
  let fail = true
  const h = liveHarness({ readFails: () => fail })
  await h.first()
  h.block(); await h.chat('⏸ [b] @worker Kanban t_1 blocked: q1')
  assert.deepEqual(h.said, ['A Kanban card on project b is blocked: q1'], 'fallback speaks the chat notice')
  fail = false
  await h.poll()                                    // board sees the block, reads its event: adopted
  assert.equal(h.said.length, 1, h.said.join(' | '))
  h.unblock(); await h.poll()
  h.block(); await h.poll()                         // a real re-block later is still spoken
  assert.equal(blocks(h).length, 2, h.said.join(' | '))
})

test('c: review regression on bec6de3: two boards, same card id, event id and time -> both spoken (live, reads succeed)', async () => {
  const h = liveHarness({ boards: ['alpha', 'beta'] })
  await h.first()
  h.block('alpha'); h.block('beta')                 // each board: blocked event id 2 at time 2
  await h.chat('⏸ [alpha] @worker Kanban t_1 blocked: qa')
  await h.chat('⏸ [beta] @worker Kanban t_1 blocked: qb')
  await h.poll()                                    // board watcher sees both: both muted
  await h.chat('⏸ [alpha] @worker Kanban t_1 blocked: qa') // late copy: muted
  assert.deepEqual(h.said, ['A Kanban card on project alpha is blocked: qa', 'A Kanban card on project beta is blocked: qb'])
})

test('c: two boards, same card, every card read fails -> each board spoken once, board watcher repeats neither', async () => {
  const h = liveHarness({ boards: ['alpha', 'beta'], readFails: req => req.path.includes('/tasks/') })
  await h.first()
  h.block('alpha'); h.block('beta')
  await h.chat('⏸ [alpha] @worker Kanban t_1 blocked: qa')
  await h.chat('⏸ [beta] @worker Kanban t_1 blocked: qb')
  await h.poll()
  await h.chat('⏸ [beta] @worker Kanban t_1 blocked: qb')
  assert.deepEqual(h.said, ['A Kanban card on project alpha is blocked: qa', 'A Kanban card on project beta is blocked: qb'])
})

test('c: two boards, board watcher first, reads fail -> one per board', async () => {
  const h = liveHarness({ boards: ['alpha', 'beta'], readFails: req => req.path.includes('/tasks/') })
  await h.first()
  h.block('alpha'); h.block('beta')
  await h.poll()
  await h.chat('⏸ [alpha] @worker Kanban t_1 blocked: qa')
  await h.chat('⏸ [beta] @worker Kanban t_1 blocked: qb')
  assert.equal(blocks(h).length, 2, h.said.join(' | '))
  assert.ok(h.said.some(t => /project alpha/.test(t)) && h.said.some(t => /project beta/.test(t)), h.said.join(' | '))
})

test('c: a board-less notice is placed on the current board, not merged with another board holding the same card', async () => {
  const h = liveHarness({ boards: ['alpha', 'beta'], current: 'beta' })
  await h.first()
  h.block('alpha'); h.block('beta')
  await h.chat('⏸ [alpha] @worker Kanban t_1 blocked: qa')
  await h.chat('⏸ @worker Kanban t_1 blocked: qb')     // board-less: read on beta
  await h.poll()
  assert.deepEqual(h.said, ['A Kanban card on project alpha is blocked: qa', 'A Kanban card on project beta is blocked: qb'])
  assert.ok(h.asked.some(r => r.path === '/api/plugins/kanban/tasks/t_1?board=beta' && r.timeoutMs === 4000), 'board-less read went to the current board')
})

test('c: board-less notice whose board cannot be read keeps its own namespace (spoken once; the named board is not muted by it)', async () => {
  // Only the chat announcer's reads (4 s) fail; the board watcher (8 s) reads normally.
  const h = liveHarness({ boardsFail: req => req.timeoutMs === 4000 })
  await h.first()
  h.block()
  await h.chat('⏸ @worker Kanban t_1 blocked: q')
  await h.chat('⏸ @worker Kanban t_1 blocked: q')       // unknown-board copy: muted
  assert.deepEqual(h.said, ['A Kanban card is blocked: q'])
  await h.poll()                                         // board b's own read: not merged, so spoken
  assert.equal(blocks(h).length, 2, h.said.join(' | '))
  await h.poll(); await h.chat('⏸ @worker Kanban t_1 blocked: q')
  assert.equal(blocks(h).length, 2, 'no further repeats from either namespace')
})

test('c: a chat notice stamped with another backend is read and keyed on that backend', async () => {
  const h = liveHarness()
  await h.first()
  h.block()
  await h.chat('⏸ [b] @worker Kanban t_1 blocked: q', { connectionId: 'ssh-thinkpad', profile: 'worker' })
  const read = h.asked.find(r => r.path.includes('/tasks/'))
  assert.equal(read.connectionId, 'ssh-thinkpad')
  assert.equal(read.profile, 'worker')
  await h.poll()                                         // local/default board: another backend's DB, its own entry
  assert.equal(blocks(h).length, 2, h.said.join(' | '))
  await h.chat('⏸ [b] @worker Kanban t_1 blocked: q', { connectionId: 'ssh-thinkpad', profile: 'worker' })
  assert.equal(blocks(h).length, 2, 'the stamped backend still dedupes itself')
})

test('c: both announcers are given the same per-call registry', () => {
  for (const [ann, watch] of [['installKanbanAnnouncer(ctx, dc, eng, call.owner, kanbanSpoken, queue)', 'installBoardWatcher(dc, eng, call, kanbanSpoken, queue)'],
    ['installKanbanAnnouncer(ctx, channel, eng, call.owner, kanbanSpoken, queue)', 'installBoardWatcher(channel, eng, call, kanbanSpoken, queue)']]) {
    const i = src.indexOf(ann)
    assert.ok(i !== -1, ann + ' missing')
    const decl = src.lastIndexOf('const kanbanSpoken = new Map()', i)
    assert.ok(decl !== -1 && i - decl < 200, 'registry declared right before ' + ann)
    assert.ok(src.indexOf(watch, i) - i < 200, watch + ' follows with the same registry')
  }
  assert.match(sliceFn('installKanbanAnnouncer'), /_kanbanAnnounce\(spoken,/)
  assert.match(sliceFn('installBoardWatcher'), /_kanbanAnnounce\(spoken,/)
})

const ids = r => Array.from(r.spoken, t => t.id) // main-realm array for deepStrictEqual

test('grunt is in the quiet set', () => {
  assert.ok(BOARD_WATCH_QUIET.has('grunt'))
})

test('first read of a board baselines silently', () => {
  const r = _boardTransitions(null, [
    { id: 't_1', title: 'A', status: 'done', assignee: 'worker' },
    { id: 't_2', title: 'B', status: 'blocked', assignee: 'worker' },
  ])
  assert.deepEqual(ids(r), [])
  assert.equal(r.next.get('t_1'), 'done')
  assert.equal(r.next.get('t_2'), 'blocked')
})

test('done and blocked are spoken, grunt card quiet, no repeat', () => {
  const t0 = [
    { id: 't_1', title: 'Deploy script', status: 'running', assignee: 'worker' },
    { id: 't_2', title: 'README edit', status: 'running', assignee: 'grunt' },
  ]
  let r = _boardTransitions(null, t0)
  assert.deepEqual(ids(r), [])
  const t1 = [
    { id: 't_1', title: 'Deploy script', status: 'done', assignee: 'reviewer', latest_summary: 'Approved d836046. Tests pass.' },
    { id: 't_2', title: 'README edit', status: 'done', assignee: 'grunt' },
    { id: 't_3', title: 'New', status: 'blocked', assignee: 'worker', latest_summary: 'Needs the Unity version' },
  ]
  r = _boardTransitions(r.next, t1)
  assert.deepEqual(ids(r), ['t_1', 't_3'])
  assert.equal(_boardSpeech('atrate-theme', r.spoken[0]),
    'Kanban card "Deploy script" on project atrate-theme is done: Approved d836046')
  assert.equal(_boardSpeech('x', r.spoken[1]),
    'Kanban card "New" on project x is blocked: Needs the Unity version')
  r = _boardTransitions(r.next, t1)
  assert.deepEqual(ids(r), [], 'same status again is not repeated')
})

test('grunt card moving to blocked stays quiet', () => {
  const r = _boardTransitions(new Map([['t_9', 'running']]),
    [{ id: 't_9', title: 'Sub', status: 'blocked', assignee: 'grunt' }])
  assert.deepEqual(ids(r), [])
})

test('running, ready and review transitions are silent', () => {
  const prev = new Map([['a', 'todo'], ['b', 'running'], ['c', 'running']])
  const r = _boardTransitions(prev, [
    { id: 'a', status: 'running', assignee: 'worker' },
    { id: 'b', status: 'ready', assignee: 'worker' },
    { id: 'c', status: 'review', assignee: 'worker' },
  ])
  assert.deepEqual(ids(r), [])
  for (const s of ['running', 'ready', 'review', 'todo']) {
    assert.equal(_boardSpeech('b', { title: 'X', status: s, latest_summary: 'hi' }), '')
  }
})

test('new card appearing as done on a known board is spoken', () => {
  const r = _boardTransitions(new Map(), [{ id: 'n', title: 'N', status: 'done', assignee: 'worker' }])
  assert.deepEqual(ids(r), ['n'])
})

test('only the first sentence kept; trailing . ! ? stripped', () => {
  assert.equal(_boardSpeech('atrate-theme', { title: 'X', status: 'done', latest_summary: 'Simulated finish: announce this. Second.' }),
    'Kanban card "X" on project atrate-theme is done: Simulated finish: announce this')
  assert.equal(_boardSpeech('b', { title: 'Y', status: 'blocked', latest_summary: 'Needs input!' }),
    'Kanban card "Y" on project b is blocked: Needs input')
  assert.equal(_boardSpeech('b', { title: 'Q', status: 'blocked', latest_summary: 'Which version?' }),
    'Kanban card "Q" on project b is blocked: Which version')
  assert.equal(_boardSpeech('b', { title: 'W', status: 'done', latest_summary: 'Shipped it!  Then more? Yes.' }),
    'Kanban card "W" on project b is done: Shipped it')
})

test('no summary -> no colon', () => {
  const s = _boardSpeech('b', { title: 'Z', status: 'done' })
  assert.equal(s, 'Kanban card "Z" on project b is done')
  assert.ok(!s.includes(':'))
})

test('falls back to result, then last_failure_error', () => {
  assert.equal(_boardSpeech('b', { title: 'R', status: 'done', result: 'Merged. Extra.' }),
    'Kanban card "R" on project b is done: Merged')
  assert.equal(_boardSpeech('b', { title: 'F', status: 'blocked', last_failure_error: 'Worker crashed.' }),
    'Kanban card "F" on project b is blocked: Worker crashed')
  assert.equal(_boardSpeech('b', { title: 'P', status: 'done', latest_summary: 'Summary wins.', result: 'not this' }),
    'Kanban card "P" on project b is done: Summary wins')
})
