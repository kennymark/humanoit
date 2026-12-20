// Register the Humanoit MCP server with every editor/agent found on this
// computer, once. Clients launch `node <server.mjs>` with no arguments:
// the pairing saved on this machine is shared, so no per-client code or
// profile is ever needed again. Existing entries for other servers are
// preserved; only the `humanoit` entry is written.
import {execFile} from 'node:child_process'
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'

const serverEntry={command:process.execPath,args:[fileURLToPath(new URL('./server.mjs',import.meta.url))]}

function jsonClients(home,platform,env){
  const appData=platform==='win32'?join(env.APPDATA||join(home,'AppData','Roaming')):null
  const support=platform==='darwin'?join(home,'Library','Application Support'):
    platform==='win32'?appData:join(env.XDG_CONFIG_HOME||join(home,'.config'))
  const clients=[
    {name:'Claude Code',file:join(home,'.claude.json'),key:'mcpServers',present:()=>existsSync(join(home,'.claude'))||existsSync(join(home,'.claude.json'))},
    {name:'Cursor',file:join(home,'.cursor','mcp.json'),key:'mcpServers',present:()=>existsSync(join(home,'.cursor'))},
    {name:'Windsurf',file:join(home,'.codeium','windsurf','mcp_config.json'),key:'mcpServers',present:()=>existsSync(join(home,'.codeium'))},
    {name:'VS Code',file:join(support,'Code','User','mcp.json'),key:'servers',present:()=>existsSync(join(support,'Code','User'))},
    {name:'VS Code Insiders',file:join(support,'Code - Insiders','User','mcp.json'),key:'servers',present:()=>existsSync(join(support,'Code - Insiders','User'))},
  ]
  if(platform==='darwin'||platform==='win32')
    clients.push({name:'Claude Desktop',file:join(support,'Claude','claude_desktop_config.json'),key:'mcpServers',
      present:()=>existsSync(join(support,'Claude'))})
  return clients
}

function mergeJson(file,key,entry){
  let data={}
  try{data=JSON.parse(readFileSync(file,'utf8'))}catch{}
  if(!data||typeof data!=='object'||Array.isArray(data))data={}
  if(!data[key]||typeof data[key]!=='object'||Array.isArray(data[key]))data[key]={}
  const changed=JSON.stringify(data[key].humanoit)!==JSON.stringify(entry)
  data[key].humanoit=entry
  mkdirSync(dirname(file),{recursive:true})
  const tmp=file+'.humanoit-tmp'
  writeFileSync(tmp,JSON.stringify(data,null,2)+'\n',{mode:0o600})
  renameSync(tmp,file)
  return changed
}

const tomlString=value=>'"'+String(value).replaceAll('\\','\\\\').replaceAll('"','\\"')+'"'
function mergeToml(file,entry){
  const section='[mcp_servers.humanoit]\ncommand = '+tomlString(entry.command)+
    '\nargs = ['+entry.args.map(tomlString).join(', ')+']\n'
  let text=''
  try{text=readFileSync(file,'utf8')}catch{}
  const pattern=/^\[mcp_servers\.humanoit\][^\n]*\n(?:(?!^\[)[^\n]*\n?)*/m
  const next=pattern.test(text)?text.replace(pattern,section):text.replace(/\s*$/,'')+'\n'+section
  if(next===text)return false
  mkdirSync(dirname(file),{recursive:true})
  const tmp=file+'.humanoit-tmp'
  writeFileSync(tmp,next,{mode:0o600})
  renameSync(tmp,file)
  return true
}

function defaultRun(file,args){
  return new Promise((resolve,reject)=>execFile(file,args,{timeout:30000},(error,stdout,stderr)=>{
    if(!error)return resolve(stdout)
    const wrapped=Error((stderr||stdout||error.message).trim())
    wrapped.code=error.code
    reject(wrapped)
  }))
}

export async function installClients({home=homedir(),platform=process.platform,env=process.env,
    entry=serverEntry,all=false,run=defaultRun}={}){
  const results=[]
  for(const client of jsonClients(home,platform,env)){
    if(!all&&!client.present()){results.push({name:client.name,status:'skipped'});continue}
    try{
      const changed=mergeJson(client.file,client.key,entry)
      results.push({name:client.name,status:changed?'installed':'current',file:client.file})
    }catch(error){results.push({name:client.name,status:'error',error:error.message})}
  }
  const codex=join(home,'.codex','config.toml')
  if(!all&&!existsSync(join(home,'.codex'))){results.push({name:'Codex',status:'skipped'})}
  else{
    try{
      const changed=mergeToml(codex,entry)
      results.push({name:'Codex',status:changed?'installed':'current',file:codex})
    }catch(error){results.push({name:'Codex',status:'error',error:error.message})}
  }
  const muse=join(home,'.local','bin','muse')
  const museBin=existsSync(muse)?muse:'muse'
  try{
    const wanted=JSON.stringify(entry)
    let current=false
    try{
      const parsed=JSON.parse(await run(museBin,['mcp','list','--user','--json']))
      const server=parsed.servers?.find(item=>item.name==='humanoit')||parsed.server||parsed
      current=server?.command===entry.command&&JSON.stringify(server?.args)===JSON.stringify(entry.args)
    }catch{}
    if(current)results.push({name:'Muse',status:'current'})
    else{
      // add-json refuses to replace; remove a stale Humanoit entry first.
      await run(museBin,['mcp','remove','humanoit','--user']).catch(()=>{})
      await run(museBin,['mcp','add-json','humanoit',wanted,'--user'])
      results.push({name:'Muse',status:'installed'})
    }
  }catch(error){
    results.push({name:'Muse',status:error.code==='ENOENT'?'skipped':'error',...error.code==='ENOENT'?{}:{error:error.message}})
  }
  return results
}

const invoked=process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]
if(invoked){
  const all=process.argv.includes('--all')
  const results=await installClients({all})
  for(const result of results)
    console.log(result.name+': '+result.status+(result.file?' ('+result.file+')':result.error?' — '+result.error:''))
  if(results.some(result=>result.status==='error'))process.exitCode=1
}
