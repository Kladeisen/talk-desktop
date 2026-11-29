// Fakes for the topology harness: clock and timers, storage that survives a renderer reload,
// gateway (route -> backend), broker (mirrors dashboard/companion_broker.py), helper child
// (mirrors companion/native_helper.py, running the real companion/view.js) and REST.
// Everything runs on one fake clock; nothing touches the network, GTK or a real backend.
import vm from 'node:vm'
import { load } from './slices.mjs'

// ── Broker contract ──────────────────────────────────────────────────────
// Constants and every status the fake broker answers, with the exact message of
// dashboard/companion_broker.py. H2 (tests/test_topology_*.py) cross-checks this table against
// the real broker, so keep one row per distinct (status, message) the renderer can see.
export const BROKER = {
  LEASE_SECONDS: 8, MAX_BODY: 16384, MAX_IMAGE_BODY: 11_500_000, USER_CLOSE_EXIT: 3, COMMAND_TIMEOUT_S: 15,
  WATCH_MS: 1000,          // watch() loop
  HELPER_POLL_MS: 200,     // native_helper worker: wake.wait(.2)
  HELPER_GIVE_UP_MS: 5000, // native_helper: stop after >5 s without a successful /state
  ACTIONS: ['start', 'stop', 'setMuted', 'chat', 'transcript', 'reply', 'bots', 'hidePet', 'botChat', 'botDismiss', 'transcriptOut', 'transcriptIn'],
}
export const STATUS = {
  ownerUnavailable: [401, 'Owner unavailable'],
  helperAuth: [401, 'Helper authentication required'],
  routeLocal: [403, 'Companion requires a verified local owner route'],
  routeRenderer: [403, 'Renderer host requires a remote connection id'],
  routeProfile: [403, 'Companion requires a verified owner route'],
  routeMissing: [404, 'Not Found'],                       // FastAPI default: the plugin route is not mounted
  alreadyOwned: [409, 'Companion already has an owner'],
  staleGeneration: [409, 'Stale owner generation'],
  actionUnavailable: [409, 'Action unavailable'],
  botActionUnavailable: [409, 'Bot action unavailable'],
  noPresentation: [409, 'Owner has not published presentation'],
  otherProcess: [409, 'Another local plugin process owns the pop-out pet'],
  userClosed: [410, 'Pop-out closed by the user'],
  voiceOwnerGone: [410, 'Voice owner disconnected'],      // /command without an owner
  helperOwnerGone: [410, 'Owner disconnected'],           // helper /state without an owner
  presentationTooLarge: [413, 'Presentation too large'],
  imageTooLarge: [413, 'Image too large'],
  tooManyPending: [429, 'Too many pending commands'],
  missingRuntime: [503, 'Missing native runtime: python-gobject, gtk3, webkit2gtk-4.1, gtk-layer-shell'],
  viewFailed: [503, 'The pop-out pet failed to initialize its view'],
}
export class HttpError extends Error {
  constructor([status, detail]) { super(`${status}: ${JSON.stringify({ detail })}`); this.status = status; this.detail = detail }
}
// How Hermes' REST bridge rejects: Electron's IPC prefix, then "<status>: <body>".
export const ipcError = message => new Error(`Error invoking remote method 'hermes:api': Error: ${message}`)

