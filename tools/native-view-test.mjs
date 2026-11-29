import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {test} from 'node:test'
const require=createRequire(`${process.env.TALK_TEST_DEPS}/../package.json`)
const {JSDOM}=require('jsdom')
const source=readFileSync(new URL('../desktop/plugin.js',import.meta.url),'utf8')
const shared=source.split('// PIPPA_SHARED_BEGIN')[1].split('\n').slice(1).join('\n').split('// PIPPA_SHARED_END')[0]
function setup(){
 const dom=new JSDOM('<body><canvas id="pet"></canvas><div id="status"></div><button id="close"></button></body>',{runScripts:'outside-only',pretendToBeVisual:true})
 const w=dom.window,posted=[]
 w.HTMLCanvasElement.prototype.getContext=()=>({})
 w.Image=class{}
 w.webkit={messageHandlers:{pippa:{postMessage:s=>posted.push(JSON.parse(s))}}}
 w.eval(shared+'\n'+readFileSync(new URL('../companion/view.js',import.meta.url),'utf8'))
 return {w,posted,dom}
}
test('drag protocol never uses Wayland-local screen coordinates and releases on cancellation',()=>{
 const h=setup()
 try{
  const pet=h.w.document.getElementById('pet');pet.setPointerCapture=()=>{}
  for(const type of ['pointerdown','pointermove','pointercancel']) {
   const e=new h.w.Event(type);Object.assign(e,{pointerId:7,button:0,screenX:999,screenY:999});pet.dispatchEvent(e)
  }
  assert.deepEqual(h.posted.filter(p=>p.type==='drag').map(p=>p.phase),['start','move','end'])
  assert.equal(h.posted.some(p=>p.type==='move'),false)
 }finally{h.dom.window.close()}
})
test('only successful explicit chat/transcript acknowledgements request owner-window reveal',()=>{
 const h=setup()
 try{
  for(const [action,ok,expected] of [['chat',true,1],['transcript',true,1],['chat',false,0],['setMuted',true,0]]){
   h.w.pippaReceive({generation:'g',state:{lifecycle:'connected',capabilities:[action],bands:[]},acks:{}})
   h.w.document.querySelector(`[data-action="${action}"]`).click()
   const command=h.posted.filter(p=>p.type==='command').at(-1).command
   const before=h.posted.filter(p=>p.type==='reveal').length
   h.w.pippaReceive({generation:'g',state:{lifecycle:'connected',capabilities:[action],bands:[]},acks:{[command.id]:{ok}}})
   assert.equal(h.posted.filter(p=>p.type==='reveal').length-before,expected,action+' '+ok)
   h.w.pippaReceive({generation:'g',state:{lifecycle:'connected',capabilities:[action],bands:[]},acks:{[command.id]:{ok}}})
   assert.equal(h.posted.filter(p=>p.type==='reveal').length-before,expected,'no autofocus on state/ack replay')
  }
 }finally{h.dom.window.close()}
})

test('a reveal warning preserves valid controls and unrelated pending actions',()=>{
 const h=setup()
 try{
  const state={lifecycle:'idle',capabilities:['start','chat','transcript'],bands:[],muted:false}
  h.w.pippaReceive({generation:'g',state,acks:{}})
  const start=h.w.document.querySelector('[data-action="start"]')
  const transcript=h.w.document.querySelector('[data-action="transcript"]')
  start.click();transcript.click()
  const command=h.posted.filter(p=>p.type==='command').at(-1).command
  h.w.pippaReceive({generation:'g',state,acks:{[command.id]:{ok:true}}})
  h.w.pippaReceive({warning:'Could not reveal owning Hermes window'})
  assert.deepEqual([...h.w.document.querySelectorAll('button[data-action]')].filter(b=>!b.hidden).map(b=>b.dataset.action),state.capabilities)
  assert.equal(start.disabled,true,'an unrelated pending action must stay pending')
  assert.equal(transcript.disabled,false)
  assert.equal(h.w.document.querySelector('#status').textContent,'Could not reveal owning Hermes window')
  assert.equal(h.posted.filter(p=>p.type==='reveal').length,1,'warnings do not retry window focusing')
 }finally{h.dom.window.close()}
})

test('a pending start leaves Stop usable while the provider is still connecting',()=>{
 const h=setup()
 try{
  h.w.pippaReceive({generation:'g',state:{lifecycle:'idle',capabilities:['start'],bands:[]},acks:{}})
  const voice=h.w.document.querySelector('[data-action="start"]');voice.click();voice.click()
  assert.equal(h.posted.filter(p=>p.type==='command').length,1,'deduplicate the pending start')
  assert.equal(voice.disabled,true);assert.equal(voice.getAttribute('aria-busy'),'true')
  h.w.pippaReceive({generation:'g',state:{lifecycle:'connecting',capabilities:['stop','chat'],bands:[]},acks:{}})
  assert.equal(voice.dataset.action,'stop');assert.equal(voice.disabled,false)
  assert.ok(voice.querySelector('.pippa-spinner'))
  voice.click()
  assert.deepEqual(h.posted.filter(p=>p.type==='command').map(p=>p.command.action),['start','stop'])
  assert.equal(voice.disabled,true,'deduplicate Stop independently')
 }finally{h.dom.window.close()}
})
test('a genuine owner disconnect still hides controls and warnings cannot restore them',()=>{
 const h=setup()
 try{
  h.w.pippaReceive({generation:'g',state:{lifecycle:'idle',capabilities:['start','chat'],bands:[],muted:false},acks:{}})
  h.w.pippaReceive({error:'Owner disconnected'})
  assert.equal([...h.w.document.querySelectorAll('button[data-action]')].filter(b=>!b.hidden).length,0)
  h.w.pippaReceive({warning:'Could not reveal owning Hermes window'})
  assert.equal([...h.w.document.querySelectorAll('button[data-action]')].filter(b=>!b.hidden).length,0)
  assert.ok(h.w.document.querySelector('#close'))
 }finally{h.dom.window.close()}
})

