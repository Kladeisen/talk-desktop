// Rendered check for the Pets & voice panel (t_475409de): renders the real panel in jsdom in a few states
// and writes one self-contained HTML page per theme (dark, light) to compare with the approved mockup.
// The panel's own markup and inline styles are the plugin's; the SDK controls (Select, Switch) are drawn
// by simple stand-ins here, and the theme vars are stand-in values (in Hermes they come from the theme).
// Run with: TALK_TEST_DEPS=/path/to/isolated/node_modules node tools/pets-panel-snapshot.mjs <outdir>
// Screenshot (optional): chromium --headless=new --screenshot=<png> --window-size=1040,1100 file://<outdir>/pets-panel-dark.html
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
const require = createRequire(`${process.env.TALK_TEST_DEPS}/../package.json`)
const { JSDOM } = require('jsdom')
const boot = new JSDOM('')
Object.assign(globalThis, { window: boot.window, document: boot.window.document })
const React = require('react')
const { jsx } = require('react/jsx-runtime')
const { createRoot } = require('react-dom/client')
const source = readFileSync(process.env.TALK_TEST_PLUGIN || new URL('../desktop/plugin.js', import.meta.url), 'utf8')
const wait = ms => new Promise(r => setTimeout(r, ms))
const outdir = resolve(process.argv[2] || 'out')

