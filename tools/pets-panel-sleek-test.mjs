// Pets & voice panel redesign (t_475409de): sections, call pill, Show in segment, quiet notes, neutral
// colours. Renders the real plugin's status-bar panel in jsdom against a fake SDK, in the states the card
// names. No GTK, network, microphone or voice session.
// The Account section (ChatGPT · Codex state, usage bars, sign-in/out) was removed by the user's revised
// spec; the only account UI left is the Codex Live "Sign in" line in Voice when there is no session.
// Run with: TALK_TEST_DEPS=/path/to/isolated/node_modules node --test tools/pets-panel-sleek-test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import { test } from 'node:test'
const require = createRequire(`${process.env.TALK_TEST_DEPS}/../package.json`)
const { JSDOM } = require('jsdom')
const boot = new JSDOM('')
Object.assign(globalThis, { window: boot.window, document: boot.window.document })
const React = require('react')
const { jsx } = require('react/jsx-runtime')
const { createRoot } = require('react-dom/client')
const source = readFileSync(process.env.TALK_TEST_PLUGIN || new URL('../desktop/plugin.js', import.meta.url), 'utf8')
const wait = ms => new Promise(r => setTimeout(r, ms))

const WAYLAND = 'Desktop pet windows need a Wayland layer-shell compositor'
const TEARDOWN = JSON.stringify({ at: 1795935660, reason: 'route', detail: 'remote-screen', wantPopOut: true, botsEnabled: true, placement: 'auto', bots: ['alpha'] })
const NEAR_LIMIT = { ok: true, plan: 'pro', windows: { '5h': { usedPercent: 22 }, weekly: { usedPercent: 92, resetsAt: 1796000000 } } }