// ── Clock and timers ─────────────────────────────────────────────────────
// One clock for every context. Timers belong to a group (a renderer generation, a helper, a
// backend process) so a reload or a crash drops exactly that group's timers.
export function createClock(start = 1_000_000) {
  let now = start, serial = 0
  const timers = new Map(), dead = new Set()
  const errors = []
  let minted = 0
  const clock = {
    now: () => now,
    errors,
    // Identities (lease tokens, generations, view tokens) unique across every broker lifetime in
    // this world, like the real broker's secrets.token_urlsafe(): a restarted broker never
    // re-issues a token or generation it (or any other broker) issued before. Deterministic per world.
    mint: () => ++minted,
    group(name) {
      return {
        setTimeout: (fn, ms) => { const id = ++serial; if (!dead.has(name)) timers.set(id, { fn, when: now + Math.max(0, Number(ms) || 0), group: name }); return id },
        clearTimeout: id => { timers.delete(id) },
      }
    },
    // The group is gone (process exit, renderer reload): its timers never fire again.
    drop(name) { dead.add(name); for (const [id, t] of timers) if (t.group === name) timers.delete(id) },
    pending: name => [...timers.values()].filter(t => !name || t.group === name).length,
    // A suspended machine: time passes, nothing runs; overdue timers fire on the next advance.
    jump(ms) { now += ms },
    async flush() { await new Promise(resolve => setImmediate(resolve)) },
    async advance(ms, onStep = () => {}) {
      const end = now + ms
      await clock.flush(); onStep()
      for (;;) {
        let next = null
        for (const [id, t] of timers) if (t.when <= end && (!next || t.when < next[1].when || (t.when === next[1].when && id < next[0]))) next = [id, t]
        if (!next) break
        now = Math.max(now, next[1].when); timers.delete(next[0])
        try { const r = next[1].fn(); if (r && typeof r.catch === 'function') r.catch(error => errors.push({ t: now, group: next[1].group, error: String(error?.stack || error) })) }
        catch (error) { errors.push({ t: now, group: next[1].group, error: String(error?.stack || error) }) }
        await clock.flush(); onStep()
      }
      now = end
      await clock.flush(); onStep()
    },
  }
  // Date inside every context: Date.now() and new Date() follow the fake clock.
  clock.Date = class ClockDate extends Date { constructor(...args) { if (args.length) super(...args); else super(now) } static now() { return now } }
  return clock
}

// ── Storage that survives a renderer reload ──────────────────────────────
export function createStorage(map = new Map()) {
  return { map, get: key => (map.has(key) ? map.get(key) : null), set: (key, value) => { map.set(key, String(value)) }, remove: key => map.delete(key) }
}

// ── The pop-out DOM (sliced from tools/popout-close-test.mjs) ────────────
let ElementClass = null
export function domClass() {
  if (!ElementClass) { const scope = vm.createContext({}); load().dom.runInContext(scope); ElementClass = scope.Element }
  return ElementClass
}

