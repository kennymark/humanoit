// A stdio host may recycle its process between tool calls. Keep the next
// challenge key in the local user's app data, separate from projects and
// provider keys. The one-time code is never written here.
//
// One pairing per editor origin, shared by every MCP client. The client
// name and server path used to be part of the record ID, so switching
// from Claude Code to Cursor (or any other agent) looked unpaired and
// forced a fresh copy-paste pairing. Loopback origins canonicalize
// together: the same editor on another local port keeps the pairing.
import {createHash,randomBytes,randomUUID} from 'node:crypto'
import {mkdirSync,readdirSync,readFileSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {mcpPorts} from '../companion/ports.mjs'

function directory(){
  if(process.platform==='darwin')return join(homedir(),'Library','Application Support','Humanoit','MCP')
  if(process.platform==='win32')return join(process.env.LOCALAPPDATA||join(homedir(),'AppData','Local'),'Humanoit','MCP')
  return join(process.env.XDG_CONFIG_HOME||join(homedir(),'.config'),'humanoit','mcp')
}

export function originKey(origin){
  let canonical='loopback'
  if(origin){
    try{
      const url=new URL(origin)
      if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname))canonical=url.origin
    }catch{canonical=String(origin)}
  }
  return createHash('sha256').update(canonical).digest('hex')
}

function valid(record){
  return !!record&&mcpPorts.includes(record.port)&&typeof record.key==='string'&&/^[0-9a-f]{64}$/.test(record.key)
}

export function pairedEditor(origin,dir=directory()){
  const file=join(dir,originKey(origin)+'.json')
  function load(adoptPort){
    try{
      const record=JSON.parse(readFileSync(file,'utf8'))
      if(valid(record))return record
    }catch{}
    // Adopt a pre-sharing record (keyed by server path, origin and client
    // name) so the first shared launch reconnects without a new code.
    // The editor handshake still verifies the key before trusting it.
    try{
      const candidates=readdirSync(dir)
        .filter(name=>/^[0-9a-f]{64}\.json$/.test(name)&&join(dir,name)!==file)
        .map(name=>({path:join(dir,name)}))
        .map(({path})=>{
          try{const record=JSON.parse(readFileSync(path,'utf8'));return valid(record)?{record,mtime:statSync(path).mtimeMs}:null}catch{return null}
        }).filter(Boolean).sort((a,b)=>b.mtime-a.mtime)
      if(candidates.length){
        const {port,key}=candidates[0].record
        // Adoption keeps the key; ensure() may move it to the port the
        // editor just chose, which the legacy owner may still occupy.
        const adopted={port:adoptPort??port,key}
        save(adopted.port,key)
        return adopted
      }
    }catch{}
  }
  function save(port,key){
    if(!valid({port,key}))return false
    const tmp=join(dir,randomUUID()+'.tmp')
    try{
      mkdirSync(dir,{recursive:true,mode:0o700})
      writeFileSync(tmp,JSON.stringify({port,key}),{flag:'wx',mode:0o600,flush:true})
      renameSync(tmp,file)
      return true
    }catch{
      // In-memory reconnection continues to work on a read-only host.
      try{rmSync(tmp,{force:true})}catch{}
      return false
    }
  }
  function revoke(key){
    try{if(load()?.key===key)rmSync(file,{force:true})}catch{}
  }
  // No-login pairing: the first local process (MCP server or Companion)
  // creates the shared key; every later local launch reuses it. The
  // editor fetches the same key through Companion. Disable MCP in the
  // editor revokes it (revoke above), and the next enable creates a new one.
  function ensure(port=mcpPorts[0]){
    const existing=load(port)
    if(existing){
      // Follow the port the editor just chose (probed free a moment ago);
      // a stale record may point at a port another process now owns.
      if(existing.port!==port&&save(port,existing.key))return {port,key:existing.key}
      return existing
    }
    const key=randomBytes(32).toString('hex')
    return save(port,key)?load()||{port,key}:load()
  }
  return {load,save,revoke,ensure}
}
