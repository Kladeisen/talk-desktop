// Source slices of the real plugin code the topology harness drives, compiled once.
// Same technique and markers as tools/companion-route-test.mjs and tools/popout-close-test.mjs:
// cut a function out of desktop/plugin.js by its start marker and the next section marker, then run
// it inside a vm context whose globals are fakes. TALK_TEST_PLUGIN points the harness at another
// plugin.js (an installed copy); TALK_TEST_VIEW does the same for companion/view.js.
import fs from 'node:fs'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const root = new URL('../../', import.meta.url)
export const PLUGIN_PATH = process.env.TALK_TEST_PLUGIN || fileURLToPath(new URL('desktop/plugin.js', root))
export const VIEW_PATH = process.env.TALK_TEST_VIEW || fileURLToPath(new URL('companion/view.js', root))
// The pop-out's tiny DOM is reused from the close tests (not forked): sliced out of that file.
export const DOM_PATH = fileURLToPath(new URL('tools/popout-close-test.mjs', root))

export class SliceError extends Error {}

function read(file) {
  try { return fs.readFileSync(file, 'utf8') } catch (error) { throw new SliceError(`topology harness: cannot read ${file}: ${error.message}`) }
}
// from (inclusive) .. to (exclusive). A missing marker names itself instead of failing later with a ReferenceError.
function between(source, file, from, to) {
  const start = source.indexOf(from)
  if (start < 0) throw new SliceError(`topology harness: slice marker ${JSON.stringify(from)} not found in ${file}`)
  const end = source.indexOf(to, start + from.length)
  if (end < 0) throw new SliceError(`topology harness: end marker ${JSON.stringify(to)} (after ${JSON.stringify(from)}) not found in ${file}`)
  return source.slice(start, end)
}
const line = (source, file, from) => between(source, file, from, '\n')

// Every marker in one table, so a rename in plugin.js shows up as one clear failure here.
export const MARKERS = {
  atomGet: ['const petAtomGet = ', '\n'],
  profileKey: ['const petProfileKey = ', '\n'],
  companion: ['let petCompanion = ', '\n'],
  botConnection: ['const petBotConnection = ', '\n'],
  botPlaceKey: ['const KEY_BOT_PLACE = ', '\n'],
  placement: ['const petBotPlacement = () => {', '\nconst petBotsInApp'],
  popOutHint: ['const petPopOutHint = ', '\n'],
  hostBridge: ['const PET_HOST_PATH', '\nfunction petSessionOptions('],
  shared: ['// COMPANION_SHARED_BEGIN', '// COMPANION_SHARED_END'],
  transport: ['function installCompanionTransport(', '\n// ── Pet "needs you" badge'],
  hosted: ['function installHostedBots(', '\n// ── Contribution registration'],
  dom: ['class Element {', '\n// The pet canvas reports opaque art'],
}

let cache = null
export function load() {
  if (cache) return cache
  const plugin = read(PLUGIN_PATH), view = read(VIEW_PATH), domSource = read(DOM_PATH)
  const cut = key => MARKERS[key][1] === '\n' ? line(plugin, PLUGIN_PATH, MARKERS[key][0]) : between(plugin, PLUGIN_PATH, ...MARKERS[key])
  const shared = cut('shared').split('\n').slice(1).join('\n')  // drop the BEGIN comment line, as the close tests do
  const transport = cut('transport'), hosted = cut('hosted')
  if (transport.length < 1000) throw new SliceError('topology harness: installCompanionTransport slice is suspiciously short in ' + PLUGIN_PATH)
  if (hosted.length < 1000) throw new SliceError('topology harness: installHostedBots slice is suspiciously short in ' + PLUGIN_PATH)
  const renderer = [cut('atomGet'), cut('profileKey'), cut('companion'), cut('botPlaceKey'), cut('botConnection'), cut('placement'), cut('popOutHint'),
    cut('hostBridge'), transport, hosted,
    // Accessors for the harness: petCompanion and HOST_FETCH_MS are script-scope bindings.
    'globalThis.__topology = { companion: () => petCompanion, botsOnDesktop: () => petBotsOnDesktop(),\n' +
    '  install: (ctx, controller) => ({ transport: installCompanionTransport(ctx, controller), hosted: installHostedBots(ctx) }) }',
  ].join('\n')
  const dom = between(domSource, DOM_PATH, ...MARKERS.dom) + '\nglobalThis.Element = Element'
  cache = {
    plugin, viewSource: view, transport, hosted,
    renderer: new vm.Script(renderer, { filename: 'topology-renderer(' + PLUGIN_PATH + ')' }),
    view: new vm.Script(shared + '\n' + view, { filename: 'topology-view(' + VIEW_PATH + ')' }),
    dom: new vm.Script(dom, { filename: 'topology-dom(' + DOM_PATH + ')' }),
  }
  return cache
}