// rest: path -> reply (object) or function(options) -> reply; a thrown Error rejects.
async function setup({ store = {}, connection = 'local', hostCapabilities = null, desktopWindows = true, rest: replies = {} } = {}) {
  const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'https://hermes.test', pretendToBeVisual: true })
  const w = dom.window
  Object.assign(globalThis, { window: w, document: w.document, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(w.navigator, 'mediaDevices', { value: { enumerateDevices: async () => [], getUserMedia: async () => { throw Error('No capture allowed') } } })
  w.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, drawImage() {} })
  const atom = initial => { let value = initial; const listeners = new Set(); return { get: () => value, set: next => { value = next; for (const fn of listeners) fn(next) }, listen: fn => { listeners.add(fn); return () => listeners.delete(fn) } } }
  const state = { focusedSessionId: atom(''), focusedStoredSessionId: atom(''), focusedSessionProfile: atom(''), focusedSessionOwner: atom(null), busyBySession: atom({}), connectionId: atom(connection), profile: atom('default') }
  const bridgeCaps = hostCapabilities || (connection === 'local' ? { desktopWindows, rendererHost: true, platform: 'linux', reason: '' } : null)
  if (bridgeCaps) w.hermesDesktop = { api: async request => request.path.endsWith('/companion/capabilities') ? bridgeCaps : {} }
  const info = { scale: 0.33, enabled: true, slug: 'custom-pippa', pets: [{ slug: 'custom-pippa', installed: true }] }
  const host = { state, openSession: async () => {}, onEvent: () => () => {}, notify: () => {},
    request: async method => {
      if (method === 'pet.info.meta') return { enabled: info.enabled, scale: info.scale }
      if (method === 'pet.gallery') return { enabled: info.enabled, active: info.slug, pets: info.pets }
      if (method === 'profiles.list') return { profiles: [{ name: 'alpha', display_name: 'Alpha', canonical_session: { id: 'chat-a' } }] }
      return {}
    } }
  const calls = []
  const rest = async (path, options = {}) => {
    calls.push({ path, method: options.method || 'GET' })
    if (path in replies) { const r = replies[path]; const v = typeof r === 'function' ? r(options) : r; if (v instanceof Error) throw v; return v }
    if (path === '/companion/capabilities') return { desktopWindows, platform: 'linux', reason: '' }
    if (path === '/companion/claim') return { token: 't', generation: 'g' }
    if (path === '/companion/launch') return { running: true }
    if (path === '/companion/pulse') return { generation: 'g', commands: [], helper: true }
    if (path === '/companion/bots') return { bots: Object.fromEntries(options.body.bots.map(name => [name, {}])) }
    if (path === '/codex/status') return { lane: 'codex-oauth', codexOauth: 'valid' }
    if (path === '/codex/usage') return NEAR_LIMIT
    if (path === '/voice/usage') return { ok: true, rolling5h: { minutes: 50 } }
    if (/session/.test(path)) throw Error('settings must never start a voice session')
    return {}
  }
  const PopoverContext = React.createContext(null), SelectContext = React.createContext(null)
  const passthrough = ({ children }) => jsx('div', { children })
  const sdk = { host, useValue: x => x?.get ? React.useSyncExternalStore(x.listen, x.get) : x,
    Dialog: ({ open, onOpenChange, children }) => jsx(PopoverContext.Provider, { value: { open, onOpenChange }, children }),
    DialogTitle: ({ children }) => jsx('h2', { children }),
    DialogContent: ({ children, ...props }) => React.useContext(PopoverContext).open ? require('react-dom').createPortal(jsx('section', { role: 'dialog', ...props, children }), w.document.body) : null,
    Popover: ({ open, onOpenChange, children }) => jsx(PopoverContext.Provider, { value: { open, onOpenChange }, children }),
    PopoverContent: ({ children, ...props }) => React.useContext(PopoverContext).open ? require('react-dom').createPortal(jsx('div', { 'data-test-popover': '', style: props.style, children }), w.document.body) : null,
    PopoverTrigger: ({ children }) => { const s = React.useContext(PopoverContext); return React.cloneElement(children, { 'aria-expanded': s.open, onClick: () => s.onOpenChange(!s.open) }) },
    Select: ({ value, onValueChange, children }) => jsx(SelectContext.Provider, { value: { value, onValueChange }, children: jsx('div', { 'data-select-value': value, children }) }),
    SelectItem: ({ value, disabled, children }) => { const s = React.useContext(SelectContext); return jsx('button', { 'data-select-item': value, disabled, onClick: () => s.onValueChange(value), children }) },
    SelectContent: passthrough, SelectTrigger: ({ children, ...props }) => jsx('div', { ...props, children }), SelectValue: () => null,
    Switch: ({ checked, onCheckedChange, disabled, ...props }) => jsx('button', { ...props, role: 'switch', disabled, 'aria-checked': checked, onClick: () => onCheckedChange(!checked) }),
    Button: ({ children, onClick, disabled }) => jsx('button', { onClick, disabled, children }) }
  const context = vm.createContext({ window: w, document: w.document, navigator: w.navigator, MutationObserver: w.MutationObserver, CustomEvent: w.CustomEvent, MouseEvent: w.MouseEvent, Image: w.Image, Event: w.Event, jsx, jsxs: jsx, sdk,
    useState: React.useState, useEffect: React.useEffect, useRef: React.useRef,
    requestAnimationFrame: w.requestAnimationFrame.bind(w), cancelAnimationFrame: w.cancelAnimationFrame.bind(w), performance: w.performance,
    setInterval, clearInterval, setTimeout, clearTimeout, console })
  vm.runInContext(source.replace(/^import .*\n/gm, '').replace('export default {', 'globalThis.plugin = {').replace(/^export (?=(?:async )?function |const |let |class )/gm, ''), context)
  const contributions = [], disposers = [], storage = new Map(Object.entries(store))
  const ctx = { onDispose: fn => disposers.push(fn), register: c => contributions.push(c), storage: { get: k => storage.get(k), set: (k, v) => storage.set(k, v) }, rest, pet: { say: () => () => {}, clear: () => {} } }
  context.plugin.register(ctx)
  const root = createRoot(w.document.getElementById('root'))
  const panel = contributions.find(c => c.id === 'pets-panel')
  await React.act(async () => root.render(panel.render()))
  const flush = async (fn, ms = 0) => React.act(async () => { await fn?.(); await wait(ms) })
  const run = code => vm.runInContext(code, context)
  const $ = selector => w.document.querySelector(selector)
  return { w, run, $, flush, storage, calls, info,
    pop: () => $('[data-test-popover]'),
    open: () => flush(() => $('[data-talk-pets]').click(), 40),
    live: (on, stage) => flush(() => run(`bus.set({ live: ${on}, stage: ${JSON.stringify(stage)} })`), 10),
    companion: patch => flush(() => { run(`Object.assign(petCompanion, ${JSON.stringify(patch)}); window.dispatchEvent(new CustomEvent('talk-desktop:companion'))`) }, 10),
    cleanup: async () => { await React.act(async () => { root.unmount(); disposers.splice(0).forEach(fn => fn()) }); w.close() } }
}

const pill = h => h.pop().querySelector('[data-talk-voice-call] button')
const headings = h => [...h.pop().querySelectorAll('[data-talk-section] > h3')].map(el => el.firstChild.textContent)
const noteText = h => h.pop().textContent

