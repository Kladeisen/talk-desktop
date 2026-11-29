// Matrix axis 2: what happens to the topology. Each event has a start (applied in steady state),
// a lead time before the action, and optionally an end (return, reconnect, boot) applied after the
// action's window. `returns` = ownership comes back at the end, so invariant 4 applies.
// `na` lists the topologies the event cannot happen in, with the reason (never skipped silently).
const LOCAL_ONLY = 'no gateway or second machine: the window, chat and pets share one machine'

export const EVENTS = {
  steady: {
    description: 'no event: the steady state itself',
    returns: true, start() {},
  },
  'profile-switch-return': {
    description: 'the window switches profile (ctx.rest now reaches another broker), then returns after the old lease expired',
    returns: true,
    // The window's route changes during the event: a pop-out opened meanwhile belongs to the away route.
    leavesRoute: true,
    start: w => w.switchRoute(w.topo.away),
    end: w => w.switchRoute(w.topo.window),
  },
  'fresh-chat': {
    description: 'a fresh canonical chat switches the profile and focuses the new chat; the window stays there',
    returns: false,
    start: w => { w.switchRoute(w.topo.fresh); w.focusChat('chat-fresh', w.topo.fresh) },
  },
  'existing-chat': {
    description: 'focus moves to another existing chat on the same route (no profile switch)',
    returns: true,
    start: w => w.focusChat('chat-2'),
  },
  'gateway-drop-reconnect': {
    description: 'the gateway/tunnel to the chat backend drops (http: requests reject; ssh: requests hang until timeout), then reconnects',
    na: { local: LOCAL_ONLY, 'multi-profile': LOCAL_ONLY },
    returns: true,
    start: w => { w.gateway.connections[w.topo.window.connection].state = 'down' },
    end: w => { w.gateway.connections[w.topo.window.connection].state = 'up' },
  },
  'backend-restart': {
    description: "this machine's backend restarts: the broker loses its state; the helper outlives it until it gives up",
    returns: true,
    start: async w => { w.gateway.restartBackend('here', 'default'); await w.advance(3000); w.gateway.startBackend('here', 'default') },
  },
  'renderer-reload': {
    description: 'the Hermes window reloads: no dispose runs; the plugin installs again with the persisted storage',
    returns: true,
    start: w => { w.reload() },
  },
  'machine-reboot': {
    description: 'the chat machine reboots: new bootId, empty broker; an SSH tunnel stays stale (hangs) until it reconnects',
    na: { local: LOCAL_ONLY, 'multi-profile': LOCAL_ONLY },
    returns: true,
    start: w => {
      const conn = w.gateway.connections[w.topo.window.connection]
      w.gateway.reboot(w.topo.remote)
      w.rebootTimer = w.clock.group('event').setTimeout(() => { w.gateway.boot(w.topo.remote); if (conn.kind === 'ssh') conn.state = 'stale' }, 8000)
    },
    end: w => { w.gateway.connections[w.topo.window.connection].state = 'up' },
  },
  'lease-expiry': {
    description: 'the machine is suspended for 9 s: no pulse reaches the broker for longer than LEASE_SECONDS',
    returns: true,
    start: w => { w.clock.jump((w.constants.LEASE_SECONDS + 1) * 1000) },
  },
  'stale-generation': {
    description: "the broker answers the owner's lease with a new generation (409 Stale owner generation)",
    returns: true,
    start: w => { w.ownerBroker().rotateGeneration() },
  },
  'route-404': {
    description: "this machine's backend has no /companion routes (an older plugin): every call answers 404",
    returns: false,
    start: w => { w.ownerBroker().fault('*', 'routeMissing') },
  },
  'oversize-413': {
    description: 'the presentation outgrows the body limit: every pulse answers 413 Presentation too large',
    returns: false,
    start: w => { w.ownerBroker().fault('pulse', 'presentationTooLarge') },
  },
  'runtime-503': {
    description: 'the helper crashes and the native runtime is gone: launch answers 503 Missing native runtime',
    returns: false,
    start: w => { w.runtime.ok = false; w.helper()?.crash() },
  },
}
