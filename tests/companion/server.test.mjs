import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {request} from 'node:http'
import {mkdtemp,readFile,rm,stat} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createCompanion} from '../../companion/server.mjs'
import {pairing} from '../../companion/pairing.mjs'

const editor='https://example.test',preview='http://127.0.0.1:5850'
const nonce=randomUUID()
const connect='/connect?origin='+encodeURIComponent(editor)+'&nonce='+nonce

async function fixture(t,services=(_,res)=>res.end('ok'),grantFile,extra={}){
  let probes=0
  const server=createCompanion({origins:[editor,preview],port:0,services,grantFile,...extra,
    capabilities:async key=>{probes++;return {[key||'cloth']:true}}})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const local='http://127.0.0.1:'+server.address().port
  const send=(path,headers={},method='GET',body)=>fetch(local+path,{method,headers:{origin:editor,...headers},body})
  async function challenge(remember=false){
    const res=await fetch(local+connect+(remember?'&remember=1':''))
    assert.equal(res.status,200)
    assert.equal(res.headers.get('access-control-allow-origin'),null)
    assert.match(res.headers.get('content-security-policy'),/frame-ancestors 'none'/)
    assert.equal(res.headers.get('cache-control'),'no-store')
    const html=await res.text()
    assert.ok(html.includes(editor)&&html.includes(nonce))
    assert.equal(html.includes('until you choose Disconnect'),remember)
    return html.match(/'X-Humanoit-Approval':'([\w-]+)'/)[1]
  }
  const approve=(id,origin=local)=>send('/v1/approve',{origin,'x-humanoit-approval':id},'POST')
  async function pair(id){
    const res=await approve(id||await challenge())
    assert.equal(res.status,200)
    assert.equal(res.headers.get('access-control-allow-origin'),null)
    const {token}=await res.json()
    assert.match(token,/^[\w-]{43}$/)
    return {authorization:'Bearer '+token}
  }
  return {local,send,challenge,approve,pair,close:()=>new Promise(resolve=>server.close(resolve)),probes:()=>probes}
}

test('the pairing-key route returns one stable local key to the paired editor only',async t=>{
  const seen=[]
  const {send,pair}=await fixture(t,undefined,undefined,{mcpPairingKey:(origin,port)=>{
    seen.push([origin,port])
    return {key:'a'.repeat(64),port:5867}
  }})
  assert.equal((await send('/v1/mcp/pairing-key?port=5867')).status,401)
  const auth=await pair()
  const res=await send('/v1/mcp/pairing-key?port=5867',auth)
  assert.equal(res.status,200)
  assert.deepEqual(await res.json(),{key:'a'.repeat(64),port:5867})
  assert.deepEqual(seen,[[editor,'5867']])
})

test('requires explicit safe origins, exact host and exact Origin',async t=>{
  for(const origin of ['*','null','https://*.example.test','http://example.test',editor+'/',editor+'/path','https://user@example.test'])
    assert.throws(()=>createCompanion({origins:[origin]}))
  const {local,send}=await fixture(t)
  for(const origin of ['null',editor+'.other',editor+':8888','http://localhost:5850']){
    const res=await send('/v1/status',{origin})
    assert.equal(res.status,403)
    assert.equal(res.headers.get('access-control-allow-origin'),null)
  }
  assert.equal((await fetch(local+'/v1/status')).status,403)
  for(const headers of [{host:'aliased.test'},{authorization:['Bearer first','Bearer second']}]){
    const status=await new Promise((resolve,reject)=>{
      request(local+'/v1/status',{headers:{origin:editor,...headers}},res=>{res.resume();resolve(res.statusCode)})
        .on('error',reject).end()
    })
    assert.equal(status,403)
  }
  const ready=await send('/')
  assert.equal(ready.headers.get('access-control-allow-origin'),null)
  assert.match(await ready.text(),/Ready to connect/)
})