// ── Colour guard (e) ──────────────────────────────────────────────────────
// Allow-list: inside the panel a colour may only come from a theme var: var(--…) with var / transparent /
// currentColor fallbacks. No hex, rgb(a), hsl(a), hwb, lab, lch, oklab/oklch literal and no CSS named
// colour anywhere. The live accent (--ui-green, TP_LIVE) is allowed in exactly these declarations, and
// only while the call is live:
//   [data-talk-voice-call] > button.tp-pill   color, border(-*)-color / border shorthand
//   [data-talk-call-dot]                      background / background-color
// --destructive is allowed anywhere (the error lines).
const NAMED = new Set(('aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue ' +
  'chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki ' +
  'darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise ' +
  'darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod ' +
  'gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral ' +
  'lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey ' +
  'lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen ' +
  'mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive ' +
  'olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple ' +
  'rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow ' +
  'springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen').split(' '))
const LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/i
// What a value holds once the var() names are taken out: the words left must not be colour names.
function colourProblem(value) {
  const v = String(value)
  if (LITERAL.test(v)) return 'colour literal'
  // Hyphenated words stay whole, so a property such as white-space is not the colour white.
  const words = v.replace(/--[\w-]+/g, ' ').split(/[^a-zA-Z-]+/).filter(Boolean).map(s => s.toLowerCase())
  const named = words.find(word => NAMED.has(word))
  return named ? 'named colour ' + named : ''
}
// Declarations of an inline style attribute or a CSS rule body: [property, value].
const declarations = text => String(text || '').split(';').map(d => d.trim()).filter(Boolean).map(d => { const i = d.indexOf(':'); return [d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim()] })
const ACCENT = /--ui-green\b/
function accentAllowed(el, prop, live) {
  if (!live) return false
  if (el.matches('[data-talk-voice-call] > button.tp-pill')) return prop === 'color' || /^border(-(top|right|bottom|left))?(-color)?$/.test(prop)
  if (el.matches('[data-talk-call-dot]')) return prop === 'background' || prop === 'background-color'
  return false
}
function colourGuard(h, { live }) {
  const problems = [], accents = []
  const els = [h.pop(), ...h.pop().querySelectorAll('*')]
  for (const el of els) {
    for (const [prop, value] of declarations(el.getAttribute('style'))) {
      if (ACCENT.test(value)) { accents.push(`${el.tagName.toLowerCase()}${el.className ? '.' + el.className : ''} ${prop}`); if (!accentAllowed(el, prop, live)) problems.push(`accent outside the allow-list: <${el.tagName.toLowerCase()}> ${prop}: ${value}`); continue }
      const bad = colourProblem(value)
      if (bad) problems.push(`${bad}: <${el.tagName.toLowerCase()}> ${prop}: ${value}`)
    }
    for (const attr of ['fill', 'stroke', 'color', 'bgcolor']) if (el.hasAttribute(attr) && colourProblem(el.getAttribute(attr))) problems.push(`colour attribute ${attr}=${el.getAttribute(attr)}`)
  }
  // The panel's own stylesheet.
  for (const style of h.pop().querySelectorAll('style')) {
    for (const rule of style.textContent.split('}')) {
      const body = rule.slice(rule.indexOf('{') + 1)
      for (const [prop, value] of declarations(body)) {
        if (ACCENT.test(value)) problems.push(`accent in the panel stylesheet: ${prop}: ${value}`)
        const bad = colourProblem(value)
        if (bad) problems.push(`${bad} in the panel stylesheet: ${prop}: ${value}`)
      }
    }
  }
  return { problems, accents }
}

// Source half of the guard: React drops a style value jsdom cannot parse, so the rendered check alone could
// miss a literal. Every string literal in the panel's code (the theme block and the four components plus
// LinkedChatRow) is held to the same allow-list; --ui-green appears in exactly one literal (TP_LIVE), and
// TP_LIVE is used only by VoiceCallControls.
const between = (from, to) => { const a = source.indexOf(from); const b = source.indexOf(to, a + from.length); assert.ok(a >= 0 && b > a, 'slice ' + from); return source.slice(a, b) }
const PANEL_CODE = {
  theme: between('// ── Pets & voice panel look ──', '\nconst SENTINEL_DEFAULT'),
  configAndCodex: between('function ConfigForm(', '\n// ── Icons'),
  voiceAndLink: between('function VoiceCallControls(', '\nfunction ComposerLiveButton('),
  petsPanel: between('function PetsPanel(', '\nfunction CompanionTranscript(')
}
const stringLiterals = code => [...code.replace(/^\s*\/\/.*$/gm, '').matchAll(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g)].map(m => m[0].slice(1, -1))

