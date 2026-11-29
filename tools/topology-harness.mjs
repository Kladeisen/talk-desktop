// Topology stress harness (node --test entry): the matrix topology x event x action and the named
// regression cases in tools/topology/cases/. Drives the real installCompanionTransport,
// installHostedBots and companion/view.js against fakes on one fake clock.
// Run everything (strict todo, summary) with: bash tools/topology-harness.sh
// Run only this leg with:                    node --test tools/topology-harness.mjs
// Filter: TOPOLOGY_ONLY='<regex on test names>'.  Against an installed copy: TALK_TEST_PLUGIN=/path/plugin.js
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { load } from './topology/slices.mjs'

const only = process.env.TOPOLOGY_ONLY ? new RegExp(process.env.TOPOLOGY_ONLY) : null
const wanted = name => !only || only.test(name)

let ready = true
try { load() } catch (error) {
  ready = false
  // A renamed function or section marker in plugin.js: one clear failure naming the marker.
  test('topology harness: source slices', () => { throw error })
}

if (ready) {
  const { cells, runCell, verdict, verifyNoWindow } = await import('./topology/run.mjs')
  const { ACTIONS } = await import('./topology/actions.mjs')
  const { KNOWN, knownTodo } = await import('./topology/known.mjs')
  const { createWorld } = await import('./topology/world.mjs')

  // Feature detection (e.g. Restore pets, t_193de098) on a probe renderer, before tests are defined,
  // so a cell's todo drops away by itself once the feature lands.
  const probe = createWorld('local'); probe.createRenderer()
  const featureTodo = Object.fromEntries(Object.entries(ACTIONS).map(([id, a]) => [id, a.todo?.(probe) || null]))

  // KNOWN may only name cells that exist and run: a typo or an N/A cell would be a todo that can
  // never be promoted.
  test('topology harness: KNOWN names only runnable matrix cells', () => {
    const runnable = new Set(cells().filter(c => !c.na).map(c => c.name))
    const listed = KNOWN.flatMap(k => Object.entries(k.cells).flatMap(([te, actions]) => actions.split(/\s+/).map(a => te + '/' + a)))
    assert.deepEqual(listed.filter(name => !runnable.has(name)), [])
  })

  for (const cell of cells()) {
    if (!wanted(cell.name)) continue
    if (cell.na) { test(cell.name, { skip: 'N/A: ' + cell.na }, () => {}); continue }
    const todo = [featureTodo[cell.action], knownTodo(cell.name)].filter(Boolean).join(' | ') || undefined
    test(cell.name, { todo }, async t => {
      const result = await runCell(cell)
      if (cell.noWindow) {
        // N/A click (no pop-out window after this event): verify the window is really absent,
        // still gate on the scenario's invariants, and report the N/A with its reason.
        assert.deepEqual(verifyNoWindow(result), [], cell.name)
        const problems = verdict(result, { noWindow: true })
        assert.deepEqual(problems, [], `${cell.name}: ${result.outcome} (${result.detail})`)
        if (!todo) t.skip('N/A: ' + cell.noWindow)
        return
      }
      const problems = verdict(result)
      assert.deepEqual(problems, [], `${cell.name}: ${result.outcome} (${result.detail})`)
    })
  }

  const dir = new URL('./topology/cases/', import.meta.url)
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.mjs')).sort()) {
    const { default: mod } = await import(new URL(file, dir))
    for (const t of mod.tests) {
      const name = `case/${file.replace(/\.mjs$/, '')}: ${t.name}`
      if (wanted(name)) test(name, { todo: t.todo || undefined }, t.run)
    }
  }
}