test('preflight is limited to known editor methods and headers',async t=>{
  const {send}=await fixture(t)
  const options={'access-control-request-method':'POST','access-control-request-headers':'Authorization, X-Forma, content-type',
    'access-control-request-private-network':'true'}
  const preflight=headers=>send('/api/forma-hair/concept',{...options,...headers},'OPTIONS')
  const res=await preflight()
  assert.equal(res.status,204)
  assert.equal(res.headers.get('access-control-allow-origin'),editor)
  assert.equal(res.headers.get('access-control-allow-private-network'),'true')
  assert.match(res.headers.get('access-control-allow-headers'),/authorization/)
  assert.equal(res.headers.get('access-control-allow-credentials'),null)
  assert.equal((await preflight({'access-control-request-method':'GET'})).status,403)
  assert.equal((await preflight({'access-control-request-headers':'x-humanoit-approval'})).status,403)
  assert.equal((await send('/v1/approve',options,'OPTIONS')).status,404)
})

test('one-use approval binds a revocable token to exactly one editor',async t=>{
  const {send,pair,challenge,approve,probes}=await fixture(t)
  for(const invalid of [connect.replace(encodeURIComponent(editor),'null'),connect+'&nonce='+nonce,connect.replace(nonce,'invalid')])
    assert.equal((await send(invalid)).status,400)
  assert.equal((await send(connect,{'sec-fetch-dest':'iframe'})).status,403)
  const id=await challenge()
  assert.equal((await approve(id,editor)).status,403)
  const auth=await pair(id)
  assert.equal((await approve(id)).status,403)
  const hidden={paired:false,protocol:1,service:'humanoit-companion'}
  for(const headers of [{},{authorization:'Bearer fake'},{...auth,origin:preview}]){
    assert.deepEqual(await (await send('/v1/status',headers)).json(),hidden)
    assert.equal((await send('/api/humanoit/keys',headers)).status,401)
  }
  assert.equal(probes(),0)
  assert.deepEqual(await (await send('/v1/status',auth)).json(),{...hidden,paired:true,capabilities:{cloth:true}})
  assert.equal(probes(),1)
  assert.equal((await send('/v1/disconnect',auth,'POST')).status,204)
  assert.equal((await send('/api/humanoit/keys',auth)).status,401)
  assert.deepEqual(await (await send('/v1/status',auth)).json(),hidden)
})

test('only explicitly remembered connections survive restarts, bound to the approved origin until revoked',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'companion-grants-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const file=join(dir,'private','connections.json')
  const open=()=>fixture(t,undefined,file)
  const first=await open()
  assert.equal((await (await first.send('/v1/status')).json()).supportsRemember,true)
  for(const suffix of ['&remember=0','&remember=1&remember=1','&remember=1&extra=x'])
    assert.equal((await first.send(connect+suffix)).status,400)
  const temporary=await first.pair()
  await assert.rejects(readFile(file),{code:'ENOENT'})
  const remembered=await first.pair(await first.challenge(true))
  const another=await first.pair(await first.challenge(true))
  const stored=await readFile(file,'utf8')
  assert(!stored.includes(remembered.authorization.slice(7)))
  assert.deepEqual(Object.values(JSON.parse(stored)),[editor,editor])
  if(process.platform!=='win32')assert.equal((await stat(file)).mode&0o777,0o600)
  await first.close()
  const second=await open()
  const check=async(server,auth)=> (await server.send('/api/humanoit/keys',auth)).status
  assert.equal(await check(second,temporary),401)
  assert.equal(await check(second,{...remembered,origin:preview}),401)
  assert.equal(await check(second,remembered),200)
  assert.equal((await second.send('/v1/disconnect',remembered,'POST')).status,204)
  assert.equal(await check(second,remembered),401)
  assert.equal(await check(second,another),200)
  assert.equal((await second.send('/v1/session',another,'POST')).status,204)
  assert.equal(await check(second,another),200)
  await second.close()
  const third=await open()
  assert.equal(await check(third,remembered),401)
  assert.equal(await check(third,another),401)
})

test('remembered approvals do not have a time limit',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'companion-grants-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const grants=pairing(join(dir,'connections.json'))
  t.mock.timers.enable({apis:['Date'],now:1})
  const token=grants.approve(grants.begin(editor,true))
  t.mock.timers.tick(2*365*24*3_600_000)
  assert.equal(grants.authenticate(editor,'Bearer '+token),token)
})