test('(e) source guard: no colour literal or named colour in the panel code; the accent lives only in TP_LIVE, used only by the call pill', () => {
  const problems = []
  for (const [name, code] of Object.entries(PANEL_CODE)) {
    for (const lit of stringLiterals(code)) {
      const bad = colourProblem(lit)
      if (bad) problems.push(`${name}: ${bad} in ${JSON.stringify(lit.slice(0, 80))}`)
    }
  }
  assert.deepEqual(problems, [])
  const accentLiterals = Object.values(PANEL_CODE).flatMap(stringLiterals).filter(lit => ACCENT.test(lit))
  assert.deepEqual(accentLiterals, ['var(--ui-green, currentColor)'], 'one accent definition')
  assert.match(PANEL_CODE.theme, /const TP_LIVE = 'var\(--ui-green, currentColor\)'/)
  for (const [name, code] of Object.entries(PANEL_CODE)) {
    const uses = (code.replace(/\/\/.*$/gm, '').match(/\bTP_LIVE\b/g) || []).length
    if (name === 'voiceAndLink') assert.equal(uses, 3, 'pill border, pill text, dot')
    else if (name === 'theme') assert.equal(uses, 1, 'the definition only')
    else assert.equal(uses, 0, name + ' never uses the accent')
  }
})

test('(a)(b)(e)(f) idle: header and four sections in order, Start call pill, neutral colours, the must-stay attributes', async () => {
  const h = await setup({ store: { 'teardown.v1': TEARDOWN } })
  try {
    await h.open()
    assert.match(h.pop().textContent, /^Pets & voice/, 'the title leads the panel')
    assert.deepEqual(headings(h), ['Pet', 'Bot pets', 'Voice', 'Audio'], 'Pet · Bot pets · Voice · Audio (Account removed by the user)')
    for (const section of h.pop().querySelectorAll('[data-talk-section]')) assert.match(section.getAttribute('style'), /border-top: 1px solid var\(--border/, 'thin --border divider above each section')
    assert.equal(pill(h).textContent, 'Start call')
    assert.equal(pill(h).disabled, false)
    assert.equal(h.pop().querySelector('[data-talk-voice-call]').getAttribute('data-talk-voice-call'), 'idle')
    const { problems, accents } = colourGuard(h, { live: false })
    assert.deepEqual(problems, [])
    assert.deepEqual(accents, [], 'no accent while idle')
    // (f) every attribute other code and tests use is still rendered.
    for (const attr of ['data-talk-restore', 'data-talk-teardown', 'data-talk-voice-call', 'data-talk-voice-host', 'data-talk-config'])
      assert.ok(h.pop().querySelector(`[${attr}]`), attr + ' present')
    assert.equal(h.pop().querySelector('[data-talk-voice-host]').getAttribute('data-talk-voice-host'), 'connected')
    // The rest of (f) (restore reason and error) is covered in their own states below.
    for (const label of ['Show Hermes pet', 'Where bot pets appear', 'Bot status in the pet bubble', 'Show sub-agent progress in the pet bubble', 'Voice engine', 'Voice', 'Ask before sending to chat', 'Pet size'])
      assert.ok(h.pop().querySelector(`[aria-label="${label}"]`), 'aria-label kept: ' + label)
    // No ⓘ icons (revised spec): the hints are plain title tooltips on the row labels.
    assert.ok(!/\bi\b/.test([...h.pop().querySelectorAll('button, span')].filter(el => el.textContent.trim() === 'i').map(() => 'i').join(' ')), 'no info icons')
    const hint = [...h.pop().querySelectorAll('span[title]')].find(el => el.textContent === 'Show Hermes pet')
    assert.equal(hint?.getAttribute('title'), 'Same as Hermes Settings. Bot pets, pop-out and voice are separate.')
    assert.ok(!h.pop().textContent.includes("Talks to the pet\u2019s linked chat") && !h.pop().textContent.includes("Talks to the pet's linked chat"), 'no header subtitle')
  } finally { await h.cleanup() }
})

test('(b)(e) connecting and live: Connecting… without accent, then ● Live · Hang up with the accent on the pill only', async () => {
  const h = await setup()
  try {
    await h.open()
    await h.live(true, 'offering')
    assert.equal(pill(h).textContent, 'Connecting…')
    assert.equal(pill(h).disabled, true)
    let guard = colourGuard(h, { live: false })
    assert.deepEqual(guard.problems, []); assert.deepEqual(guard.accents, [], 'no accent while connecting')
    await h.live(true, 'connected')
    assert.equal(pill(h).textContent, 'Live · Hang up')
    assert.equal(pill(h).disabled, false)
    assert.ok(pill(h).querySelector('[data-talk-call-dot]'), 'the ● dot')
    guard = colourGuard(h, { live: true })
    assert.deepEqual(guard.problems, [])
    assert.ok(guard.accents.length >= 2, 'the accent is on: ' + guard.accents.join(', '))
    assert.ok(guard.accents.some(a => a.startsWith('button.tp-pill color')), 'pill text')
    assert.ok(guard.accents.some(a => a.startsWith('span background')), 'dot')
    await h.live(false, 'idle')
    assert.equal(pill(h).textContent, 'Start call')
    assert.deepEqual(colourGuard(h, { live: false }).accents, [], 'accent gone after hang-up')
  } finally { await h.cleanup() }
})

test('(c) the Show in segment writes the same values the dropdown wrote (auto, desktop, inapp)', async () => {
  const h = await setup()
  try {
    await h.open()
    const group = h.pop().querySelector('[role="radiogroup"][aria-label="Where bot pets appear"]')
    assert.deepEqual([...group.querySelectorAll('[role="radio"]')].map(b => [b.dataset.place, b.textContent]), [['auto', 'Auto'], ['desktop', 'Window'], ['inapp', 'Hermes']])
    assert.equal(group.querySelector('[aria-checked="true"]').dataset.place, 'auto', 'default as before')
    for (const value of ['inapp', 'desktop', 'auto']) {
      await h.flush(() => group.querySelector(`[data-place="${value}"]`).click(), 20)
      assert.equal(h.storage.get('botPlacement.v1'), value, 'stored as the dropdown stored it')
      assert.equal(group.querySelector('[aria-checked="true"]').dataset.place, value)
    }
    // The old dropdown's own guard is kept: anything else is refused.
    const before = h.storage.get('botPlacement.v1')
    assert.match(source, /if \(!\['auto', 'desktop', 'inapp'\]\.includes\(value\)\) return/)
    assert.equal(h.storage.get('botPlacement.v1'), before)
  } finally { await h.cleanup() }
})

// Keyboard: a radio group with one tab stop; the arrow keys plus Home and End move focus and select
// (stored as clicks are).
const radios = group => [...group.querySelectorAll('[role="radio"]')]
const key = (h, el, k) => h.flush(() => el.dispatchEvent(new h.w.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })), 20)
const stops = group => radios(group).filter(b => b.tabIndex === 0).map(b => b.dataset.place)

