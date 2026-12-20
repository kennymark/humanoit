import {readFile} from 'node:fs/promises'
import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js'
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js'
import {commands,pairInput,state} from '../src/automation/protocol.js'
import {hairBrief} from '../src/automation/hair-guidance.js'
import {createBridge} from './bridge.mjs'
import {pairedEditor} from './paired-editor.mjs'

// The editor origin is optional: with no argument the bridge accepts any
// known loopback editor origin and the pairing is shared by all clients.
// A legacy --profile=<uuid> argument is accepted and ignored.
const originArg=process.argv.slice(2).find(arg=>!arg.startsWith('--'))
const bridge=createBridge(originArg)
const guide=await readFile(new URL('./SKILL.md',import.meta.url),'utf8')
const {version}=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
const server=new McpServer({name:'humanoit',version},{instructions:guide})
// One saved pairing per editor, shared across MCP clients: whichever
// assistant launches this server first restores the same local record.
server.server.oninitialized=()=>{
  bridge.restore(pairedEditor(originArg))?.catch(()=>{})
}
server.registerPrompt('hair',{description:'Fit an editable hairstyle from approved views'},()=>({
  messages:[{role:'user',content:{type:'text',text:hairBrief}}]
}))
server.registerResource('hair','humanoit://hair',{mimeType:'text/markdown'},async uri=>({
  contents:[{uri:uri.href,mimeType:'text/markdown',text:await readFile(new URL('../skills/humanoit-hair/references/photo.md',import.meta.url),'utf8')}]
}))
server.registerResource('guide','humanoit://guide',{mimeType:'text/markdown'},async uri=>({
  contents:[{uri:uri.href,mimeType:'text/markdown',text:guide}]
}))
// Use the guides shipped with this editor, including in an offline Companion.
for(const [name,path] of Object.entries({
  clothing:'humanoit-clothing/SKILL.md','clothing-materials':'humanoit-clothing/references/materials.md',
  wizard:'humanoit-wizard/SKILL.md',fitting:'humanoit-fitting/SKILL.md',face:'humanoit-face/SKILL.md',
  stylization:'humanoit-stylization/SKILL.md',anime:'humanoit-anime/SKILL.md',
  tripo:'humanoit-tripo/SKILL.md',smoothing:'humanoit-smoothing/SKILL.md',
  'first-pass':'humanoit-fitting/references/first-pass.md',portrait:'humanoit-face/references/style.md'
})){
  server.registerResource(name,'humanoit://'+name,{mimeType:'text/markdown'},async uri=>({
    contents:[{uri:uri.href,mimeType:'text/markdown',text:await readFile(new URL('../skills/'+path,import.meta.url),'utf8')}]
  }))
}
server.registerPrompt('humanoit',{description:'How to work with a paired editor'},()=>({
  messages:[{role:'user',content:{type:'text',text:guide}}]
}))

function register(name,config,run){
  server.registerTool(name,config,async(input,{signal,_meta,sendNotification})=>{
    if(process.env.HUMANOIT_MCP_DEBUG==='1')console.error('[humanoit]',name)
    try{
      const progressToken=_meta?.progressToken
      let progress=0
      const notify=message=>{
        if(progressToken!==undefined&&!signal.aborted)
          sendNotification({method:'notifications/progress',params:{progressToken,progress:++progress,message}}).catch(()=>{})
      }
      const {image,...result}=await run(input,signal,notify)
      const content=[{type:'text',text:JSON.stringify(result)}]
      if(image)content.push({type:'image',...image})
      return {content,structuredContent:result}
    }catch(e){return {isError:true,content:[{type:'text',text:e.message}]}}
  })
}
register('humanoit_pair',{description:'Pair this MCP client with one enabled Humanoit tab using its short-lived code.',inputSchema:pairInput},
  async({code,port},signal)=>{
    await bridge.pair(code,signal,port)
    return {connected:true,...(bridge.sessionOnly&&{
      warning:'The local MCP server could not save this pairing. Keep this process running and check that Humanoit can write to its application data folder.'
    })}
  })
for(const [name,{description,inputSchema,outputSchema=state,readOnly=false}] of Object.entries(commands)){
  // Return image bytes once as native MCP image content, separate from metadata.
  const schema=outputSchema.shape?.image?outputSchema.omit({image:true}):outputSchema
  const annotations={
    readOnlyHint:readOnly,
    destructiveHint:['humanoit_save_project','humanoit_remove_garment','humanoit_wizard_update'].includes(name),
    openWorldHint:name==='humanoit_wizard_update'
  }
  register(name,{description,inputSchema,outputSchema:schema,annotations},
    (args,signal,notify)=>bridge.call(name,args,signal,notify))
}
process.stdin.once('end',()=>bridge.close())
server.server.onclose=()=>bridge.close()
await server.connect(new StdioServerTransport())