test('status only probes the selected authorized feature',async t=>{
  const {send,pair,probes}=await fixture(t)
  const auth=await pair()
  for(const feature of ['cloth','garment','voice','keys','hair','lips','wizard','mcp','connection']){
    const route='/v1/status?feature='+feature
    assert.equal((await send(route,{'access-control-request-method':'GET'},'OPTIONS')).status,204)
    assert.equal((await (await send(route)).json()).paired,false)
    assert.deepEqual((await (await send(route,auth)).json()).capabilities,{[feature]:true})
  }
  for(const invalid of ['','secret','voice&feature=keys','voice&unused=true'])
    assert.equal((await send('/v1/status?feature='+invalid,auth)).status,404)
  assert.equal(probes(),9)
})

test('approval and session expiry, bounded pending requests and process reset',t=>{
  t.mock.timers.enable({apis:['Date'],now:1})
  const grants=pairing()
  const id=grants.begin(editor)
  for(let i=1;i<32;i++)assert.ok(grants.begin(editor))
  assert.equal(grants.begin(editor),undefined)
  t.mock.timers.tick(120_000)
  assert.equal(grants.approve(id),undefined)
  const auth=()=> 'Bearer '+grants.approve(grants.begin(editor))
  const session=auth()
  assert.ok(grants.authenticate(editor,session))
  t.mock.timers.tick(12*3_600_000)
  assert.equal(grants.authenticate(editor,session),undefined)
  const next=auth()
  grants.clear()
  assert.equal(grants.authenticate(editor,next),undefined)
})

test('only exact approved service routes are reachable and browser credentials are stripped',async t=>{
  const calls=[]
  const {send,pair,local}=await fixture(t,async(req,res)=>{
    const chunks=[]
    for await(const chunk of req)chunks.push(chunk)
    calls.push({url:req.url,body:Buffer.concat(chunks),headers:req.headers,raw:req.rawHeaders,distinct:req.headersDistinct})
    res.end('ok')
  })
  const auth=await pair()
  for(const path of ['/api/projects','/api/forma-hair','/api/forma-hair/status?x','/api/forma-hair/status/','/api/forma-lips/%68eight'])
    assert.equal((await send(path,auth)).status,404)
  assert.equal((await send('/api/voice/bake',auth)).status,405)
  assert.equal(calls.length,0)
  const body=Buffer.from([0,255,34,74,123])
  const res=await send('/api/voice/bake',{...auth,cookie:'private','x-extra':'private','content-type':'application/octet-stream'},'POST',body)
  assert.equal(res.status,200)
  assert.equal(res.headers.get('access-control-allow-origin'),editor)
  const [call]=calls
  assert.deepEqual(call.body,body)
  assert.equal(call.headers.origin,local)
  assert.equal(call.headers.host,new URL(local).host)
  assert.equal(call.headers['content-type'],'application/octet-stream')
  assert.doesNotMatch(JSON.stringify(call),/private|Bearer/i)
  for(const path of ['bake','nedo/metal','nedo/garment']){
    const headers={...auth,accept:'application/x-ndjson','cache-control':'no-cache','content-type':'application/json'}
    assert.equal((await send('/api/clothing/'+path,headers,'POST','{}')).status,200)
    assert.equal(calls.at(-1).headers.accept,headers.accept)
    assert.equal(calls.at(-1).headers['cache-control'],'no-cache')
  }
})

