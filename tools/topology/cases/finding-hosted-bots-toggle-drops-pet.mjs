// Found by the matrix (hosted-here|remote-viewer/*/bots|bot-toggle). In a hosted chat the bot pets
// toggle calls the local transport's petCompanion.syncBots(): with bots on it runs launch(false),
// whose hosted branch sets wantPopOut = showPet = false; with bots off it runs close(), which sets
// wantPopOut = false. Either way the hosted pop-out pet goes, while petCompanion.open stays true.
import assert from 'node:assert/strict'
import { createWorld } from '../world.mjs'

const TODO = 'finding hosted-bots-toggle-drops-pet: the bot pets toggle in a hosted chat drops the pop-out pet and leaves the in-app pet hidden'

export default {
  card: 'matrix finding',
  tests: [
    {
      name: 'hosted-here: turning bot pets on keeps the popped-out pet',
      todo: TODO,
      async run() {
        const w = await createWorld('hosted-here').boot()
        assert.equal(w.petShown(), true)
        await w.renderer.controller.action({ action: 'bots' })
        await w.advance(5000)
        assert.equal(w.companion().wantPopOut, true, 'the pop-out intent survives the bot toggle')
        assert.equal(w.petShown(), true, 'the pet stays popped out')
      },
    },
    {
      name: 'remote-viewer: turning bot pets off keeps the popped-out pet',
      todo: TODO,
      async run() {
        const w = await createWorld('remote-viewer').boot()
        assert.equal(w.petShown(), true)
        await w.renderer.controller.action({ action: 'bots' })
        await w.advance(5000)
        assert.equal(w.petShown(), true, 'the pet stays popped out')
      },
    },
    {
      name: 'control: the same toggle on a local chat keeps the pet',
      async run() {
        const w = await createWorld('multi-profile').boot()
        await w.renderer.controller.action({ action: 'bots' })
        await w.advance(5000)
        assert.equal(w.petShown(), true)
        assert.equal(w.botWindows(), false, 'bot windows gone')
      },
    },
  ],
}