test('(c) Show in keyboard: one tab stop, arrows and Home/End select and store, focus follows', async () => {
  const h = await setup()
  try {
    await h.open()
    const group = h.pop().querySelector('[role="radiogroup"][aria-label="Where bot pets appear"]')
    assert.deepEqual(stops(group), ['auto'], 'single tab stop on the checked option')
    group.querySelector('[data-place="auto"]').focus()
    for (const [k, want] of [['ArrowRight', 'desktop'], ['ArrowDown', 'inapp'], ['ArrowRight', 'auto'], ['ArrowLeft', 'inapp'], ['ArrowUp', 'desktop'], ['Home', 'auto'], ['End', 'inapp']]) {
      await key(h, h.w.document.activeElement, k)
      assert.equal(h.w.document.activeElement.dataset.place, want, k + ' moves focus')
      assert.equal(group.querySelector('[aria-checked="true"]').dataset.place, want, k + ' selects')
      assert.equal(h.storage.get('botPlacement.v1'), want, k + ' stores the same value a click stores')
      assert.deepEqual(stops(group), [want], 'the tab stop follows the selection')
    }
    // Other keys are left alone.
    const ev = new h.w.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true })
    await h.flush(() => h.w.document.activeElement.dispatchEvent(ev), 10)
    assert.equal(ev.defaultPrevented, false)
    assert.equal(h.storage.get('botPlacement.v1'), 'inapp')
  } finally { await h.cleanup() }
})

test('(c) Show in keyboard skips a disabled Window', async () => {
  const caps = { desktopWindows: false, rendererHost: true, platform: 'linux', reason: WAYLAND }
  const h = await setup({ connection: 'remote-host', hostCapabilities: caps, store: { 'botPlacement.v1': 'auto' } })
  try {
    await h.open()
    const group = h.pop().querySelector('[role="radiogroup"]')
    assert.equal(group.querySelector('[data-place="desktop"]').disabled, true)
    assert.equal(group.querySelector('[data-place="desktop"]').tabIndex, -1, 'disabled Window is never a tab stop')
    group.querySelector('[data-place="auto"]').focus()
    for (const [k, want] of [['ArrowRight', 'inapp'], ['ArrowRight', 'auto'], ['ArrowLeft', 'inapp'], ['Home', 'auto'], ['End', 'inapp']]) {
      await key(h, h.w.document.activeElement, k)
      assert.equal(h.w.document.activeElement.dataset.place, want, k + ' skips Window')
      assert.equal(h.storage.get('botPlacement.v1'), want)
    }
    assert.ok(!radios(group).some(b => b.dataset.place === 'desktop' && b.getAttribute('aria-checked') === 'true'))
  } finally { await h.cleanup() }
  // A stored desktop choice shown as Hermes: the tab stop is Hermes, and storage is not rewritten by focus.
  const h2 = await setup({ connection: 'remote-host', hostCapabilities: caps, store: { 'botPlacement.v1': 'desktop' } })
  try {
    await h2.open()
    assert.deepEqual(stops(h2.pop().querySelector('[role="radiogroup"]')), ['inapp'])
    assert.equal(h2.storage.get('botPlacement.v1'), 'desktop')
  } finally { await h2.cleanup() }
})