test('SAFE-Hair accepts only paired POSTs and exposes the result header to the editor',async t=>{
  const calls=[]
  const {send,pair}=await fixture(t,(req,res)=>{
    calls.push([req.url,req.headers['x-forma'],req.headers.authorization])
    if(req.url.endsWith('/safe-poll'))res.setHeader('X-Hair-Edge','256')
    res.end()
  })
  const auth=await pair()
  for(const path of ['/api/forma-hair/safe-setup','/api/forma-hair/safe-start','/api/forma-hair/safe-poll']){
    const options={'access-control-request-method':'POST','access-control-request-headers':'authorization, x-forma, content-type'}
    assert.equal((await send(path,options,'OPTIONS')).status,204)
    assert.equal((await send(path,{},'POST')).status,401)
    assert.equal((await send(path,{...auth,origin:preview},'POST')).status,401)
    assert.equal((await send(path,auth)).status,405)
    assert.equal((await send(path+'?task=123',auth,'POST')).status,404)
    const res=await send(path,{...auth,'x-forma':'hair'},'POST')
    assert.equal(res.status,200)
    assert.deepEqual(calls.splice(0),[[path,'hair',undefined]])
    if(path.endsWith('/safe-poll')){
      assert.equal(res.headers.get('access-control-expose-headers'),'X-Hair-Edge')
      assert.equal(res.headers.get('x-hair-edge'),'256')
    }
  }
})

test('streams progress before completion, propagates cancellation and hides internal errors',async t=>{
  let closed
  const {send,pair}=await fixture(t,(req,res)=>{
    if(req.url==='/api/humanoit/keys')throw Error('private')
    closed=once(res,'close')
    res.write('{"progress":0}\n')
  })
  const auth=await pair()
  const error=await send('/api/humanoit/keys',auth)
  assert.equal(error.status,500)
  assert.doesNotMatch(await error.text(),/private/)
  const res=await send('/api/clothing/bake',auth,'POST','{}')
  const reader=res.body.getReader()
  assert.equal(Buffer.from((await reader.read()).value).toString(),'{"progress":0}\n')
  await reader.cancel()
  await closed
})

test('caps simultaneous jobs and still accepts disconnect while saturated',async t=>{
  const {send,pair}=await fixture(t,(_,res)=>res.write('{"progress":0}\n'))
  const auth=await pair()
  const start=()=>send('/api/clothing/bake',auth,'POST','{}')
  const active=await Promise.all(Array.from({length:8},start))
  assert.ok(active.every(response=>response.ok))
  assert.equal((await start()).status,429)
  assert.equal((await send('/v1/disconnect',auth,'POST')).status,204)
  assert.equal((await start()).status,401)
  await Promise.all(active.map(response=>response.body.cancel()))
})

test('the package catalog requires a grant and accepts no arbitrary path or install payload',async t=>{
  const {modelRoute,packageBase,models}=await import('../../services/package-catalog.mjs')
  const {send,pair}=await fixture(t)
  assert.equal((await send(packageBase)).status,401)
  const grant=await pair()
  assert.equal((await send(packageBase,grant)).status,200)
  assert.equal((await send(packageBase+'/file/other.txt',grant)).status,404)
  assert.equal((await send(packageBase+'?folder=home',grant)).status,404)
  const options={...grant,'X-Humanoit':models.face.revision}
  assert.equal((await send(modelRoute('face'),options,'POST','custom destination')).status,400)
  assert.equal((await send(modelRoute('face'),options,'POST')).status,200)
})

test('New Human requests use exact paired POST routes and strip browser tokens',async t=>{
  const calls=[]
  const {send,pair}=await fixture(t,(req,res)=>{
    calls.push([req.url,req.headers['x-humanoit'],req.headers.authorization])
    res.end()
  })
  const auth=await pair()
  for(const operation of ['generate','scan','poll']){
    const path='/api/humanoit/wizard/'+operation
    const options={'access-control-request-method':'POST','access-control-request-headers':'authorization, x-humanoit, content-type'}
    assert.equal((await send(path,options,'OPTIONS')).status,204)
    assert.equal((await send(path,{},'POST')).status,401)
    assert.equal((await send(path,{...auth,origin:preview},'POST')).status,401)
    assert.equal((await send(path,auth)).status,405)
    assert.equal((await send(path+'?task=123',auth,'POST')).status,404)
    assert.equal((await send(path,{...auth,'x-humanoit':'wizard'},'POST')).status,200)
    assert.deepEqual(calls.splice(0),[[path,'wizard',undefined]])
  }
  assert.equal((await send('/api/humanoit/wizard/template',auth)).status,404)
})
