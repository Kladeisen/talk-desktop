// t_f26e92db T2: on a remote route the Pets panel blames the wrong thing. With hostWindows !== true it
// says "Desktop windows are spawned by the backend, so they need the local backend…", even when the
// local backend itself refuses (Windows: "Desktop pet windows are Linux-only for now", newer broker
// "No Windows desktop helper in this build yet"). probeHostWindows stores that reason in
// petCompanion.hostReason (installHostedBots probes at load), but the panel never shows it.
//
// How the panel is rendered: tools/pets-panel-test.mjs needs jsdom + React (TALK_TEST_DEPS), which
// this harness does not have (no deps). So the real PetsPanel is cut out of plugin.js and called
// once in the world's renderer context with a jsx that builds plain {type, props} nodes and hooks that
// return their initial values (no effects run). Every child of the returned tree is built eagerly,
// popover content included, so the tree is what the real component would render on its first pass.
// The placement hint is selected structurally: the first rendered node after the "Where bot pets
// appear" select, in the same children list. That node must exist and its own text must carry the
// reason; the reason shown anywhere else in the panel does not count (checker controls at the bottom).
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { CAPS, cutPlugin as cut, loaded } from './t_f26e92db-T1-capability-route.mjs'

// VoiceCallControls, ConfigForm: the voice section and settings form the cogwheel move (t_7f901b21) put
// into the panel; leaves here.
const COMPONENTS = ['Popover', 'PopoverContent', 'PopoverTrigger', 'Select', 'SelectContent', 'SelectItem', 'SelectTrigger', 'SelectValue', 'Switch', 'Button', 'VoiceCallControls', 'ConfigForm']

function panelTree(w) {
  const scope = w.renderer.scope
  if (!scope.__renderPetsPanel) {
    vm.runInContext([
      'globalThis.jsx = (type, props) => ({ type, props: props || {} }); globalThis.jsxs = globalThis.jsx',
      'globalThis.useState = init => [typeof init === "function" ? init() : init, () => {}]',
      'globalThis.useEffect = () => {}; globalThis.useRef = current => ({ current })',
      ...COMPONENTS.map(name => `globalThis.${name} = ${JSON.stringify(name)}`),
      cut('const KEY_VOICE = ', '\nconst SENTINEL_DEFAULT'), cut('const KEY_NARRATE = '),
      cut('let petOwner = '), cut('let petSizeError = '), cut('const petOwnerHere = '),
      cut('function PetsPanel({ ctx }) {', '\nfunction CompanionTranscript('),
      'globalThis.__renderPetsPanel = ctx => PetsPanel({ ctx })',
    ].join('\n'), scope, { filename: 'topology-pets-panel' })
  }
  return scope.__renderPetsPanel(w.renderer.ctx)
}

const blank = node => node === null || node === undefined || node === false || node === true
const kids = node => {
  const c = node?.props?.children
  return c === undefined ? [] : Array.isArray(c) ? c.flat(Infinity) : [c]
}
const textOf = node => {
  if (blank(node)) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return kids(node).map(textOf).join('')
}
// The placement control: since t_475409de a "Show in" row (data-talk-place) holding the Auto | Window |
// Hermes segment (role radiogroup, aria-label "Where bot pets appear") instead of a Select.
const isPlaceSelect = node => node?.type === 'div' && node.props?.['data-talk-place'] !== undefined &&
  JSON.stringify(node).includes('"aria-label":"Where bot pets appear"')

// The placement hint: the first rendered sibling after the "Where bot pets appear" select, when it is
// a div with text and no controls inside (today's muted hint; inline markup such as <strong> is fine).
// Null when the select is missing or the next node is anything else (e.g. the "Bot status" toggle row,
// which holds a Switch, if the hint is gone).
const CONTROLS = new Set(['Switch', 'Button', 'Select', 'button', 'input'])
const hasControl = node => !blank(node) && typeof node === 'object' &&
  (CONTROLS.has(node.type) || kids(node).some(hasControl))
const textOnly = node => textOf(node).trim() !== '' && !kids(node).some(hasControl)
function placementHint(tree) {
  const stack = [tree]
  while (stack.length) {
    const node = stack.pop()
    if (!node || typeof node !== 'object') continue
    const list = Array.isArray(node) ? node.flat(Infinity) : kids(node)
    const at = list.findIndex(isPlaceSelect)
    if (at >= 0) {
      const next = list.slice(at + 1).find(k => !blank(k))
      return next && typeof next === 'object' && next.type === 'div' && textOnly(next) ? { node: next, text: textOf(next) } : null
    }
    stack.push(...list)
  }
  return null
}
// The T2 expectation, checked on the hint node only.
function assertHintShowsReason(tree, reason) {
  const found = placementHint(tree)
  assert.ok(found, 'no placement hint rendered after the "Where bot pets appear" select')
  assert.ok(found.text.includes(reason), `the placement hint does not show the local reason; hint: ${JSON.stringify(found.text)}`)
  assert.doesNotMatch(found.text, /need the local backend/, 'the placement hint still blames the connection')
}
const hintText = tree => placementHint(tree)?.text ?? '(no placement hint rendered)'

