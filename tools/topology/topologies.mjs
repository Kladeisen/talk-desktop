// Matrix axis 1: where the window, its chat and the pets live.
// The fake gateway maps a route (connectionId/profile) to a backend process {machine, profile}; all
// backends on one machine share one plugin install (one helper at a time, the broker's file lock).
// `here` is always the machine whose screen shows the pets and whose renderer runs the plugin.
export const TOPOLOGIES = {
  local: {
    description: 'window, chat and pets on this machine; local/default only',
    machines: ['here'],
    connections: [['local', 'here', 'local']],
    backends: [['here', 'default'], ['here', 'remote-screen']],
    window: { connection: 'local', profile: 'default' },
    away: { connection: 'local', profile: 'remote-screen' },   // where a profile switch goes
    fresh: { connection: 'local', profile: 'remote-screen' },  // a fresh canonical chat's profile
    bots: [], botsOn: false, hosted: false,
  },
  'hosted-here': {
    description: 'chat on a remote connection (direct HTTP gateway); the hosted pump draws the pets here',
    machines: ['here', 'there'],
    connections: [['local', 'here', 'local'], ['remote-a', 'there', 'http']],
    backends: [['here', 'default'], ['there', 'default'], ['there', 'other']],
    window: { connection: 'remote-a', profile: 'default' },
    away: { connection: 'remote-a', profile: 'other' },
    fresh: { connection: 'remote-a', profile: 'other' },
    bots: [], botsOn: false, hosted: true, remote: 'there',
  },
  'remote-viewer': {
    description: 'the chat backend is another machine behind an SSH/Tailscale tunnel; pets and bot pets on the viewer',
    machines: ['here', 'there'],
    connections: [['local', 'here', 'local'], ['ssh-b', 'there', 'ssh']],
    backends: [['here', 'default'], ['there', 'default'], ['there', 'other'], ['there', 'alpha']],
    window: { connection: 'ssh-b', profile: 'default' },
    away: { connection: 'ssh-b', profile: 'other' },
    fresh: { connection: 'ssh-b', profile: 'alpha' },
    bots: ['alpha'], botsOn: true, hosted: true, remote: 'there',
  },
  'multi-profile': {
    description: 'several profiles and bot profiles on one install; a profile switch changes the ctx.rest broker',
    machines: ['here'],
    connections: [['local', 'here', 'local']],
    backends: [['here', 'default'], ['here', 'alpha'], ['here', 'beta'], ['here', 'remote-screen']],
    window: { connection: 'local', profile: 'default' },
    away: { connection: 'local', profile: 'alpha' },
    fresh: { connection: 'local', profile: 'beta' },
    bots: ['alpha', 'beta'], botsOn: true, hosted: false,
  },
}

// Topologies used by named cases only (not matrix axes, so they add no cells).
export const CASE_TOPOLOGIES = {
  // "Remote" gateway that is the same install as local: e.g. a ThinkPad window on the remote-gw
  // connection, run on the ThinkPad itself. Hermes core's bot relay traces this as
  // `bot-relay ... MISROUTED (same install as local)` (apps/desktop/src/plugins/hermes-bots/relay.ts,
  // rosterTrace). Both connections reach the SAME backend process and broker: ctx.rest on
  // 'self-ssh' and the app bridge to 'local' land on here/default.
  'same-install': {
    description: 'the window is on an SSH connection that loops back to this machine: the remote gateway is the local install',
    machines: ['here'],
    connections: [['local', 'here', 'local'], ['self-ssh', 'here', 'ssh']],
    backends: [['here', 'default'], ['here', 'other'], ['here', 'alpha']],
    window: { connection: 'self-ssh', profile: 'default' },
    away: { connection: 'self-ssh', profile: 'other' },
    fresh: { connection: 'self-ssh', profile: 'alpha' },
    bots: ['alpha'], botsOn: true, hosted: true, remote: 'here',
  },
}