// ── Helper child: native_helper.py running the real view.js ──────────────
// Polls its broker's helper server every 200 ms (/command for queued clicks, then /state), shows
// the view, gives up after 5 s without a good /state, and on a local close POSTs /closed and exits 3.
export function createHelper({ clock, broker, id, world }) {
  const group = 'helper:' + id
  const { setTimeout, clearTimeout } = clock.group(group)
  const Element = domClass()
  const posted = [], bubbleLog = [], queue = []
  const helper = { id, broker, install: broker.install, alive: true, exitCode: null, started: clock.now(), stoppedAt: null,
    ready: false, closedByUser: false, state: null, posted, bubbleLog, received: 0 }
  // The status bubble records what it says (visible reasons such as "Action timed out").
  const bubble = new Element('div', 'status')
  let text = ''
  Object.defineProperty(bubble, 'textContent', { get: () => text, set: value => { text = String(value); bubbleLog.push({ t: clock.now(), text }) } })
  const byId = { pet: new Element('canvas', 'pet'), status: bubble, close: new Element('button', 'close') }
  const created = []
  const document = {
    getElementById: name => byId[name] || null,
    createElement: tag => { const el = new Element(tag); created.push(el); return el },
    head: new Element('head'), body: new Element('body'), documentElement: { style: { setProperty() {} } },
  }
  const scope = vm.createContext({
    document, innerWidth: 384, innerHeight: 320, Date: clock.Date, CanvasRenderingContext2D: class {},
    Image: class { set src(v) { this._src = v } },  // no sheet decode: no animation loop
    performance: { now: () => clock.now() }, requestAnimationFrame: () => 0, addEventListener() {},
    webkit: { messageHandlers: { companion: { postMessage: raw => onPost(JSON.parse(raw)) } } },
    setTimeout, clearTimeout,
  })
  scope.window = scope
  let last = clock.now(), previous = null, stopping = false
  const evaluate = value => { if (!helper.alive) return; helper.received++; scope.petReceive(value) }
  const exit = code => {
    if (!helper.alive) return
    helper.alive = false; helper.exitCode = code; helper.stoppedAt = clock.now()
    clock.drop(group)
    world?.onHelperExit?.(helper)
  }
  const stop = () => { if (stopping) return; stopping = true; exit(helper.closedByUser ? BROKER.USER_CLOSE_EXIT : 0) }
  const call = (path, payload) => broker.helperRequest(path, payload, helper)
  function onPost(message) {
    posted.push({ t: clock.now(), ...message })
    if (message.type === 'ready') helper.ready = true
    else if (message.type === 'command') queue.push(message.command)
    else if (message.type === 'close') {
      // close_locally(): vanish now, tell the broker it was the user, then quit with USER_CLOSE_EXIT.
      if (stopping) return
      stopping = true; helper.closedByUser = true; helper.hidden = true
      try { call('/closed', {}) } catch {}
      exit(BROKER.USER_CLOSE_EXIT)
    }
  }
  const poll = () => {
    if (!helper.alive || stopping) return
    try {
      while (queue.length) {
        const command = queue.shift()
        try { call('/command', command) }
        catch { evaluate({ warning: 'Action unavailable', ...(typeof command?.id === 'string' ? { failed: command.id } : {}) }) }
      }
      const result = call('/state', {})
      last = clock.now()
      helper.state = result.state
      const key = JSON.stringify(result)
      if (helper.ready && key !== previous) { previous = key; evaluate(result) }
    } catch {
      previous = null
      if (helper.ready) evaluate({ error: 'Owner disconnected' })
      if (clock.now() - last > BROKER.HELPER_GIVE_UP_MS) { stop(); return }
    }
    if (helper.alive && !stopping) setTimeout(poll, BROKER.HELPER_POLL_MS)
  }
  load().view.runInContext(scope)
  setTimeout(poll, BROKER.HELPER_POLL_MS)
  Object.assign(helper, {
    scope, byId, bubble, created,
    terminate: () => exit(-15),
    crash: () => exit(1),
    // The main pet is on screen: the helper runs and its last presentation shows the pet.
    petShown: () => helper.alive && !helper.hidden && helper.state?.petVisible === true,
    button: action => created.find(el => el.dataset?.action === action) || null,
    clickClose: () => { byId.close.click() },
  })
  return helper
}