// Synthetic trees for the checker controls.
const el = (type, props = {}) => ({ type, props })
const placeSelect = () => el('div', { 'data-talk-place': '', children: [
  el('span', { children: 'Show in' }),
  el('div', { role: 'radiogroup', 'aria-label': 'Where bot pets appear', children: [el('button', { 'data-place': 'desktop', children: 'Window' })] }),
] })
const REASON = 'No Windows desktop helper in this build yet'
const OLD_HINT = 'Desktop windows are spawned by the backend, so they need the local backend. On this connection bot pets appear inside Hermes.'

const LOCAL = { connection: 'local', profile: 'default' }

export default {
  card: 't_f26e92db',
  tests: [
    ...[CAPS.windowsOld, CAPS.windowsNew].map(local => ({
      name: `T2 remote-viewer: local backend refuses with "${local.reason}": the panel hint shows that reason`,
      async run() {
        const w = await loaded('remote-viewer', { local, remote: CAPS.linux })
        assert.equal(w.companion().hostReason, local.reason, 'precondition: the local probe stored the reason')
        assertHintShowsReason(panelTree(w), local.reason)
      },
    })),
    // Controls (today's texts, unchanged by the fix): they also prove the shallow render reaches the hint node.
    {
      name: 'T2 control remote-viewer: the local backend hosts windows: the hint says they open from this machine',
      async run() {
        const w = await loaded('remote-viewer', { local: CAPS.linux, remote: CAPS.linux })
        assert.equal(hintText(panelTree(w)), 'Pop-out opens on this machine')
      },
    },
    {
      name: 'T2 control hosted-here: on the local route a refusing local backend keeps the local-route hint',
      async run() {
        const w = await loaded('hosted-here', { local: CAPS.windowsOld, remote: CAPS.linux, route: LOCAL })
        assert.equal(hintText(panelTree(w)), "Pop-out isn't available on this system")
      },
    },
    // Checker controls: the reason anywhere but the hint node must not satisfy T2.
    {
      name: 'T2 checker control: hint missing, reason in another panel element: the T2 check fails',
      run() {
        const afterSelect = el('div', { children: [placeSelect(), false,
          el('div', { children: [el('div', { children: 'Bot status in the pet bubble' }), el('Switch', {})] }), el('div', { role: 'note', children: REASON })] })
        assert.throws(() => assertHintShowsReason(afterSelect, REASON), /no placement hint rendered/)
        const nextIsButton = el('div', { children: [placeSelect(), el('Button', { children: 'Reset' }), el('div', { role: 'alert', children: REASON })] })
        assert.throws(() => assertHintShowsReason(nextIsButton, REASON), /no placement hint rendered/)
        const beforeSelect = el('div', { children: [el('div', { children: REASON }), placeSelect()] })
        assert.throws(() => assertHintShowsReason(beforeSelect, REASON), /no placement hint rendered/)
        const noSelect = el('div', { children: [el('div', { children: REASON })] })
        assert.throws(() => assertHintShowsReason(noSelect, REASON), /no placement hint rendered/)
      },
    },
    {
      name: 'T2 checker control: reason in another element while the hint keeps its old text: the T2 check fails',
      run() {
        const tree = el('div', { children: [placeSelect(), el('div', { children: OLD_HINT }), el('div', { role: 'alert', children: REASON })] })
        assert.throws(() => assertHintShowsReason(tree, REASON), /placement hint does not show the local reason/)
      },
    },
    {
      name: 'T2 checker control: the reason inside the hint node itself passes the T2 check',
      run() {
        const tree = el('div', { children: [placeSelect(), el('div', { children: ['Desktop windows are not available: ', REASON, '. Bot pets appear inside Hermes.'] })] })
        assert.doesNotThrow(() => assertHintShowsReason(tree, REASON))
        const marked = el('div', { children: [placeSelect(), false, el('div', { children: ['Desktop windows: ', el('strong', { children: REASON })] })] })
        assert.doesNotThrow(() => assertHintShowsReason(marked, REASON))
      },
    },
  ],
}
