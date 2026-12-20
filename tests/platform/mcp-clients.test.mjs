import assert from 'node:assert/strict'
import {mkdtemp,readFile,rm} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {allowedOrigins} from '../../mcp/bridge.mjs'
import {installClients} from '../../mcp/install-clients.mjs'
import {pairedEditor} from '../../mcp/paired-editor.mjs'

test('the bridge accepts known loopback editor origins with no configured origin',()=>{
  const origins=allowedOrigins()
  assert.ok(origins.includes('http://127.0.0.1:5848'))
  assert.ok(origins.includes('http://localhost:5850'))
  assert.throws(()=>allowedOrigins('http://example.org'))
  assert.deepEqual(allowedOrigins('https://studio.example.org'),['https://studio.example.org'])
})

test('one pairing record is shared by every client and loopback origin',async t=>{
  const home=await mkdtemp(join(tmpdir(),'humanoit-shared-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const key='3'.repeat(64)
  pairedEditor('http://127.0.0.1:5848',home).save(5867,key)
  assert.deepEqual(pairedEditor(undefined,home).load(),{port:5867,key})
  assert.deepEqual(pairedEditor('http://localhost:5872',home).load(),{port:5867,key})
})

test('ensure creates one shared local key and then keeps returning it',async t=>{
  const home=await mkdtemp(join(tmpdir(),'humanoit-ensure-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const first=pairedEditor(undefined,home).ensure(5867)
  assert.match(first.key,/^[0-9a-f]{64}$/)
  assert.equal(first.port,5867)
  assert.deepEqual(pairedEditor('http://127.0.0.1:5848',home).ensure(15867),{port:15867,key:first.key})
  assert.deepEqual(pairedEditor(undefined,home).load(),{port:15867,key:first.key})
})

test('install registers every detected client without touching other servers',async t=>{
  const home=await mkdtemp(join(tmpdir(),'humanoit-clients-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const {mkdir,writeFile}=await import('node:fs/promises')
  await mkdir(join(home,'.cursor'),{recursive:true})
  await writeFile(join(home,'.cursor','mcp.json'),JSON.stringify({mcpServers:{other:{command:'x'}}}))
  await mkdir(join(home,'.codex'),{recursive:true})
  await writeFile(join(home,'.codex','config.toml'),'model = "gpt-x"\n')
  await mkdir(join(home,'Library','Application Support','Code','User'),{recursive:true})
  const calls=[]
  const results=await installClients({home,platform:'darwin',env:{},
    entry:{command:'/usr/bin/node',args:['/repo/mcp/server.mjs']},
    run:async(file,args)=>{calls.push([file,args]);return ''}})
  const byName=Object.fromEntries(results.map(result=>[result.name,result.status]))
  assert.equal(byName.Cursor,'installed')
  assert.equal(byName.Codex,'installed')
  assert.equal(byName['VS Code'],'installed')
  assert.equal(byName.Windsurf,'skipped')
  const cursor=JSON.parse(await readFile(join(home,'.cursor','mcp.json'),'utf8'))
  assert.deepEqual(cursor.mcpServers.other,{command:'x'})
  assert.deepEqual(cursor.mcpServers.humanoit,{command:'/usr/bin/node',args:['/repo/mcp/server.mjs']})
  const vscode=JSON.parse(await readFile(join(home,'Library','Application Support','Code','User','mcp.json'),'utf8'))
  assert.deepEqual(vscode.servers.humanoit.args,['/repo/mcp/server.mjs'])
  const codex=await readFile(join(home,'.codex','config.toml'),'utf8')
  assert.match(codex,/model = "gpt-x"/)
  assert.match(codex,/\[mcp_servers\.humanoit\]\ncommand = "\/usr\/bin\/node"\nargs = \["\/repo\/mcp\/server\.mjs"\]/)
  assert.ok(calls.some(([,args])=>args[1]==='add-json'))
  // Idempotent: a second run reports current and writes nothing new.
  const again=await installClients({home,platform:'darwin',env:{},
    entry:{command:'/usr/bin/node',args:['/repo/mcp/server.mjs']},
    run:async(file,args)=>args[1]==='get'?'{"command":"/usr/bin/node","args":["/repo/mcp/server.mjs"]}':''})
  assert.equal(again.find(result=>result.name==='Cursor').status,'current')
  assert.equal(again.find(result=>result.name==='Codex').status,'current')
  assert.equal((await readFile(join(home,'.codex','config.toml'),'utf8')).match(/mcp_servers\.humanoit/g).length,1)
  assert.ok(existsSync(join(home,'.cursor','mcp.json')))
})
