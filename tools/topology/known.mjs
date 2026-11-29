// Known-open bugs the matrix exposes, as strict todos. A cell listed here must FAIL: when a fix
// makes it pass, tools/topology-harness.sh fails until the cell is removed from this table
// (promoted to a plain, gating test). Each finding also has a focused todo case: cases/finding-<id>.mjs,
// cases/<seed>.mjs, or for x-while-route-away-relaunches the last test of cases/t_1843ef7c-x-dead-owner.mjs.
// cells: 'topology/event' -> the actions (space separated) that fail because of this finding.
// The popout cells start from a window that never popped the pet out (actions.mjs), so a lost
// pre-existing pop-out shows in the other actions' cells, not in popout.
export const KNOWN = [
  {
    id: 'hosted-bots-toggle-drops-pet',
    todo: 'finding hosted-bots-toggle-drops-pet: in a hosted chat the bot pets toggle runs the local transport\'s syncBots -> launch(false)/close(), which set wantPopOut=false: the pop-out pet vanishes while petCompanion.open stays true (in-app pet hidden too)',
    cells: Object.fromEntries(['hosted-here', 'remote-viewer'].flatMap(t => ['steady', 'profile-switch-return', 'fresh-chat', 'existing-chat', 'gateway-drop-reconnect', 'machine-reboot']
      .map(e => [t + '/' + e, 'bots bot-toggle']))),
  },
  {
    id: 'x-while-route-away-relaunches',
    todo: 'finding x-while-route-away-relaunches (t_1843ef7c follow-up): an X pressed while the owner route is away waits for hidePet; the lease expires (8 s) before the 16 s close timeout, the helper is reaped as a normal exit and the pop-out relaunches on return',
    cells: { 'local/profile-switch-return': 'close', 'multi-profile/profile-switch-return': 'close' },
  },
  {
    id: 'local-lease-lost-silently',
    todo: 'finding local-lease-lost-silently: the local transport abandons a lease the broker no longer honours (suspend past the lease, backend restart, 409 stale generation, persistent 404/413, helper crash) with no notice and no re-claim; clicks in the window meanwhile are dropped when the lease expires',
    cells: {
      'local/backend-restart': 'call mute chat bots reply bot-toggle',
      'local/lease-expiry': 'close call mute chat bots reply bot-toggle',
      'local/stale-generation': 'call mute chat bots reply bot-toggle',
      'local/route-404': 'call mute chat bots reply',
      'local/oversize-413': 'call mute chat bots reply',
      'local/runtime-503': 'close call mute chat bots reply',
      'multi-profile/backend-restart': 'close call mute chat bots reply bot-toggle',
      'multi-profile/lease-expiry': 'close call mute chat bots reply bot-toggle',
      'multi-profile/stale-generation': 'close call mute chat bots reply bot-toggle',
      'multi-profile/route-404': 'call mute chat bots reply bot-toggle',
      'multi-profile/oversize-413': 'call mute chat bots reply bot-toggle',
      'multi-profile/runtime-503': 'close call mute chat bots reply bot-toggle',
    },
  },
  {
    id: 'hosted-lease-lost-silently',
    todo: 'finding hosted-lease-lost-silently: the hosted pump releases after >3 failed pulses and stands down (wantPopOut=false) with no reason and no re-claim (suspend past the lease, backend restart, stale generation, 404/413, helper crash); a pop-out pressed meanwhile is dropped',
    cells: Object.fromEntries(['hosted-here', 'remote-viewer'].flatMap(t => [
      [t + '/backend-restart', 'call mute chat bots reply bot-toggle' + (t === 'remote-viewer' ? ' popout' : '')],
      [t + '/lease-expiry', 'close call mute chat bots reply bot-toggle' + (t === 'remote-viewer' ? ' popout' : '')],
      [t + '/stale-generation', 'call mute chat bots reply bot-toggle' + (t === 'remote-viewer' ? ' popout' : '')],
      [t + '/route-404', t === 'hosted-here' ? 'call mute chat bots reply' : 'call mute chat bots reply bot-toggle'],
      [t + '/oversize-413', 'call mute chat bots reply popout bot-toggle'],
      // remote-viewer/runtime-503/popout is not listed: the click gets its own (misleading) panel
      // reason 'The pop-out needs the updated backend', so it is a `reason`, not a silent drop.
      [t + '/runtime-503', 'close call mute chat bots reply bot-toggle' + (t === 'hosted-here' ? ' popout' : '')],
    ])),
  },
  {
    id: 'hosted-pump-serialized-pulse',
    todo: 'follow-up from t_1843ef7c: pulse the local lease independently of remote fetches. A pop-out pressed while the tunnel is down waits 8 s on the pet-sheet fetch, the bot windows\' lease expires meanwhile (401), the pump stands down and drops the pop-out; it does not come back after reconnect',
    cells: { 'remote-viewer/gateway-drop-reconnect': 'popout', 'remote-viewer/machine-reboot': 'popout' },
  },
  {
    id: 'reload-orphans-popout',
    todo: 'finding reload-orphans-popout: after a renderer reload the old lease blocks a new claim (409 Companion already has an owner) until it expires, clicks in the old window are dropped, and the pop-out never comes back',
    cells: {
      'local/renderer-reload': 'call mute chat bots reply bot-toggle',
      'multi-profile/renderer-reload': 'close call mute chat bots reply bot-toggle',
      'hosted-here/renderer-reload': 'call mute chat bots reply bot-toggle',
      'remote-viewer/renderer-reload': 'call mute chat bots reply popout bot-toggle',
    },
  },
  {
    id: 'action-while-away-cancels-recovery',
    todo: 'finding action-while-away-cancels-recovery: a pop-out or bot toggle while the owner route is away claims the away profile\'s broker and cancels the pending return recovery, so the pets that were up before the switch (pop-out, desktop bot pets) do not come back on return',
    cells: { 'local/profile-switch-return': 'bot-toggle', 'multi-profile/profile-switch-return': 'popout bot-toggle' },
  },
  {
    id: 'switch-window-lingers',
    todo: 'finding switch-window-lingers: after a profile switch the local transport announces \'Pets closed\' but the pop-out stays on screen, live-looking and clickable, until the broker reaps it at lease expiry (~8 s); a click meanwhile is posted, never reaches the owner, and the window vanishes before the view\'s 16 s \'Action timed out\', so the click is dropped silently',
    cells: Object.fromEntries(['local', 'multi-profile'].flatMap(t => ['profile-switch-return', 'fresh-chat']
      .map(e => [t + '/' + e, 'call mute chat bots reply']))),
  },
  {
    id: 'restore-after-lost-lease',
    todo: 'finding restore-after-lost-lease (t_ab8ab88a): Restore pets after a lost lease, profile switch, reload or remote/hosted error does not bring the pop-out back (inv4) or shows no reason (inv1)',
    cells: {
      'local/profile-switch-return': 'restore',
      'hosted-here/oversize-413': 'restore',
      'hosted-here/runtime-503': 'restore',
      'remote-viewer/backend-restart': 'restore',
      'remote-viewer/renderer-reload': 'restore',
      'remote-viewer/lease-expiry': 'restore',
      'remote-viewer/stale-generation': 'restore',
      'remote-viewer/route-404': 'restore',
      'remote-viewer/oversize-413': 'restore',
      'remote-viewer/runtime-503': 'restore',
      'multi-profile/profile-switch-return': 'restore',
      'multi-profile/backend-restart': 'restore',
      'multi-profile/renderer-reload': 'restore',
      'multi-profile/lease-expiry': 'restore',
      'multi-profile/stale-generation': 'restore',
    },
  },
]

// cell name -> combined todo text (a cell can fail for more than one finding).
export function knownTodo(name) {
  const [topology, event, action] = name.split('/')
  const hits = KNOWN.filter(k => (k.cells[topology + '/' + event] || '').split(/\s+/).includes(action))
  return hits.length ? hits.map(k => k.todo).join(' | ') : null
}
