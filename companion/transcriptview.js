// Pop-out live transcript window: the same header and bubbles as the in-app LivePanel/TranscriptView
// (petTranscriptHeader, petBubbleParts from the shared block of desktop/plugin.js). Presentation only;
// Hang up, Dock and Close are posted to the helper, which sends them to the owner.
(() => {
  const post = value => window.webkit.messageHandlers.companion.postMessage(JSON.stringify(value))
  const $ = id => document.getElementById(id)
  const list = $('list'), more = $('more'), hangup = $('hangup')
  let generation = '', rev = -1, atBottom = true, hanging = null, serial = 0, state = null
  const empty = () => { const div = document.createElement('div'); div.id = 'empty'; div.textContent = 'The transcript shows up here when you start talking.'; return div }
  const node = (tag, style, text) => { const el = document.createElement(tag); Object.assign(el.style, style || {}); if (text !== undefined) el.textContent = text; return el }
  const bubble = (m, speaker) => {
    const b = petBubbleParts(m, speaker)
    if (b.kind === 'sys') return node('div', b.style, b.text)
    if (b.kind === 'tool') {
      const outer = node('div', b.style), pill = node('span', b.pill)
      pill.append(node('span', b.iconStyle, b.icon), node('span', b.textStyle, b.text)); outer.append(pill); return outer
    }
    const outer = node('div', b.style)
    outer.append(node('div', b.labelStyle, b.label), node('div', b.bubble, b.text))
    return outer
  }
  // Stays at the bottom unless the user scrolled up; then a "new" chip offers the way back.
  list.addEventListener('scroll', () => { atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 26; if (atBottom) more.hidden = true })
  more.onclick = () => { list.scrollTop = list.scrollHeight; atBottom = true; more.hidden = true }
  const paintItems = transcript => {
    const items = Array.isArray(transcript?.items) ? transcript.items : []
    list.replaceChildren(...(items.length ? items.map(m => bubble(m, transcript.speaker || 'Hermes')) : [empty()]))
    if (atBottom) list.scrollTop = list.scrollHeight
    else more.hidden = false
  }
  const header = (s, speaker, offline) => {
    const h = petTranscriptHeader(s)
    $('dot').style.background = offline ? '#dc2626' : h.dot
    $('status').textContent = offline || h.status; $('status').style.color = offline ? '#dc2626' : h.color
    $('speaker').textContent = speaker
  }
  const paintFoot = () => {
    const life = state?.lifecycle
    const live = life === 'connected' || life === 'connecting'
    hangup.textContent = live ? 'Hang up' : 'Call ended'
    hangup.disabled = !live || !state?.capabilities?.includes('stop') || !!hanging
  }
  window.transcriptReceive = message => {
    if (message.error) {
      // Owner unreachable: keep the last transcript, say so, and offer no call control.
      state = null; hanging = null
      header({ stage: 'idle' }, $('speaker').textContent, 'Owner disconnected')
      paintFoot(); return
    }
    if (generation && generation !== message.generation) hanging = null
    generation = message.generation || ''
    state = message.state || {}
    if (hanging && message.acks?.[hanging]) hanging = null
    for (const [key, value] of Object.entries(state.theme || {})) document.documentElement.style.setProperty('--' + key, value)
    const life = state.lifecycle
    header({ err: life === 'error' ? 'error' : '', stage: life === 'connected' ? 'connected' : life || 'idle' }, state.transcript?.speaker || $('speaker').textContent)
    if (state.transcript && state.transcript.rev !== rev) { rev = state.transcript.rev; paintItems(state.transcript) }
    paintFoot()
  }
  hangup.onclick = () => {
    if (hangup.disabled || !generation) return
    hanging = 'tr-' + Date.now().toString(36) + '-' + (++serial).toString(36)
    const id = hanging
    setTimeout(() => { if (hanging === id) { hanging = null; paintFoot() } }, 16000)
    paintFoot()
    post({ type: 'command', command: { id, generation, action: 'stop' } })
  }
  $('close').onclick = () => post({ type: 'close' })
  $('dock').onclick = () => post({ type: 'dock' })
  // Drag by the header (not its buttons): pointer events move the layer window through the helper.
  let drag = null
  const head = $('head')
  window.addEventListener('dragstart', event => event.preventDefault())
  head.addEventListener('pointerdown', event => { if (event.button !== 0 || event.target.closest('button')) return; drag = event.pointerId; head.setPointerCapture(event.pointerId); post({ type: 'drag', phase: 'start' }) })
  head.addEventListener('pointermove', event => { if (drag === event.pointerId) post({ type: 'drag', phase: 'move' }) })
  const endDrag = () => { if (drag === null) return; drag = null; post({ type: 'drag', phase: 'end' }) }
  head.addEventListener('pointerup', endDrag); head.addEventListener('pointercancel', endDrag); head.addEventListener('lostpointercapture', endDrag)
  paintItems(null); paintFoot()
  post({ type: 'ready' })
})()