// ── Broker: dashboard/companion_broker.py semantics ──────────────────────
// One per backend process. `install` is shared by every backend of one plugin install (its file
// lock admits one helper). Faults are injected per path: { status: STATUS.x, times: n|Infinity }.
export function createBroker({ clock, id, install, world, petSheet = null, runtimeOk = () => true }) {
  const group = 'backend:' + id
  const { setTimeout } = clock.group(group)
  // This broker process' lifetime: the id stays (it names the route's backend), identities do not.
  const life = clock.mint()
  const b = {
    id, life, install, dead: false, owner: null, state: null, pending: new Map(), done: new Map(), child: null,
    closedByUser: null, sprites: new Map(), faults: new Map(), log: [], viewToken: null,
    // Capabilities an older owner would not publish (e.g. 'hidePet' before t_1843ef7c).
    dropCapabilities: new Set(),
  }
  const fail = key => { throw new HttpError(STATUS[key]) }
  const expired = () => b.owner && (clock.now() - b.owner.pulse) / 1000 > BROKER.LEASE_SECONDS
  const expire = () => { if (expired()) close() }
  const childRunning = () => !!b.child && b.child.alive
  function close() {
    if (b.owner && b.child && !b.child.alive && b.child.exitCode === BROKER.USER_CLOSE_EXIT) b.closedByUser = b.owner.token
    b.owner = null; b.state = null; b.pending.clear(); b.done.clear(); b.viewToken = null
    const child = b.child; b.child = null
    if (child?.alive) child.terminate()
    if (install.lock === b) install.lock = null
  }
  function authenticate(data) {
    expire()
    if (!b.owner || String(data?.token || '') !== b.owner.token) {
      if (b.closedByUser && String(data?.token || '') === b.closedByUser) fail('userClosed')
      fail('ownerUnavailable')
    }
    if (data.generation !== b.owner.generation) fail('staleGeneration')
  }
  function complete(rid, ack) { b.pending.delete(rid); b.done.set(rid, ack); while (b.done.size > 256) b.done.delete(b.done.keys().next().value) }
  const ops = {
    claim(data) {
      expire()
      if (b.owner) fail('alreadyOwned')
      const host = data.host || 'backend'
      if (typeof data.profile !== 'string' || !data.profile) fail('routeProfile')
      if (host === 'renderer') { if (typeof data.connection !== 'string' || data.connection === 'local') fail('routeRenderer') }
      else if (data.connection !== 'local') fail('routeLocal')
      const n = clock.mint()
      b.owner = { token: `${id}~${life}#${n}`, generation: `${id}~${life}@g${n}`, profile: data.profile, connection: host === 'backend' ? 'local' : data.connection, host, pulse: clock.now() }
      return { token: b.owner.token, generation: b.owner.generation }
    },
    pulse(data) {
      authenticate(data)
      if (!data.state || typeof data.state !== 'object' || !Array.isArray(data.state.capabilities)) throw new HttpError([400, 'Invalid controls'])
      b.state = b.dropCapabilities.size ? { ...data.state, capabilities: data.state.capabilities.filter(a => !b.dropCapabilities.has(a)) } : data.state
      b.owner.pulse = clock.now()
      for (const [rid, entry] of [...b.pending]) if ((clock.now() - entry.time) / 1000 > BROKER.COMMAND_TIMEOUT_S) complete(rid, { ok: false, error: 'Command timed out' })
      for (const ack of (data.acks || []).slice(0, 32)) if (b.pending.has(ack.id)) complete(ack.id, { ok: ack.ok, error: String(ack.error || '').slice(0, 100) })
      return { generation: b.owner.generation, commands: [...b.pending.values()].map(e => e.command), helper: childRunning(), ...(b.closedByUser === b.owner.token ? { userClosed: true } : {}) }
    },
    launch(data) {
      authenticate(data)
      if (childRunning()) return { running: true, singleton: true }
      if (!b.state) fail('noPresentation')
      if (!runtimeOk()) fail('missingRuntime')
      if (install.lock && install.lock !== b && !install.lock.dead && install.lock.child?.alive) fail('otherProcess')
      install.lock = b
      b.viewToken = 'view#' + clock.mint()
      b.child = world.spawnHelper(b)
      b.owner.pulse = clock.now()
      const generation = b.owner.generation
      const watch = () => {
        if (b.dead || !b.owner || b.owner.generation !== generation) return
        expire()
        if (b.child && !b.child.alive) { close(); return }
        if (b.owner) setTimeout(watch, BROKER.WATCH_MS)
      }
      setTimeout(watch, BROKER.WATCH_MS)
      return { running: true, ready: true, runtime: 'fake' }
    },
    release(data) {
      authenticate(data); close()
      return { released: true, ...(b.closedByUser && String(data.token || '') === b.closedByUser ? { userClosed: true } : {}) }
    },
    capabilities: () => ({ desktopWindows: true, rendererHost: true, reason: '' }),
    'pet-sprite': data => {
      if (!petSheet) throw new HttpError([404, 'No pet installed for that profile'])
      return { spriteId: petSheet.id, sprite: petSheet.data, slug: 'pet-' + data.profile }
    },
    'host/image': data => {
      expire(); authenticate(data)
      if (typeof data.id !== 'string' || !/^[0-9a-f]{64}$/.test(data.id)) throw new HttpError([400, 'Invalid image id'])
      if (typeof data.data !== 'string' || !/^data:image\/(png|webp|jpeg);base64,/.test(data.data)) throw new HttpError([400, 'Invalid image data'])
      if (data.data.length > BROKER.MAX_IMAGE_BODY) fail('imageTooLarge')
      b.sprites.set(data.id, data.data)
      return { ok: true, id: data.id }
    },
    bots: data => ({ bots: Object.fromEntries((data.bots || []).map(name => [name, world.botFeed?.(b, name) || {}])) }),
    image: data => ({ data: world.imageData?.(b, data.id) ?? 'data:image/webp;base64,AAAA' }),
  }
  // The FastAPI router: size limit, then the handler. Faults stand in for an older or broken backend.
  b.handle = (path, body) => {
    if (b.dead) throw new Error('ECONNREFUSED')
    const op = path.replace(/^\/companion\//, '')
    const fault = b.faults.get(op) || b.faults.get('*')
    b.log.push({ t: clock.now(), op, token: body?.token, fault: fault ? fault.status[0] : undefined })
    if (fault && fault.times > 0) { fault.times--; throw new HttpError(fault.status) }
    if (!ops[op]) fail('routeMissing')
    const limit = op === 'host/image' ? BROKER.MAX_IMAGE_BODY : BROKER.MAX_BODY
    const size = op === 'host/image' ? String(body?.data || '').length : JSON.stringify(body || {}).length
    if (size > limit) fail(op === 'host/image' ? 'imageTooLarge' : 'presentationTooLarge')
    const reply = ops[op](body || {})
    if (op === 'launch' && reply.running === true) world.onLaunch?.(b, body)
    if (op === 'claim') world.onClaim?.(b, reply)
    return reply
  }
  // The helper's own HTTP server lives in the backend process: gone with it.
  b.helperRequest = (path, payload, helper) => {
    if (b.dead) throw new Error('ECONNREFUSED')
    if (b.child !== helper || !b.viewToken) fail('helperAuth')
    const fault = b.faults.get('helper:' + path)
    if (fault && fault.times > 0) { fault.times--; throw new HttpError(fault.status) }
    if (path === '/state') {
      expire()
      if (!b.owner) fail('helperOwnerGone')
      return { generation: b.owner.generation, state: { ...(b.state || {}) }, acks: Object.fromEntries(b.done) }
    }
    if (path === '/closed') { if (b.owner) b.closedByUser = b.owner.token; return { closed: true } }
    if (path === '/command') {
      const data = payload
      expire()
      if (!b.owner || !b.state) fail('voiceOwnerGone')
      if (data.generation !== b.owner.generation) fail('staleGeneration')
      if (!BROKER.ACTIONS.includes(data.action)) throw new HttpError([400, 'Unknown action'])
      if (b.done.has(data.id)) return { duplicate: true, ...b.done.get(data.id) }
      if (b.pending.has(data.id)) return { pending: true }
      const botAction = ['botChat', 'botDismiss'].includes(data.action)
      if (!botAction && !b.state.capabilities.includes(data.action)) fail('actionUnavailable')
      if (b.pending.size >= 32) fail('tooManyPending')
      b.pending.set(data.id, { time: clock.now(), command: { ...data } })
      return { pending: true }
    }
    fail('routeMissing')
  }
  // op is a router path without /companion/ ('pulse', '*'), or 'helper:/state' / 'helper:/command'.
  b.fault = (op, key, times = Infinity) => { b.faults.set(op, { status: STATUS[key], times }) }
  // A request to op that never answers (a stalled backend or a stale tunnel for that call only).
  b.hangs = new Set()
  b.hang = op => { b.hangs.add(op) }
  b.clearFaults = () => { b.faults.clear(); b.hangs.clear() }
  // The backend process dies: no close(), so the helper (its own session) outlives it until it gives up.
  b.kill = () => { b.dead = true; clock.drop(group); if (install.lock === b) install.lock = null }
  // A generation re-issued under the same token (e.g. a duplicate owner echoing an old generation).
  b.rotateGeneration = () => { if (b.owner) b.owner.generation += "'" }
  b.live = () => !b.dead && !!b.owner && (clock.now() - b.owner.pulse) / 1000 <= BROKER.LEASE_SECONDS
  b.helperAlive = childRunning
  return b
}

// ── Gateway: route (connectionId/profile) -> backend ─────────────────────
// Connections have a kind: 'local' (in-process backend), 'http' (a direct remote gateway: a drop
// rejects at once) or 'ssh' (a tunnel: a drop or a stale tunnel hangs until the request times out).
export function createGateway({ clock }) {
  const { setTimeout } = clock.group('net')
  const machines = {}, connections = {}, backends = new Map(), calls = []
  const gateway = {
    machines, connections, backends, calls,
    addMachine(name) { machines[name] = { name, bootId: name + '-boot1', boots: 1, up: true, installs: {} }; return machines[name] },
    install(machine, name = 'main') { return (machines[machine].installs[name] ||= { machine, name, lock: null }) },
    addConnection(id, machine, kind) { connections[id] = { id, machine, kind, state: 'up' }; return connections[id] },
    // A backend process for one profile on one machine (Hermes runs one per profile).
    addBackend(machine, profile, make) { const key = machine + '/' + profile; backends.set(key, { key, machine, profile, make, broker: make(), up: true }); return backends.get(key) },
    backend: (machine, profile) => backends.get(machine + '/' + profile) || null,
    restartBackend(machine, profile) { const be = gateway.backend(machine, profile); be.broker.kill(); be.up = false; return be },
    startBackend(machine, profile) { const be = gateway.backend(machine, profile); be.broker = be.make(); be.up = true; return be },
    reboot(machine) {
      const m = machines[machine]; m.up = false
      for (const be of backends.values()) if (be.machine === machine) { be.broker.kill(); be.up = false }
      for (const install of Object.values(m.installs)) install.lock = null
    },
    boot(machine) {
      const m = machines[machine]; m.up = true; m.boots++; m.bootId = machine + '-boot' + m.boots
      for (const be of backends.values()) if (be.machine === machine) { be.broker = be.make(); be.up = true }
    },
    // One REST request on a route. timeoutMs as Hermes' REST bridge: a hanging request rejects then.
    request(connectionId, profile, path, body, timeoutMs = 30000, via = 'rest') {
      const conn = connections[connectionId]
      const record = { t: clock.now(), via, route: connectionId + '/' + profile, path, token: body?.token }
      calls.push(record)
      const hang = why => new Promise((_, reject) => setTimeout(() => { record.result = 'timeout'; reject(ipcError(why + ' timed out after ' + timeoutMs + ' ms')) }, timeoutMs))
      if (!conn) { record.result = 'no-route'; return Promise.reject(ipcError('Unknown connection ' + connectionId)) }
      const machine = machines[conn.machine]
      const stale = conn.state === 'stale'
      if (conn.state === 'down' || stale || !machine.up) {
        if (conn.kind === 'ssh' || stale) return hang('Request')
        record.result = 'refused'; return Promise.reject(ipcError('connect ECONNREFUSED'))
      }
      const be = gateway.backend(conn.machine, profile || 'default')
      if (!be || !be.up) { record.result = 'refused'; return Promise.reject(ipcError('connect ECONNREFUSED')) }
      if (be.broker.hangs.has(path.replace(/^(\/api\/plugins\/talk-desktop)?\/companion\//, ''))) return hang('Request')
      try {
        const reply = be.broker.handle(path.replace(/^\/api\/plugins\/talk-desktop/, ''), structuredClone(body ?? {}))
        record.result = 'ok'
        return Promise.resolve(structuredClone(reply))
      } catch (error) {
        record.result = error.status || 'error'
        return Promise.reject(ipcError(error.message))
      }
    },
  }
  return gateway
}
