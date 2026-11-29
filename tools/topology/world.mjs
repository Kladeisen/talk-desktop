// A simulated world for one topology: machines, backends with fake brokers, helpers running the
// real view.js, and a renderer running the real installCompanionTransport + installHostedBots.
// Monitors (invariants.mjs) run after every timer step.
import vm from 'node:vm'
import { AsyncLocalStorage } from 'node:async_hooks'
import { load } from './slices.mjs'
import { createClock, createStorage, createGateway, createBroker, createHelper, BROKER } from './fakes.mjs'
import { TOPOLOGIES, CASE_TOPOLOGIES } from './topologies.mjs'
import { createMonitors } from './invariants.mjs'

export const SHEET = { id: 'a'.repeat(64), data: 'data:image/webp;base64,AAAA' }
export const NOTICE_MS = 4000  // a toast without durationMs (assumed Hermes default)
const AVATAR = name => (name.charCodeAt(0).toString(16).padStart(2, '0')).repeat(32)

const atom = (value, onChange) => {
  const listeners = new Set()
  return { get: () => value, set: next => { if (next === value) return; value = next; for (const fn of [...listeners]) fn(next); onChange?.() }, listen: fn => { listeners.add(fn); return () => listeners.delete(fn) } }
}

// options: storage (a reload-surviving store), runtimeOk (launch runtime check), sheet (every
// backend's pet sheet {id, data}).
export function createWorld(topologyName, { storage = createStorage(), runtimeOk = null, sheet = SHEET } = {}) {
  const topo = TOPOLOGIES[topologyName] || CASE_TOPOLOGIES[topologyName]
  if (!topo) throw new Error('Unknown topology ' + topologyName)
  const clock = createClock()
  const gateway = createGateway({ clock })
  const world = {
    name: topologyName, topo, clock, gateway, storage,
    helpers: [], notices: [], panel: [], actions: [], launches: [], claims: [], renderers: [], opened: [],
    // The cause of what the renderer says: an action run through world.as(cause, fn) tags every
    // notice and panel error raised synchronously or in its promise continuations. Fake timer
    // callbacks are not bound, so a later pulse or retry loop never inherits an action's cause.
    causes: new AsyncLocalStorage(),
    runtime: { ok: true },
    intent: { pet: false, bots: topo.botsOn, userClosed: false },
  }
  const runtimeCheck = runtimeOk || (() => world.runtime.ok)
  let helperSerial = 0
  world.spawnHelper = broker => { const h = createHelper({ clock, broker, id: ++helperSerial, world }); world.helpers.push(h); return h }
  world.onLaunch = (broker, body) => world.launches.push({ t: clock.now(), broker: broker.id, token: body.token })
  world.onClaim = (broker, reply) => world.claims.push({ t: clock.now(), broker: broker.id, token: reply.token })
  world.botFeed = (_broker, name) => ({ avatarId: AVATAR(name) })
  world.imageData = () => SHEET.data
  for (const name of topo.machines) gateway.addMachine(name)
  for (const [id, machine, kind] of topo.connections) gateway.addConnection(id, machine, kind)
  for (const [machine, profile] of topo.backends) {
    const install = gateway.install(machine)
    gateway.addBackend(machine, profile, () => createBroker({ clock, id: machine + '/' + profile, install, world, petSheet: sheet, runtimeOk: runtimeCheck }))
  }
  // The backend that owns the pets: always this machine's own default backend (the local
  // transport's local/default, or the hosted pump's bridge to connectionId 'local').
  world.ownerBackend = () => gateway.backend('here', 'default')
  world.ownerBroker = () => world.ownerBackend().broker
  world.install = () => gateway.install('here')
  world.aliveHelpers = (install = world.install()) => world.helpers.filter(h => h.alive && h.install === install)
  world.helper = () => world.aliveHelpers().at(-1) || null
  world.petShown = () => world.aliveHelpers().some(h => h.petShown())
  world.botWindows = () => world.aliveHelpers().some(h => (h.state?.bots || []).length > 0)

  // ── Renderer: the plugin in the Hermes window ──────────────────────────
  // Hermes restores the window's route on reload, so the atoms are shared across generations.
  const changedRoute = () => world.renderer?.routeChanged()
  const atoms = {
    connectionId: atom(topo.window.connection, changedRoute), profile: atom(topo.window.profile, changedRoute),
    focusedSessionOwner: atom({ connectionId: topo.window.connection, profile: topo.window.profile }, changedRoute),
    focusedSessionProfile: atom(topo.window.profile), focusedSessionId: atom('chat-1'), focusedStoredSessionId: atom('stored-1'),
  }
  world.atoms = atoms
  let generation = 0
  world.createRenderer = () => {
    const gen = ++generation, group = 'renderer:' + gen
    const timers = clock.group(group)
    const r = { gen, group, dead: false, contributions: [], disposers: [], listeners: {}, openSessions: [], replies: [] }
    const never = new Promise(() => {})
    const ctx = {
      storage: { get: key => storage.get(key), set: (key, value) => storage.set(key, value) },
      register: c => r.contributions.push(c),
      onDispose: fn => r.disposers.push(fn),
      // ctx.rest follows the window's ACTIVE route, like Hermes' plugin REST.
      rest: (url, options = {}) => r.dead ? never : gateway.request(atoms.connectionId.get(), String(atoms.profile.get() || '').trim() || 'default', url, options.body, options.timeoutMs, 'rest:' + gen),
    }
    const window = {
      addEventListener: (type, fn) => { (r.listeners[type] ||= []).push(fn) },
      removeEventListener: (type, fn) => { r.listeners[type] = (r.listeners[type] || []).filter(f => f !== fn) },
      dispatchEvent: event => {
        if (r.dead) return true
        // The panel's error lines: petCompanion.error, and petCompanion.restoreError, which the Pets &
        // voice panel renders as its own alert under the Restore pets button (data-talk-restore-error).
        // Log each change with its cause.
        if (event.type === 'talk-desktop:companion') {
          for (const [field, key] of [['error', 'panelError'], ['restoreError', 'panelRestoreError']]) {
            const error = String(r.scope?.__topology?.companion()?.[field] || '')
            if (error === (r[key] || '')) continue
            r[key] = error
            const shown = world.panel.findLast(p => p.gen === gen && p.field === field)
            if (shown && shown.until === null) shown.until = clock.now()
            if (error) world.panel.push({ t: clock.now(), gen, field, cause: world.causes.getStore() ?? null, error, until: null })
          }
        }
        for (const fn of [...(r.listeners[event.type] || [])]) fn(event)
        return true
      },
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      // The app bridge: always this machine's own backend (connectionId 'local', profile 'default').
      hermesDesktop: { api: ({ path, body, connectionId, profile, timeoutMs }) => r.dead ? never : gateway.request(connectionId, profile, path, body, timeoutMs, 'bridge:' + gen) },
    }
    // Bot tracker: the roster is the topology's bot profiles.
    let botsOn = world.intent.bots
    const botTracker = {
      enabled: () => botsOn,
      setEnabled: on => { on = !!on; if (on === botsOn) return; botsOn = on; world.intent.bots = on; window.dispatchEvent({ type: 'talk-desktop:state' }) },
      bots: () => botsOn ? topo.bots.map(id => ({ id, label: id, status: '', chat: true })) : [],
      refresh: async () => {}, showing: id => botsOn && topo.bots.includes(id),
      openChat: async id => { world.actions.push({ t: clock.now(), action: 'botChat', bot: id, ok: true }) },
      dismiss: id => { world.actions.push({ t: clock.now(), action: 'botDismiss', bot: id, ok: true }) },
      report() {},
    }
    // The live controller (createLiveController's contract): typed actions + a presentation snapshot.
    let live = false, muted = false, voiceOwner = null
    const key = v => String(v ?? '').trim() || 'default'
    const focused = () => ({ runtimeId: atoms.focusedSessionId.get(), storedId: atoms.focusedStoredSessionId.get(), profile: atoms.focusedSessionProfile.get(), connection: atoms.focusedSessionOwner.get()?.connectionId || '' })
    const valid = t => !!t?.runtimeId && !!t?.storedId && !!t?.profile
    const foreground = t => t?.profile === atoms.focusedSessionProfile.get() && (!t?.connection || (t.connection === atoms.connectionId.get() && t.profile === key(atoms.profile.get())))
    const notify = () => window.dispatchEvent({ type: 'talk-desktop:pet-chat' })
    const controller = {
      owner: () => voiceOwner, startTarget: focused,
      snapshot: () => ({
        lifecycle: live ? 'connected' : 'idle', status: '', muted, bands: [], botsEnabled: botsOn,
        bots: scope.__topology.botsOnDesktop() ? botTracker.bots() : [],
        capabilities: [...(valid(focused()) && foreground(focused()) && !live ? ['start'] : []), ...(live ? ['stop', 'setMuted'] : []),
          ...(valid(focused()) && foreground(focused()) ? ['chat'] : []), 'bots', ...(valid(focused()) && foreground(focused()) ? ['reply'] : [])],
      }),
      action: async command => {
        const record = { t: clock.now(), action: command.action, gen, ok: true }
        world.actions.push(record)
        try {
          const handlers = {
            start: () => {
              if (!valid(focused()) || !foreground(focused())) { host.notify({ kind: 'error', message: 'Open a chat first — voice talks to a chat' }); throw new Error('NO_CHAT') }
              live = true; voiceOwner = focused(); notify()
            },
            stop: () => { live = false; voiceOwner = null; notify() },
            setMuted: () => { if (!live || typeof command.muted !== 'boolean') throw new Error('Voice unavailable'); muted = command.muted; notify() },
            chat: () => { if (!valid(focused())) throw new Error('Chat unavailable'); r.openSessions.push({ t: clock.now(), ...focused() }) },
            bots: async () => { botTracker.setEnabled(!botTracker.enabled()); await scope.__topology.companion().syncBots?.() },
            hidePet: () => scope.__topology.companion().hide?.(),
            reply: () => { if (!foreground(focused())) throw new Error('Open a chat first'); r.replies.push({ t: clock.now(), text: command.text }) },
          }
          if (!handlers[command.action]) throw new Error('Unknown action')
          await handlers[command.action]()
        } catch (error) { record.ok = false; record.error = String(error?.message || error); throw error }
      },
    }
    r.routeChanged = () => { if (voiceOwner && !foreground(voiceOwner)) { live = false; voiceOwner = null } notify() }
    r.startCall = () => { live = true; voiceOwner = focused() }
    r.controller = controller
    const host = {
      state: atoms,
      // A toast stays up for durationMs (Hermes' default toast: NOTICE_MS).
      notify: note => { if (!r.dead) world.notices.push({ t: clock.now(), gen, cause: world.causes.getStore() ?? null, kind: note.kind, message: String(note.message), until: clock.now() + (Number(note.durationMs) || NOTICE_MS) }) },
      request: async () => ({}),
    }
    const scope = vm.createContext({
      host, ctx, sdk: {}, window, document: { documentElement: {} },
      CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
      Date: clock.Date, setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout,
      botTracker, liveController: controller, petStorage: ctx.storage, petSizes: { pet: 100, bots: 100 }, petBotReset: 0, petChat: null,
      console,
    })
    load().renderer.runInContext(scope)
    r.scope = scope; r.ctx = ctx; r.window = window; r.botTracker = botTracker
    r.companion = () => scope.__topology.companion()
    // register(): transport first, then the hosted pump (desktop/plugin.js register order).
    const installed = scope.__topology.install(ctx, controller)
    r.disposers.push(installed.transport, installed.hosted)
    r.run = id => r.contributions.find(c => c.id === id)?.data?.run?.()
    r.trace = () => { try { return JSON.parse(storage.get('hostTrace.v1') || '[]') } catch { return [] } }
    // A renderer reload: the page is gone without running dispose; its timers and requests die.
    r.kill = () => { r.dead = true; clock.drop(group) }
    r.dispose = () => { for (const fn of r.disposers) try { fn() } catch {} }
    world.renderers.push(r)
    world.renderer = r
    return r
  }
  world.companion = () => world.renderer.companion()
  // Desktop bot windows are wanted: bot pets on, a roster to show, placement on the desktop.
  world.wantBots = () => world.renderer.botTracker.enabled() && topo.bots.length > 0 && world.renderer.scope.__topology.botsOnDesktop()
  world.monitors = createMonitors(world)
  world.advance = ms => clock.advance(ms, () => world.monitors.step())
  world.switchRoute = ({ connection, profile }, { focus = true } = {}) => {
    atoms.connectionId.set(connection); atoms.profile.set(profile)
    if (focus) { atoms.focusedSessionProfile.set(profile); atoms.focusedSessionOwner.set({ connectionId: connection, profile }) }
  }
  world.focusChat = (id, { connection = atoms.connectionId.get(), profile = atoms.profile.get() } = {}) => {
    atoms.focusedSessionId.set(id); atoms.focusedStoredSessionId.set('stored-' + id)
    atoms.focusedSessionProfile.set(profile); atoms.focusedSessionOwner.set({ connectionId: connection, profile })
  }
  world.reload = () => { world.renderer.kill(); return world.createRenderer() }
  // The user pops the pet out from the palette (or the in-app pet's pop-out button).
  world.popOut = async () => {
    world.intent.pet = true; world.intent.userClosed = false
    world.opened.push(clock.now())
    // A palette click does not block the user: wait for what settles without fake time passing, not
    // for the whole attempt (a restore that waits out another owner's lease needs the clock to move).
    void Promise.resolve(world.renderer.run('pet-pop-out')).catch(() => {})
    await clock.flush()
  }
  // Steady state for a cell: plugin loaded, pop-out open (and bot pets per topology).
  world.boot = async ({ popOut = true, settle = 3000 } = {}) => {
    world.createRenderer()
    await world.advance(500)
    if (popOut) await world.popOut()
    await world.advance(settle)
    return world
  }
  // Scenario-level reasons: what the renderer told the user at or after t (a notice raised since t,
  // a panel error set since t). A toast or panel error already shown before t explains nothing that
  // happened later, so it never counts.
  world.reasonsSince = t => [
    ...world.notices.filter(n => n.t >= t).map(n => 'notice: ' + n.message),
    ...world.panel.filter(p => p.t >= t).map(p => 'panel: ' + p.error),
  ]
  // Action-level reasons: only feedback the action itself caused (raised inside world.as(cause, fn))
  // at or after t. A scenario notice (the profile-switch announcement, an unrelated 'Settings saved'
  // toast, a failed pulse) never explains a click.
  world.as = (cause, fn) => world.causes.run(cause, fn)
  world.reasonsFor = (cause, t) => [
    ...world.notices.filter(n => n.cause === cause && n.t >= t).map(n => 'notice: ' + n.message),
    ...world.panel.filter(p => p.cause === cause && p.t >= t).map(p => 'panel: ' + p.error),
  ]
  world.constants = BROKER
  return world
}