test('(c)(d)(f) restore unavailable with a reason: Window disabled with the reason as tooltip, both reasons shown quietly', async () => {
  const caps = { desktopWindows: false, rendererHost: true, platform: 'linux', reason: WAYLAND }
  const h = await setup({ connection: 'remote-host', hostCapabilities: caps, store: { 'teardown.v1': TEARDOWN, 'botPlacement.v1': 'desktop' } })
  try {
    await h.open()
    const win = h.pop().querySelector('[data-place="desktop"]')
    assert.equal(win.disabled, true, 'Window is disabled when pop-out cannot run')
    assert.equal(win.getAttribute('title'), "Pop-out can't open here: " + WAYLAND, 'the existing reason is its tooltip')
    assert.equal(h.pop().querySelector('[role="radiogroup"] [aria-checked="true"]').dataset.place, 'inapp', 'a stored desktop choice shows as Hermes, as the dropdown did')
    assert.equal(h.storage.get('botPlacement.v1'), 'desktop', 'and is not rewritten')
    // T2 hostReason as the placement note; the Restore reason and the teardown line in Pet.
    assert.ok(noteText(h).includes("Pop-out can't open here: " + WAYLAND))
    assert.equal(h.pop().querySelector('[data-talk-restore-reason]').textContent, WAYLAND)
    assert.equal(h.pop().querySelector('[data-talk-teardown]').textContent, petTeardownLine(h))
    assert.equal(h.pop().querySelector('[data-talk-restore] button'), null, 'no Restore action when it cannot work')
    for (const el of [h.pop().querySelector('[data-talk-restore-reason]'), h.pop().querySelector('[data-talk-teardown]')])
      assert.match(el.getAttribute('style'), /color: var\(--muted-foreground/, 'shown as a quiet note')
    await h.companion({ restoreError: 'Owner unavailable (401)' })
    const alert = h.pop().querySelector('[data-talk-restore-error]')
    assert.equal(alert.getAttribute('role'), 'alert')
    assert.equal(alert.textContent, 'Owner unavailable (401)')
    assert.match(alert.getAttribute('style'), /color: var\(--destructive/, 'a real error keeps --destructive')
    assert.deepEqual(colourGuard(h, { live: false }).problems, [])
  } finally { await h.cleanup() }
})
const petTeardownLine = h => h.run(`petTeardownText(${TEARDOWN})`)

test('(d) pop-out unavailable without a local reason: "Pop-out needs the local backend" stays as a quiet note', async () => {
  const h = await setup({ connection: 'remote-host', hostCapabilities: { desktopWindows: true } })
  try {
    await h.open()
    assert.ok(noteText(h).includes('Pop-out needs the local backend'))
    const win = h.pop().querySelector('[data-place="desktop"]')
    assert.equal(win.disabled, true)
    assert.equal(win.getAttribute('title'), 'Pop-out needs the local backend')
    const note = [...h.pop().querySelectorAll('div[title]')].find(el => el.textContent === 'Pop-out needs the local backend')
    assert.match(note.getAttribute('title'), /spawned by the backend, so they need the local backend/, 'the long sentence is its tooltip')
  } finally { await h.cleanup() }
})

test('(d) missing engine key: one quiet note per engine, the raw reason as its tooltip', async () => {
  const socket = { grok: { available: false, reason: 'XAI_API_KEY not set' }, gemini: { available: false, reason: 'GEMINI_API_KEY not set' } }
  for (const [engine, text] of [['grok', 'Needs XAI_API_KEY in Hermes Settings \u2192 Keys'], ['gemini', 'Needs GEMINI_API_KEY in Hermes Settings \u2192 Keys']]) {
    const h = await setup({ store: { 'engine.v1': engine }, rest: { '/socket/status': socket } })
    try {
      await h.open()
      const note = [...h.pop().querySelectorAll('[data-talk-section="voice"] div')].find(el => el.textContent === text)
      assert.ok(note, engine + ' missing-key line')
      assert.match(note.getAttribute('title'), new RegExp(socket[engine].reason))
      assert.match(note.getAttribute('style'), /color: var\(--muted-foreground/, 'quiet, not amber')
      assert.deepEqual(colourGuard(h, { live: false }).problems, [])
    } finally { await h.cleanup() }
  }
  const NO_KEY = 'no OpenAI API key (set OPENAI_API_KEY or voice.gpt_live.api_key)'
  const h = await setup({ store: { 'engine.v1': 'hermes-live' }, rest: { '/hermeslive/status': { ok: true, available: false, reason: NO_KEY, voice: 'marin' } } })
  try {
    await h.open()
    assert.ok(noteText(h).includes('Needs an OpenAI API key in Hermes Settings \u2192 Keys \u2192 OpenAI API Key'))
    assert.ok([...h.pop().querySelectorAll('[title]')].some(el => el.getAttribute('title') === NO_KEY))
  } finally { await h.cleanup() }
})

test('(d) Codex Live signed out: one quiet Sign in line in Voice; the device-code steps while it waits; nothing else of the account', async () => {
  let status = { lane: 'none', codexOauth: 'missing' }
  const h = await setup({ rest: { '/codex/status': () => status, '/codex/login/start': () => { status = { lane: 'none', codexOauth: 'missing', login: { status: 'pending', code: 'ABCD-1234', url: 'https://auth.openai.com/codex/device' } }; return { ok: true } } } })
  try {
    await h.open()
    const line = h.pop().querySelector('[data-talk-section="voice"] [data-talk-codex-signin]')
    assert.ok(line, 'the line sits in the Voice section')
    assert.match(line.textContent, /^No ChatGPT session for Codex LiveSign in$/)
    for (const gone of ['Account', 'Session', 'Usage', 'Restart sign-in', 'Sign out', 'ChatGPT \u00b7 Codex', 'near limit'])
      assert.ok(!h.pop().textContent.includes(gone), gone + ' is gone')
    const signIn = [...line.querySelectorAll('button')].find(b => b.textContent === 'Sign in')
    await h.flush(() => signIn.click(), 800)
    assert.ok(h.calls.some(c => c.path === '/codex/login/start' && c.method === 'POST'), 'Sign in starts the same device-code login')
    const flow = h.pop().querySelector('[data-talk-codex-signin]').textContent
    for (const part of ['1. Open: ', 'auth.openai.com/codex/device', '2. Code: ', 'ABCD-1234', 'Waiting for approval\u2026 (expires in ~15 min)', 'Restart', 'Cancel'])
      assert.ok(flow.includes(part), 'device-code flow: ' + part)
    assert.deepEqual(colourGuard(h, { live: false }).problems, [])
  } finally { await h.cleanup() }
  // Another engine, or a ChatGPT session in place (with or without a key winning the lane): no line, and
  // no Codex status read for another engine.
  for (const [store, reply] of [[{ 'engine.v1': 'hermes' }, { lane: 'none', codexOauth: 'missing' }], [{}, { lane: 'codex-oauth', codexOauth: 'valid' }],
    [{}, { lane: 'codex-oauth', codexOauth: 'expired' }], [{}, { lane: 'env', codexOauth: 'valid' }], [{}, { lane: 'configured', codexOauth: 'valid' }]]) {
    const other = await setup({ store, rest: { '/codex/status': reply } })
    try {
      await other.open()
      assert.equal(other.pop().querySelector('[data-talk-codex-signin]'), null)
      if (store['engine.v1']) assert.ok(!other.calls.some(c => c.path === '/codex/status'), 'only read for Codex Live')
    } finally { await other.cleanup() }
  }
})

test('(d) Codex Live with an API key but no ChatGPT OAuth still offers Sign in (a key is not a session)', async () => {
  for (const lane of ['env', 'configured']) for (const codexOauth of ['missing', 'invalid', undefined]) {
    const h = await setup({ rest: { '/codex/status': { ok: true, configured: true, lane, codexOauth } } })
    try {
      await h.open()
      const line = h.pop().querySelector('[data-talk-section="voice"] [data-talk-codex-signin]')
      assert.ok(line, `Sign in line for lane ${lane}, codexOauth ${codexOauth}`)
      assert.match(line.textContent, /^No ChatGPT session for Codex LiveSign in$/)
      assert.ok([...line.querySelectorAll('button')].some(b => b.textContent === 'Sign in'))
    } finally { await h.cleanup() }
  }
})

test('(d) once sign-in succeeds the recovery UI goes away: no lingering "Signed in", no old error', async () => {
  let status = { lane: 'env', codexOauth: 'missing' }
  const h = await setup({ rest: { '/codex/status': () => status, '/codex/login/start': () => { status = { lane: 'env', codexOauth: 'missing', login: { status: 'pending', code: 'ABCD-1234', url: 'https://auth.openai.com/codex/device' } }; return { ok: true } } } })
  try {
    await h.open()
    const signIn = [...h.pop().querySelectorAll('[data-talk-codex-signin] button')].find(b => b.textContent === 'Sign in')
    await h.flush(() => signIn.click(), 800)
    assert.ok(h.pop().querySelector('[data-talk-codex-signin]').textContent.includes('ABCD-1234'), 'device-code steps while it waits')
    // The server finishes the login (picked up by the pending poll): a valid session plus a done message.
    status = { lane: 'env', codexOauth: 'valid', login: { status: 'done', message: 'Signed in as user' } }
    await h.flush(null, 2700)
    assert.equal(h.pop().querySelector('[data-talk-codex-signin]'), null, 'no recovery UI once signed in')
    assert.ok(!h.pop().textContent.includes('Signed in as user'), 'no lingering done message')
  } finally { await h.cleanup() }
  // Opened later with a session and a leftover login message from the server: nothing either.
  for (const login of [{ status: 'done', message: 'Signed in as user' }, { status: 'error', message: 'old failure' }]) {
    const later = await setup({ rest: { '/codex/status': { lane: 'configured', codexOauth: 'expired', login } } })
    try {
      await later.open()
      assert.equal(later.pop().querySelector('[data-talk-codex-signin]'), null, login.status)
      assert.ok(!later.pop().textContent.includes(login.message))
    } finally { await later.cleanup() }
  }
})

test('usage near limit: the usage UI is removed with the Account section and its endpoints are not read', async () => {
  const h = await setup({ rest: { '/codex/usage': NEAR_LIMIT } })
  try {
    await h.open()
    await h.flush(null, 50)
    assert.ok(!h.calls.some(c => c.path === '/codex/usage' || c.path === '/voice/usage'), 'no usage reads')
    for (const gone of ['near limit', 'used', 'weekly', 'Codex 5 h', 'Voice, 5 h', 'rolling 5 h'])
      assert.ok(!h.pop().textContent.includes(gone), gone + ' is not shown')
    assert.equal(h.pop().querySelector('[data-talk-section="account"]'), null)
  } finally { await h.cleanup() }
})

test('(d)(f) host error: one --destructive line under the header; Reset sizes stays reachable', async () => {
  const h = await setup({ rest: { '/status': new Error('connect ECONNREFUSED') }, store: { 'botSize.v1': '80' } })
  try {
    await h.open()
    const pillEl = pill(h)
    assert.equal(pillEl.getAttribute('data-talk-voice-host'), 'error')
    const alert = h.pop().querySelector('[data-talk-voice-host-error]')
    assert.equal(alert.getAttribute('role'), 'alert')
    assert.equal(alert.textContent, 'No voice host')
    assert.equal(alert.getAttribute('title'), 'connect ECONNREFUSED')
    assert.match(alert.getAttribute('style'), /color: var\(--destructive/)
    const reset = [...h.pop().querySelectorAll('button')].find(b => b.textContent === 'Reset sizes')
    assert.ok(reset, 'Reset sizes is a small text action')
    assert.deepEqual(colourGuard(h, { live: false }).problems, [])
  } finally { await h.cleanup() }
})

test('(e) guard self-check: the guard catches literals, named colours and a misplaced accent', async () => {
  assert.equal(colourProblem('#dc2626'), 'colour literal')
  assert.equal(colourProblem('rgba(127,127,127,0.25)'), 'colour literal')
  assert.equal(colourProblem('1px solid hsl(0 0% 50%)'), 'colour literal')
  assert.equal(colourProblem('var(--x, #fff)'), 'colour literal', 'a literal fallback counts')
  assert.equal(colourProblem('Red'), 'named colour red')
  assert.equal(colourProblem('1px solid var(--border, gray)'), 'named colour gray')
  assert.equal(colourProblem('var(--ui-text-tertiary, currentColor)'), '')
  assert.equal(colourProblem('color-mix(in srgb, var(--foreground) 9%, transparent)'), '', 'a mix of a theme var and transparent is neutral')
  assert.equal(colourProblem('color-mix(in srgb, white 9%, transparent)'), 'named colour white')
  const h = await setup()
  try {
    await h.open()
    await h.flush(() => { h.pop().querySelector('[data-talk-section="pet"]').style.color = 'var(--ui-green, currentColor)' })
    assert.ok(colourGuard(h, { live: true }).problems.some(p => p.startsWith('accent outside the allow-list')))
  } finally { await h.cleanup() }
})