async function render({ title, store = {}, connection = 'local', hostCapabilities = null, replies = {}, bots = true, after = async () => {} }) {
  const dom = new JSDOM('<body><div id="root"></div></body>', { url: 'https://hermes.test', pretendToBeVisual: true })
  const w = dom.window
  Object.assign(globalThis, { window: w, document: w.document, IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(w.navigator, 'mediaDevices', { value: { enumerateDevices: async () => [], getUserMedia: async () => { throw Error('No capture allowed') } } })
  w.HTMLCanvasElement.prototype.getContext = () => ({ clearRect() {}, drawImage() {} })
  const atom = initial => { let value = initial; const listeners = new Set(); return { get: () => value, set: next => { value = next; for (const fn of listeners) fn(next) }, listen: fn => { listeners.add(fn); return () => listeners.delete(fn) } } }
  const state = { focusedSessionId: atom(''), focusedStoredSessionId: atom(''), focusedSessionProfile: atom(''), focusedSessionOwner: atom(null), busyBySession: atom({}), connectionId: atom(connection), profile: atom('default') }
  const caps = hostCapabilities || (connection === 'local' ? { desktopWindows: true, rendererHost: true, platform: 'linux', reason: '' } : null)
  if (caps) w.hermesDesktop = { api: async request => request.path.endsWith('/companion/capabilities') ? caps : {} }
  const host = { state, openSession: async () => {}, onEvent: () => () => {}, notify: () => {},
    request: async method => method === 'pet.info.meta' ? { enabled: true, scale: 0.36 } : method === 'pet.gallery' ? { enabled: true, active: 'p', pets: [{ slug: 'p', installed: true }] } : method === 'profiles.list' ? { profiles: [{ name: 'alpha', display_name: 'Alpha', canonical_session: { id: 'chat-a' } }] } : {} }
  const rest = async (path, options = {}) => {
    if (path in replies) return replies[path]
    if (path === '/companion/capabilities') return { desktopWindows: true, platform: 'linux', reason: '' }
    if (path === '/companion/claim') return { token: 't', generation: 'g' }
    if (path === '/companion/launch') return { running: true }
    if (path === '/companion/pulse') return { generation: 'g', commands: [], helper: true }
    if (path === '/companion/bots') return { bots: Object.fromEntries(options.body.bots.map(name => [name, {}])) }
    if (path === '/codex/status') return { lane: 'codex-oauth', codexOauth: 'valid' }
    return {}
  }
  const PopoverContext = React.createContext(null), SelectContext = React.createContext(null)
  const sdk = { host, useValue: x => x?.get ? React.useSyncExternalStore(x.listen, x.get) : x,
    Dialog: ({ children }) => jsx('div', { children }), DialogTitle: () => null, DialogContent: () => null,
    Popover: ({ open, onOpenChange, children }) => jsx(PopoverContext.Provider, { value: { open, onOpenChange }, children }),
    PopoverContent: ({ children, style }) => React.useContext(PopoverContext).open ? require('react-dom').createPortal(jsx('div', { 'data-snap-popover': '', style: { width: style?.width }, children }), w.document.body) : null,
    PopoverTrigger: ({ children }) => { const s = React.useContext(PopoverContext); return React.cloneElement(children, { onClick: () => s.onOpenChange(!s.open) }) },
    Select: ({ value, children }) => jsx(SelectContext.Provider, { value: { value }, children: jsx('div', { 'data-select-value': value, style: { minWidth: 0 }, children }) }),
    SelectItem: ({ value, children }) => jsx('div', { 'data-select-item': value, children }),
    SelectContent: ({ children }) => jsx('div', { 'data-select-content': '', children }),
    SelectTrigger: ({ children, style, ...props }) => jsx('div', { ...props, 'data-select-trigger': '', children }), SelectValue: () => jsx('span', { 'data-select-shown': '' }),
    Switch: ({ checked, disabled, ...props }) => jsx('span', { ...props, role: 'switch', 'aria-checked': String(!!checked), 'aria-disabled': String(!!disabled) }),
    Button: ({ children }) => jsx('button', { children }) }
  const context = vm.createContext({ window: w, document: w.document, navigator: w.navigator, MutationObserver: w.MutationObserver, CustomEvent: w.CustomEvent, MouseEvent: w.MouseEvent, Image: w.Image, Event: w.Event, jsx, jsxs: jsx, sdk,
    useState: React.useState, useEffect: React.useEffect, useRef: React.useRef,
    requestAnimationFrame: w.requestAnimationFrame.bind(w), cancelAnimationFrame: w.cancelAnimationFrame.bind(w), performance: w.performance,
    setInterval, clearInterval, setTimeout, clearTimeout, console: { ...console, error: () => {} } })
  vm.runInContext(source.replace(/^import .*\n/gm, '').replace('export default {', 'globalThis.plugin = {').replace(/^export (?=(?:async )?function |const |let |class )/gm, ''), context)
  const contributions = [], disposers = [], storage = new Map(Object.entries(store))
  const ctx = { onDispose: fn => disposers.push(fn), register: c => contributions.push(c), storage: { get: k => storage.get(k), set: (k, v) => storage.set(k, v) }, rest, pet: { say: () => () => {}, clear: () => {} } }
  context.plugin.register(ctx)
  const root = createRoot(w.document.getElementById('root'))
  await React.act(async () => root.render(contributions.find(c => c.id === 'pets-panel').render()))
  const flush = async (fn, ms = 0) => React.act(async () => { await fn?.(); await wait(ms) })
  const run = code => vm.runInContext(code, context)
  if (bots) await flush(async () => { run('botTracker.setEnabled(true)'); await run('petCompanion.syncBots()') }, 40)
  await flush(() => w.document.querySelector('[data-talk-pets]').click(), 60)
  await after({ run, flush, w })
  // Stand-in Select: show the selected item's label in the trigger.
  for (const sel of w.document.querySelectorAll('[data-select-value]')) {
    const item = sel.querySelector(`[data-select-item="${sel.getAttribute('data-select-value')}"]`)
    const shown = sel.querySelector('[data-select-shown]')
    if (shown) shown.textContent = item ? item.textContent : sel.getAttribute('data-select-value')
  }
  const html = w.document.querySelector('[data-snap-popover]').outerHTML
  await React.act(async () => { root.unmount(); disposers.splice(0).forEach(fn => fn()) }); w.close()
  return `<div class="col"><h2>${title}</h2><div class="pop">${html}</div></div>`
}

const STATES = [
  { title: 'Idle · remote chat (pop-out needs the local backend) · Grok key missing · after a teardown',
    connection: 'remote-host', hostCapabilities: { desktopWindows: true }, bots: false,
    store: { 'engine.v1': 'grok', 'voice.v3': 'ara', 'teardown.v1': JSON.stringify({ at: 1795935660, reason: 'route', detail: 'remote-screen', wantPopOut: true, botsEnabled: true, placement: 'auto', bots: ['alpha'] }) },
    replies: { '/socket/status': { grok: { available: false, reason: 'XAI_API_KEY not set' } } } },
  { title: 'Live call · local chat · Window', store: { 'botPlacement.v1': 'desktop' },
    after: async ({ run, flush }) => { await flush(() => run('bus.set({ live: true, stage: "connected" })'), 20) } },
  { title: 'Connecting · Codex Live signed out · restore unavailable (T2 reason) · errors',
    connection: 'remote-host', hostCapabilities: { desktopWindows: false, rendererHost: true, platform: 'win32', reason: 'No Windows desktop helper in this build yet' },
    replies: { '/codex/status': { lane: 'none', codexOauth: 'missing' }, '/status': Promise.reject(Error('connect ECONNREFUSED')) },
    after: async ({ run, flush }) => { await flush(() => run('bus.set({ live: true, stage: "offering" }); Object.assign(petCompanion, { restoreError: "Owner unavailable (401)" }); window.dispatchEvent(new CustomEvent("talk-desktop:companion"))'), 20) } }
]
STATES[2].replies['/status'].catch(() => {})
// rest() returns the rejected promise for /status: VoiceCallControls shows its host error line.

const THEMES = {
  dark: '--foreground:#e7e7ea;--muted-foreground:#8b8b94;--border:rgba(255,255,255,.10);--card:#18181b;--background:#111113;--ui-green:#55a583;--destructive:#f87171',
  light: '--foreground:#18181b;--muted-foreground:#71717a;--border:rgba(0,0,0,.10);--card:#ffffff;--background:#f4f4f5;--ui-green:#1f8a65;--destructive:#dc2626'
}
// Page chrome and SDK stand-ins only; nothing here styles the plugin's own elements.
const PAGE_CSS = `body{margin:0}.theme{background:var(--background);color:var(--foreground);font:12px/1.35 Inter,system-ui,sans-serif;padding:24px;display:flex;gap:24px;align-items:flex-start;min-height:100vh;box-sizing:border-box}
.col h2{font-size:11px;font-weight:600;color:var(--muted-foreground);margin:0 0 8px;max-width:300px}
[data-snap-popover]{background:var(--card);border:1px solid var(--border);border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.35);padding:12px;box-sizing:border-box}
[data-select-content]{display:none}
[data-select-trigger]{border:1px solid var(--border);border-radius:6px;padding:4px 8px;display:flex;justify-content:space-between;align-items:center;font-size:11.5px;min-width:0;overflow:hidden;white-space:nowrap}
[data-select-trigger]::after{content:"\\2304";color:var(--muted-foreground);margin-left:6px}
[role=switch]{display:inline-block;width:26px;height:15px;border-radius:9px;background:var(--border);position:relative;flex:none}
[role=switch]::after{content:"";position:absolute;top:2px;left:2px;width:11px;height:11px;border-radius:50%;background:var(--muted-foreground)}
[role=switch][aria-checked=true]{background:var(--foreground)}[role=switch][aria-checked=true]::after{left:13px;background:var(--card)}
[role=switch][aria-disabled=true]{opacity:.4}`

mkdirSync(outdir, { recursive: true })
const cols = []
for (const s of STATES) cols.push(await render(s))
for (const [name, vars] of Object.entries(THEMES)) {
  const file = join(outdir, `pets-panel-${name}.html`)
  writeFileSync(file, `<!doctype html><html><head><meta charset="utf-8"><title>Pets &amp; voice panel (${name}) · t_475409de</title><style>.theme{${vars}}\n${PAGE_CSS}</style></head><body><div class="theme">${cols.join('\n')}</div></body></html>\n`)
  console.log(file)
}
