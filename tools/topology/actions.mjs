// Matrix axis 3: what the user does in that state. Each action returns an outcome:
//   effect  - the command reached the owner or the helper, or the intended state was reached
//   reason  - a visible reason: a notice, a panel error, the pop-out's bubble, or a button that is
//             shown disabled / not offered
//   none    - nothing happened that the user can see (invariant 1 fails)
//   window  - there is no pop-out window to click in this state and the in-app pet is visible.
//             Acceptable only in a cell declared in NO_WINDOW (verified, then reported as N/A
//             with its reason); in any other cell it fails.
// Pop-out buttons are clicked in the real view.js inside the fake helper, so every click goes
// view -> helper -> broker /command -> owner pulse -> controller.action -> ack, as on screen.
//
// A `reason` must be attributable to the action (review of t_4a7104a7): an arbitrary toast that
// happens to be on screen ('Settings saved', the profile-switch announcement, a pulse failure) never
// explains a click. Accepted reasons:
//   - pop-out buttons and the X: the view's own reply to the click, written to the bubble after the
//     click ('Action timed out' / 'Action unavailable', view.js), or a visible unavailability state
//     of the window when it was clicked (the bubble shows the owner-offline text, so the view ignores
//     clicks); a button shown disabled or not offered.
//   - renderer actions (pop-out, Restore pets, bot toggle): notices and panel errors raised by that
//     action itself (world.as / world.reasonsFor: tagged through the action's promise chain).
const FEEDBACK = /^Action (timed out|unavailable)$/

function clickable(w) {
  const h = w.helper()
  return h && h.ready ? h : null
}
function noWindow(w) {
  return w.companion().open === true ? { outcome: 'none', detail: 'no pop-out window, yet the in-app pet is hidden' } : { outcome: 'window', detail: 'no pop-out window in this state; the in-app pet is visible' }
}
// Events after which the pop-out's own buttons cannot be clicked: there is no pop-out window at
// click time. The cells for the window's buttons are N/A there, with this reason. They still run:
// the harness checks the window really is absent (outcome `window`) before it reports the N/A, so
// a cell whose window comes back fails until it is removed from this table. An outcome `window`
// in any other cell is a failure, never a pass. What the user loses (the pop-out) is checked by
// the popout / restore / bot-toggle cells of the same event and by the finding cases.
export const NO_WINDOW = {
  'lease-expiry': 'no pop-out window to click: the suspend outlived the lease and the broker reaped the helper on resume',
  'runtime-503': 'no pop-out window to click: the helper crashed and the native runtime is gone',
}
const WINDOW_BUTTON = { noWindow: NO_WINDOW }
// A pop-out button: find it in the view, click it, then classify after the button timeout.
function button(id, command, extra = {}) {
  return {
    id, description: `pop-out ${id} button (${command})`, ...extra,
    run(w) {
      const h = clickable(w)
      if (!h) return { done: () => noWindow(w) }
      const before = snapshot(w, h)
      const el = h.button(command)
      if (!el || el.hidden || el.disabled) {
        // A button the user cannot press is a visible state, not a dropped click. A button that is
        // not rendered at all is explained only by the window's offline state.
        if (el) return { done: () => ({ outcome: 'reason', detail: 'button ' + (el.hidden ? 'not offered' : 'shown disabled: ' + (el.title || el.getAttribute?.('aria-label') || '')) }) }
        return { done: () => before.offline ? { outcome: 'reason', detail: `button not rendered; the pop-out shows "${before.offline}"` } : { outcome: 'none', detail: 'button not rendered and the pop-out shows no unavailability' } }
      }
      el.click()
      return { done: () => classify(w, h, before, a => a.action === command) }
    },
  }
}
// The pop-out shows its owner-offline text (view.js: bubble.dataset.offline painted while state is
// null): a visible unavailability state, and the view ignores clicks in it.
export function offlineShown(h) {
  const text = h?.bubble?.dataset?.offline
  return h?.alive && text && h.bubble.textContent === text ? text : ''
}
function snapshot(w, h) {
  return { actions: w.actions.length, bubble: h.bubbleLog.length, t: w.clock.now(), offline: offlineShown(h) }
}
// The view's reply to this click: bubble feedback written after the click, or the offline state the
// window showed when it was clicked. Notices are not consulted: a window click reaches the renderer
// only as a broker command, which counts as `effect` once it reaches the owner.
function windowReasons(h, before) {
  const bubbles = h.bubbleLog.slice(before.bubble).map(b => b.text).filter(text => FEEDBACK.test(text)).map(b => 'bubble: ' + b)
  return before.offline ? [...bubbles, `the pop-out showed "${before.offline}" when clicked`] : bubbles
}
function classify(w, h, before, matches) {
  const reached = w.actions.slice(before.actions).filter(matches)
  if (reached.length) return { outcome: 'effect', detail: `${reached[0].action} reached the owner (${reached[0].ok ? 'ok' : 'failed: ' + reached[0].error})` }
  const reasons = windowReasons(h, before)
  if (reasons.length) return { outcome: 'reason', detail: reasons.join(' | ') }
  return { outcome: 'none', detail: 'no effect and no reason attributable to the click' }
}

