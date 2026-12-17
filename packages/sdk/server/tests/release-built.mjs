import assert from 'node:assert/strict'
import { HarnessSdkJsonRpcServer } from '/app/qa/server/index.js'
import { DeepSeekHarness } from '/app/qa/client/index.js'

const records = new Map()
let gate, disposeGate, failAfterDispose=false
const agents = {
  async create({sessionId}) {
    if (gate) await gate.promise
    const agent = { id:sessionId, session:{id:sessionId,seq:0}, status:'idle',
      inbox:{nextTurn:[],nextStep:[]}, followup(){} }
    records.set(sessionId, agent)
    return { agent, async dispose() { if(disposeGate) await disposeGate.promise; records.delete(sessionId); if(failAfterDispose) throw Error('dispose failed') } }
  },
  get(id) {return records.get(id)}
}
let childCount=0
const subagents={capacityOf:()=>({running:childCount}),drainDescendants:async()=>{}}
const llm={listProviders:()=>[{id:'fixture'}],resolveCallConfig:async()=>({})}
const ctx={agents, inject:()=>({dispose:async()=>{}}), on:()=>()=>{}, get:key=>key==='llm'?llm:key==='agents'?agents:key==='subagents'?subagents:key==='sessions'?{get:id=>records.get(id)?.session}:undefined}
const server=new HarnessSdkJsonRpcServer(ctx,{notify(){},request:async()=>({})})
await server.initialize({cwd:'/',provider:'fixture',model:'fixture'})
const prompt=id=>server.handleRequest('session/prompt',{sessionId:id,contentBlocks:[{type:'text',text:'hello'}]})
await prompt('one'); await prompt('two')
assert.equal(records.size,2)
records.get('one').status='running'
await assert.rejects(server.handleRequest('session/release',{sessionId:'one'}),/busy/)
records.get('one').status='idle'
childCount=1
await assert.rejects(server.handleRequest('session/release',{sessionId:'one'}),/busy/)
childCount=0
disposeGate=Promise.withResolvers()
const release=server.handleRequest('session/release',{sessionId:'one'})
await assert.rejects(prompt('one'),/closing/)
assert.equal(records.size,2)
disposeGate.resolve()
await release
disposeGate=undefined
assert.equal(records.has('one'),false); assert.equal(records.has('two'),true)
await server.handleRequest('session/release',{sessionId:'missing'})
gate=Promise.withResolvers()
const opening=prompt('opening')
await assert.rejects(server.handleRequest('session/release',{sessionId:'opening'}),/busy/)
gate.resolve(); await opening; gate=undefined
failAfterDispose=true
await assert.rejects(server.handleRequest('session/release',{sessionId:'opening'}),/dispose failed/)
failAfterDispose=false
await server.handleRequest('session/release',{sessionId:'opening'})
await prompt('one')
assert.equal(records.has('one'),true)
const calls=[]
const fake={start(){},initialize:async()=>{},request:async(method,params)=>calls.push([method,params]),close:async()=>{}}
const harness=new DeepSeekHarness({},()=>fake)
await harness.releaseSession('two')
assert.deepEqual(calls,[['session/release',{sessionId:'two'}]])
await server.shutdown()
assert.equal(records.size,0)
console.log('PASS release: idle disposal, active rejection, open/close races, separate session, reopen, shutdown, public SDK')