test('pop-out bubble: click opens a reply field with keyboard, Enter sends one reply command and releases keyboard',()=>{
 const h=setup()
 try{
  const state={lifecycle:'idle',capabilities:['start','chat','reply'],bands:[],muted:false,status:''}
  h.w.pippaReceive({generation:'g',state,acks:{}})
  const bubble=h.w.document.getElementById('status')
  assert.equal(bubble.textContent,'Reply to Hermes…')
  bubble.click()
  const input=bubble.querySelector('input[data-pippa-reply]');assert.ok(input)
  assert.deepEqual(h.posted.filter(p=>p.type==='keyboard').map(p=>p.on),[true])
  h.w.pippaReceive({generation:'g',state:{...state,status:'Working'},acks:{}})
  assert.ok(bubble.querySelector('input'),'state updates keep the field open')
  input.value='looks good';input.dispatchEvent(new h.w.KeyboardEvent('keydown',{key:'Enter'}))
  const commands=h.posted.filter(p=>p.type==='command').map(p=>p.command)
  assert.equal(commands.length,1);assert.equal(commands[0].action,'reply');assert.equal(commands[0].text,'looks good');assert.equal(commands[0].generation,'g')
  assert.deepEqual(h.posted.filter(p=>p.type==='keyboard').map(p=>p.on),[true,false])
  h.w.pippaReceive({generation:'g',state:{...state,status:'Working'},acks:{[commands[0].id]:{ok:false}}})
  assert.equal(bubble.textContent,'Could not send')
 }finally{h.dom.window.close()}
})
test('pop-out bubble: Escape releases keyboard and no reply capability means nothing is sent',()=>{
 const h=setup()
 try{
  h.w.pippaReceive({generation:'g',state:{lifecycle:'idle',capabilities:['start'],bands:[],muted:false,status:''},acks:{}})
  const bubble=h.w.document.getElementById('status')
  bubble.click();let input=bubble.querySelector('input')
  input.dispatchEvent(new h.w.KeyboardEvent('keydown',{key:'Escape'}))
  assert.equal(bubble.querySelector('input'),null)
  bubble.click();input=bubble.querySelector('input');input.value='hi'
  input.dispatchEvent(new h.w.KeyboardEvent('keydown',{key:'Enter'}))
  assert.equal(h.posted.filter(p=>p.type==='command').length,0)
  assert.equal(bubble.textContent,'Open a chat first')
  assert.deepEqual(h.posted.filter(p=>p.type==='keyboard').map(p=>p.on),[true,false,true,false])
 }finally{h.dom.window.close()}
})


test('pop-out bubble uses the same shared style as the in-app bubble',()=>{
 const h=setup()
 try{
  h.w.pippaReceive({generation:'g',state:{lifecycle:'idle',capabilities:[],bands:[],muted:false,status:'Working'},acks:{}})
  const bubble=h.w.document.getElementById('status'),box=h.w.eval('pippaDescriptor(false,false).statusBox')
  for(const [key,value] of Object.entries(h.w.eval('pippaBubbleStyle')(box)))if(!value.includes('color-mix'))assert.equal(bubble.style[key],value,key)
 }finally{h.dom.window.close()}
})

test('pop-out shows the needs-you label and waiting pose ahead of Working and narration',()=>{
 const h=setup()
 try{
  const bubble=h.w.document.getElementById('status')
  const base={lifecycle:'idle',capabilities:[],bands:[],muted:false,status:'Working'}
  h.w.pippaReceive({generation:'g',state:base,acks:{}})
  assert.equal(bubble.textContent,'Working')
  h.w.pippaReceive({generation:'g',state:{...base,narration:{text:'On it: something',tone:'wait',until:Date.now()+9e6},attention:{kind:'approval',count:1}},acks:{}})
  assert.equal(bubble.textContent,'Needs approval')
  h.w.pippaReceive({generation:'g',state:{...base,attention:{kind:'clarify',count:2}},acks:{}})
  assert.equal(bubble.textContent,'Question for you')
  h.w.pippaReceive({generation:'g',state:base,acks:{}})
  assert.equal(bubble.textContent,'Working')
  const view=readFileSync(new URL('../companion/view.js',import.meta.url),'utf8')
  assert.match(view,/const name=attention\(\)\?'waiting':/,'waiting row outranks every other pose')
 }finally{h.dom.window.close()}
})