export const ACTIONS = {
  close: {
    id: 'close', description: "the pop-out's X", ...WINDOW_BUTTON,
    run(w) {
      const h = clickable(w)
      if (!h) return { done: () => noWindow(w) }
      w.intent.pet = false; w.intent.userClosed = true
      w.monitors.watchClose()
      const before = snapshot(w, h)
      h.clickClose()
      return { done: () => {
        if (!w.petShown()) return { outcome: 'effect', detail: h.alive ? 'pet hidden, helper kept for bot windows' : 'helper stopped (exit ' + h.exitCode + ')' }
        const reasons = windowReasons(h, before)
        return reasons.length ? { outcome: 'reason', detail: reasons.join(' | ') } : { outcome: 'none', detail: 'the pop-out is still shown and nothing attributable to the X explains it' }
      } }
    },
  },
  call: button('call', 'start', WINDOW_BUTTON),
  mute: button('mute', 'setMuted', { ...WINDOW_BUTTON, setup: w => w.renderer.startCall() }),
  chat: button('chat', 'chat', WINDOW_BUTTON),
  bots: button('bots', 'bots', WINDOW_BUTTON),
  reply: {
    id: 'reply', description: "quick reply typed into the pop-out's bubble", ...WINDOW_BUTTON,
    run(w) {
      const h = clickable(w)
      if (!h) return { done: () => noWindow(w) }
      const before = snapshot(w, h)
      h.bubble.click()
      const input = h.created.find(el => el.tagName === 'INPUT' && el.attributes?.['data-pet-reply'] !== undefined && h.bubble.children.includes(el))
      if (!input) return { done: () => before.offline ? { outcome: 'reason', detail: `no reply field; the pop-out shows "${before.offline}"` } : { outcome: 'none', detail: 'the bubble did not open a reply field' } }
      input.value = 'hello from the harness'
      input.dispatch('keydown', { key: 'Enter', isComposing: false })
      return { done: () => classify(w, h, before, a => a.action === 'reply') }
    },
  },
  // Pop-out and Restore start from a state that needs them (the action's `boot` / `setup`), and an
  // effect must be attributable to the click: the pet was not shown before, a /companion/launch
  // was sent after the click, and the pet is shown now. A no-op action therefore reads `none`.
  popout: {
    id: 'popout', description: 'pop out the pet (palette / in-app pet button), from a window that never popped it out',
    boot: { popOut: false },
    run(w) { return attributedLaunch(w, 'popout', () => w.popOut(), 'pop-out') },
  },
  restore: {
    id: 'restore', description: 'Restore pets (feature-detected: petCompanion.restore), after the user closed the pop-out with the X',
    todo: w => typeof w.companion().restore === 'function' ? null : 'Restore pets not present (t_193de098)',
    // The user closed the pop-out before the event: that is the state Restore pets exists for.
    async setup(w) {
      const h = clickable(w)
      if (h) { w.intent.pet = false; w.intent.userClosed = true; h.clickClose() }
      await w.advance(GRACE_CLOSE)
    },
    run(w) {
      if (typeof w.companion().restore !== 'function') return { done: () => ({ outcome: 'none', detail: 'petCompanion.restore is missing' }) }
      // The decided design (t_193de098, point 4): Restore pets puts back what the teardown record says
      // was up (wantPopOut, bot switch), and without a record Pippa's pop-out with the bots as configured.
      // A record that kept Pippa closed (the user's X) but had bot windows up restores the bot windows.
      const want = restoreIntent(w)
      const act = () => {
        w.intent.pet = want.pet; w.intent.userClosed = false
        if (want.bots !== null) w.intent.bots = want.bots
        // Restore pets is the pop-out's own path (the palette's Pop out pet calls it when this machine
        // hosts windows): a restore while the window is on an away route opens a pop-out there too.
        if (want.pet) w.opened.push(w.clock.now())
        return w.companion().restore()
      }
      if (want.pet) return attributedLaunch(w, 'restore', act, 'Restore pets')
      return attributedBots(w, 'restore', act, 'Restore pets (record: bot windows, Pippa closed)')
    },
  },
  'bot-toggle': {
    id: 'bot-toggle', description: "bot pets on/off from the in-app pet (controller 'bots' action)",
    run(w) {
      const before = { t: w.clock.now(), actions: w.actions.length }
      const tracker = w.renderer.botTracker
      const was = tracker.enabled(), on = !was
      void w.as('bot-toggle', () => Promise.resolve().then(() => w.renderer.controller.action({ action: 'bots' }))).catch(() => {})
      return { done: () => {
        const reasons = w.reasonsFor('bot-toggle', before.t)
        const now = w.renderer.botTracker.enabled()
        // The click must have changed the setting: matching windows to an unchanged tracker is no effect.
        if (now === was) return reasons.length ? { outcome: 'reason', detail: reasons.join(' | ') } : { outcome: 'none', detail: `bot pets toggle did nothing: still ${was ? 'on' : 'off'}, no reason` }
        const want = w.wantBots()
        if (w.botWindows() === want) return { outcome: 'effect', detail: `bot pets ${on ? 'on' : 'off'}: desktop bot windows ${want ? 'shown' : 'not shown'}` }
        return reasons.length ? { outcome: 'reason', detail: reasons.join(' | ') } : { outcome: 'none', detail: `bot pets ${on ? 'on' : 'off'} but desktop bot windows ${want ? 'missing' : 'still shown'}` }
      } }
    },
  },
}
const GRACE_CLOSE = 2000  // the X: the helper exits at once; the transport hears of it within a pulse
// What Restore pets is asked to put back, read from the teardown record (teardown.v1) at click time:
// { pet, bots } (bots null: unchanged). Mirrors only the design's rule, not the plugin's code.
function restoreIntent(w) {
  let record = null
  try { record = JSON.parse(w.storage.get('teardown.v1') || 'null') } catch {}
  if (!record || typeof record !== 'object' || !['route', 'lease-expired', 'helper-exited'].includes(record.reason)) return { pet: true, bots: null }
  const bots = record.botsEnabled === true
  // Nothing but Pippa could come back (no bot windows in this topology): the restore brings Pippa.
  return { pet: record.wantPopOut === true || !(bots && w.topo.bots.length > 0), bots }
}
// An action whose effect is "the desktop bot windows appear" (Pippa stays closed). Attributable as
// for a launch: bot windows shown by a helper that started after the click. (Bot windows of a helper
// that was already up, e.g. one still being reaped, explain nothing.)
function attributedBots(w, cause, act, label) {
  const t = w.clock.now(), shownBefore = w.petShown(), existing = new Set(w.helpers)
  void w.as(cause, () => Promise.resolve().then(act)).catch(() => {})
  return { done: () => {
    const reasons = w.reasonsFor(cause, t)
    if (w.petShown() && !shownBefore) return { outcome: 'none', detail: `${label}: the pop-out pet came back although the record kept it closed` }
    if (w.aliveHelpers().some(h => !existing.has(h) && (h.state?.bots || []).length > 0)) return { outcome: 'effect', detail: `${label}: the desktop bot windows are back` }
    if (reasons.length) return { outcome: 'reason', detail: reasons.join(' | ') }
    return { outcome: 'none', detail: `${label}: no bot windows and no reason` }
  } }
}
// An action whose effect is "the pop-out pet appears". Attributable because the setup leaves the
// pet off with nothing that would bring it back by itself (never popped out, or closed by the
// user): the pet was not shown before the click and is shown now. With bot windows already up the
// pet joins the running helper without a new launch, so a launch is reported, not required.
// A reason must come from the action itself (notices / panel errors raised in its promise chain).
function attributedLaunch(w, cause, act, label) {
  const t = w.clock.now(), shownBefore = w.petShown()
  const launchesBefore = w.gateway.calls.filter(c => /\/companion\/launch$/.test(c.path)).length
  void w.as(cause, () => Promise.resolve().then(act)).catch(() => {})
  return { done: () => {
    const launched = w.gateway.calls.filter(c => /\/companion\/launch$/.test(c.path)).length > launchesBefore
    const reasons = w.reasonsFor(cause, t)
    if (shownBefore) return { outcome: 'none', detail: `${label}: the pet was already shown before the click (the cell's setup is wrong)` }
    if (w.petShown()) return { outcome: 'effect', detail: `${label}: the pop-out shows the pet (${launched ? 'launch sent' : 'joined the running helper'})` }
    if (reasons.length) return { outcome: 'reason', detail: reasons.join(' | ') }
    return { outcome: 'none', detail: `${label}: ${launched ? 'launch sent but no pet shown' : 'no launch sent'} and no reason` }
  } }
}
