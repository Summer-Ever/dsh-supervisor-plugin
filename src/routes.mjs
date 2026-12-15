import {recordIssue,recentIssues,marker} from './debug.mjs'
import * as db from './store.mjs'
import {DEFAULT_LIMITS} from './budget.mjs'

// 模型选择不设白名单、授权或目录校验：宿主公布的全部模型都可选、可保存、可启用。
const caps = ['max_tokens','max_steps','max_minutes']
export class RouteError extends Error {
  constructor(code,message){super(message);this.name='RouteError';this.code=code;this.ok=false}
}
export const fail=(code,message)=>new RouteError(code,message)
export const asFailure=e=>({ok:false,code:e?.code??'internal',message:String(e?.message??e)})
const same = (a,b) => a?.provider === b.provider && a?.model === b.model
const current = agent => agent.model?.current?.() ?? agent.options ?? {}
const service = (ctx,agent,key) => agent.ctx?.get?.(key) ?? ctx.get?.(key) ?? ctx[key]
const modelKey = (provider,model) => `${provider}\0${model}`
function currentModel(agent){
  const c=current(agent)||{}
  return {
    provider:typeof c.provider==='string'?c.provider:'',
    model:typeof c.model==='string'?c.model:'',
    reasoning_effort:typeof c.reasoning_effort==='string'?c.reasoning_effort:(typeof c.reasoningEffort==='string'?c.reasoningEffort:''),
  }
}
function fallbackModels(agent){
  const c=currentModel(agent)
  return c.provider&&c.model?[{provider:c.provider,model:c.model,efforts:[],child:true,current:true}]:[]
}
export function modeState(id, cfg=db.loadSessionConfig(id)) {
  const row=db.loadRegistry().sessions[id]
  const globalEnabled=!!db.loadSettings().enabled, sessionEnabled=cfg.enabled!==false
  const enabled=!!row?.supervisor && row.enabled!==false && globalEnabled && sessionEnabled
  return {enabled,globalEnabled,sessionEnabled,registered:!!row?.supervisor && row.enabled!==false,activeMode:enabled ? cfg.routing?.mode ?? null : null}
}

const MODE_NAMES = ['economy', 'balanced', 'engineering', 'custom']
const validMode = item => item?.routes && MODE_NAMES.includes(item.mode)
// 全局预设（settings.json）：任何会话都看得到；读取失败不得让面板整体报错。
function globalModes() {
  try { return db.loadSettings().routingModes ?? {} } catch { return {} }
}
// 自定义路由（id 以 custom_ 开头）是全局的：汇总全局与会话局部所有预设里的 custom_* 条目，按 id 去重。
const isCustomRoute = r => typeof r?.id === 'string' && r.id.startsWith('custom_')
function customRoutes(cfg) {
  const out = new Map()
  for (const item of [...Object.values(globalModes()), ...Object.values(cfg?.routingModes ?? {}), cfg?.routingDraft, cfg?.routing]) {
    if (!validMode(item)) continue
    for (const r of item.routes) if (isCustomRoute(r) && !out.has(r.id)) out.set(r.id, r)
  }
  return [...out.values()]
}
// 只补缺失的路由 id：预设/草稿已有的同 id 条目一律不动，内置路由行为不变。
function withCustomRoutes(item, customs) {
  if (!item || !Array.isArray(item.routes) || !customs?.length) return item
  const have = new Set(item.routes.map(r => r?.id))
  const extra = customs.filter(r => !have.has(r.id))
  return extra.length ? { ...item, routes: [...item.routes, ...extra] } : item
}
// 会话内保存的预设覆盖同名的全局预设；全局预设作为新会话的基线。
// 同名预设按路由 id 合并：会话局部没有的全局路由 id 必须保留；自定义路由再并入每一个预设。
function savedModes(cfg, current = cfg.routingDraft) {
  const pick = src => Object.fromEntries(Object.entries(src ?? {}).filter(([key, item]) => validMode(item) && key === item.mode))
  const global = pick(globalModes()), local = pick(cfg.routingModes)
  const modes = {}
  for (const key of new Set([...Object.keys(global), ...Object.keys(local)])) {
    const base = local[key] ?? global[key]
    const g = global[key]
    // 全局独有的路由 id（会话局部预设里没有的）补回，局部同名路由仍以局部为准。
    const have = new Set(base.routes.map(r => r?.id))
    const extra = g ? g.routes.filter(r => r?.id && !have.has(r.id)) : []
    modes[key] = extra.length ? { ...base, routes: [...base.routes, ...extra] } : base
  }
  // Active routing can predate a saved edit of the same preset. Only backfill legacy sessions.
  for (const item of [current, cfg.routing]) if (validMode(item)) modes[item.mode] ??= item
  const customs = customRoutes(cfg)
  for (const key of Object.keys(modes)) modes[key] = withCustomRoutes(modes[key], customs)
  return modes
}
// 保存/启用同时写入全局设置，让其它会话（含之后新建的会话）直接沿用这套预设。
// updateSettings 走 mutateJson（异步），必须 await，否则写入会落到后续事件循环里被提前读到的旧值掩盖。
async function persistGlobalMode(id, draft) {
  try { await db.saveGlobalRoutingModes({ [draft.mode]: draft }) }
  catch (e) { recordIssue(id, 'globalPresets.save', e, 'GLOBAL_PRESET_SAVE_FAILED'); return false }
  return true
}
function saveDraft(cfg, draft) {
  return {...cfg, routingDraft:draft, routingModes:{...savedModes(cfg), [draft.mode]:draft}}
}
// 只补空缺：全局已有同名预设时一律不动，避免旧会话的陈旧预设盖掉别处新存的全局预设。
async function backfillGlobalModes(id, cfg) {
  const global = globalModes()
  const missing = Object.fromEntries(Object.entries(cfg.routingModes ?? {})
    .filter(([key, item]) => validMode(item) && key === item.mode && !global[key]))
  if (!Object.keys(missing).length) return false
  try { await db.saveGlobalRoutingModes(missing) }
  catch (e) { recordIssue(id, 'globalPresets.backfill', e, 'GLOBAL_PRESET_BACKFILL_FAILED'); return false }
  return true
}

export function cleanConfig(config) {
  if(config?.version!==1 || !['economy','balanced','engineering','custom'].includes(config.mode) || !Array.isArray(config.routes) || config.routes.length>64) throw Error('需要版本 1 的主管配置，最多 64 条路由')
  const seen=new Set()
  const routes=config.routes.map(r=>{
    if(typeof r?.id!=='string'|| !/^[a-z][a-z0-9_-]{0,47}$/.test(r.id)||seen.has(r.id)) throw Error('路由标识重复或格式不合法')
    seen.add(r.id)
    if(typeof r.enabled!=='boolean') throw Error(`${r.id} 缺少开关`)
    const out={id:r.id,enabled:r.enabled}
    for(const k of ['description','provider','model','reasoning_effort']) {
      const s=r[k]??''
      if(typeof s!=='string'||s.length>256||/[\x00-\x1f]/.test(s)) throw Error(`${r.id} 的 ${k} 无效`)
      out[k]=s.trim()
    }
    for(const k of caps){if(!Number.isSafeInteger(r[k])||r[k]<1) throw Error(`${r.id} 的 ${k} 须为正整数`);out[k]=r[k]}
    return out
  })
  for(const id of ['supervisor','default']) if(!routes.some(r=>r.id===id&&r.enabled)) throw Error(`必须启用 ${id} 路由`)
  return {version:1,mode:config.mode,routes}
}

// 直接返回宿主 llm 服务公布的全部模型；任何模型都不因白名单/授权状态被过滤。
async function catalog(ctx,agent,only) {
  const fallback=fallbackModels(agent)
  const baseState={hasSession:!!agent?.session,hasService:!!service(ctx,agent,'sessionProjections'),path:'all',enabled:true,allowedCount:0,probes:[],error:null,hasSelectionService:!!service(ctx,agent,'subagentModelSelection')}
  const llm=service(ctx,agent,'llm')
  if(!llm){
    recordIssue(agent.session.id,'catalog.service',null,'NO_LLM')
    const models=fallback
    return {models,childSelection:true,selectionState:{...baseState,allowedCount:models.length},hint:'',warnings:[],listErrors:[{provider:'*',message:'无法读取宿主模型服务'}]}
  }
  const providers=llm.listProviders().filter(p=>!only||p.id===only)
  const listErrors=[]
  const lists=await Promise.all(providers.map(async p=>{
    try{return await Promise.all((await llm.listModels(p.id)).map(async m=>{
      let efforts=[]
      try{const info=await llm.resolveModelInfo(p.id,m.id);efforts=(info?.reasoning?.efforts??[]).map(e=>e.id)}catch(e){efforts=[]}
      return {provider:p.id,model:m.id,efforts,child:true}
    }))}
    catch(e){recordIssue(agent.session.id,'catalog.listModels',e,'PROVIDER_FAILED');listErrors.push({provider:p.id,message:String(e?.message||e)});return []}
  }))
  const models=lists.flat()
  // 原生目录暂时不可用时至少返回父会话当前模型，避免面板把“读取失败”误报成“没有可用模型”。
  if(fallback.length && !models.some(m=>modelKey(m.provider,m.model)===modelKey(fallback[0].provider,fallback[0].model))) models.push(fallback[0])
  return {models,childSelection:true,selectionState:{...baseState,allowedCount:models.length},hint:'',warnings:[],listErrors}
}

// 保存/启用时只修正“当前不可用”的路由：优先替换为主管父会话正在使用的模型；父模型也不可用时取目录首个模型。
function repairUnavailableModels(config, agent, models) {
  const parent=currentModel(agent)
  const byKey=new Map(models.map(m=>[modelKey(m.provider,m.model),m]))
  let fallback=parent.provider&&parent.model&&byKey.has(modelKey(parent.provider,parent.model))
    ? {provider:parent.provider,model:parent.model}
    : (models[0]?{provider:models[0].provider,model:models[0].model}:null)
  if(!fallback) return {config,repaired:[]}
  const repaired=[]
  const routes=config.routes.map(r=>{
    const next={...r}
    const from=modelKey(r.provider,r.model)
    if(!byKey.has(from)){
      next.provider=fallback.provider; next.model=fallback.model; next.reasoning_effort=''
      repaired.push({id:r.id,from:from.replace('\0','/'),to:`${fallback.provider}/${fallback.model}`})
    }
    const entry=byKey.get(modelKey(next.provider,next.model))
    if(next.reasoning_effort && entry && Array.isArray(entry.efforts) && !entry.efforts.includes(next.reasoning_effort)) next.reasoning_effort=''
    return next
  })
  return {config:{...config,routes},repaired}
}
// 兼容旧导入：模型校验/降级/授权策略均已取消，保留空实现仅防旧调用方报错。
export function effortWarnings(){ return [] }
export function checkModels(){ return [] }
export function resetPolicyHandle(){}
export function routeHint(cfg){
  if(!cfg.routing) return ''
  return '单次及批量派工只传 route，不指定模型。简单查找、整理优先 research，未分类用 default。路由与单次上限由用户配置。\n'+cfg.routing.routes.filter(r=>r.enabled&&r.id!=='supervisor').map(r=>r.id+' '+r.description.slice(0,60)).join(' | ')
}
export async function resolveRoute(ctx,agent,args,cfg){
  const id=agent.session.id, route=args.route??'default'
  if(!modeState(id,cfg).enabled) throw Error('主管模式已关闭')
  const r=cfg.routing.routes.find(r=>r.id===route&&r.enabled&&r.id!=='supervisor')
  if(!r) throw Error(`路由 ${route} 未配置或已禁用`)
  const latest=db.loadSessionConfig(id)
  if(!modeState(id,latest).enabled||JSON.stringify(latest.routing)!==JSON.stringify(cfg.routing)) throw Error('派工配置已变化，请重新确认')
  // 路由已保存的模型项优先：单次参数覆盖一律忽略并明示（不静默）；路由未保存（空串）时仍允许显式指定。
  // 覆盖与预算钳制都写日志（ctx.logger.warn + recordIssue），并通过 out.route_notice 交给派工返回结果。
  const notices=[]
  const note=(stage,code,message)=>{
    notices.push(message)
    ctx?.logger?.warn?.(`[supervisor] ${id} ${route}: ${message}`)
    recordIssue(id,stage,null,code)
  }
  const pick=(key,arg)=>{
    const saved=typeof r[key]==='string'?r[key].trim():''
    const requested=typeof arg==='string'?arg.trim():''
    if(!saved) return requested
    if(requested&&requested!==saved) note('route.override','MODEL_OVERRIDE_IGNORED',`覆盖被忽略：${key} 请求 ${requested}，实际使用路由模型 ${saved}`)
    return saved
  }
  const out={...args,route,provider:pick('provider',args.provider),model:pick('model',args.model),reasoning_effort:pick('reasoning_effort',args.reasoning_effort)}
  for(const k of caps){
    // 路由未配置合法上限（历史配置）时回落到保守默认，绝不出现无上限预算。
    const cap=Number.isSafeInteger(r[k])&&r[k]>=1?r[k]:DEFAULT_LIMITS[k.replace('max_','')]
    const requested=args[k]
    if(requested!=null){
      if(!Number.isSafeInteger(requested)||requested<1) throw Error(`预算 ${k} 必须是正整数`)
      if(requested>cap) note('route.clamp','BUDGET_CLAMPED',`预算被钳制：${k} 请求 ${requested}，实际使用路由上限 ${cap}`)
    }
    out[k]=Math.min(requested??cap,cap)
  }
  if(notices.length) out.route_notice=notices
  return out
}
// ---- 自定义指派（supervisor_dispatch_custom）----
// 只在自定义指派里放开模型覆盖：不调用 resolveRoute / pick()，显式 provider/model/reasoning_effort 原样透传给宿主激活。
// 插件不做任何自动回退、候选链或失败后自动重派；预算钳制沿用普通派工同一套逻辑（上限取启用的 default 路由，缺失回落保守默认）。
const CUSTOM_TEXT_LIMIT = 256
function customField(key, value, required = false) {
  if (value == null || value === '') {
    if (required) throw Error(`自定义指派必须显式给出 ${key}`)
    return ''
  }
  if (typeof value !== 'string') throw Error(`自定义指派 ${key} 必须是字符串`)
  const text = value.trim()
  if (!text) {
    if (required) throw Error(`自定义指派必须显式给出 ${key}`)
    return ''
  }
  if (text.length > CUSTOM_TEXT_LIMIT) throw Error(`自定义指派 ${key} 超过 ${CUSTOM_TEXT_LIMIT} 字符`)
  if (/[\u0000-\u001f\u007f]/.test(text)) throw Error(`自定义指派 ${key} 不得包含控制字符`)
  return text
}
export function resolveCustomDispatch(ctx, agent, args, cfg) {
  const id = agent?.session?.id
  if (args.route != null) throw Error('自定义指派不接受 route 参数：它不经过路由解析；需要走路由请用 supervisor_dispatch')
  const notices = []
  const note = (stage, code, message) => {
    notices.push(message)
    ctx?.logger?.warn?.(`[supervisor] ${id} custom: ${message}`)
    recordIssue(id, stage, null, code)
  }
  const provider = customField('provider', args.provider, true)
  const model = customField('model', args.model, true)
  const effort = customField('reasoning_effort', args.reasoning_effort)
  note('custom.dispatch', 'CUSTOM_DISPATCH', `自定义指派：实际使用 provider=${provider} model=${model} reasoning_effort=${effort || '未指定'}（主管显式指定，不经路由解析；插件不会自动回退或静默切换模型）`)
  const out = { ...args, provider, model, reasoning_effort: effort, custom_dispatch: true }
  delete out.route
  const routes = Array.isArray(cfg?.routing?.routes) ? cfg.routing.routes : []
  const base = routes.find(r => r.id === 'default' && r.enabled)
  for (const k of caps) {
    const cap = base && Number.isSafeInteger(base[k]) && base[k] >= 1 ? base[k] : DEFAULT_LIMITS[k.replace('max_', '')]
    const requested = args[k]
    if (requested != null) {
      if (!Number.isSafeInteger(requested) || requested < 1) throw Error(`预算 ${k} 必须是正整数`)
      if (requested > cap) note('custom.clamp', 'BUDGET_CLAMPED', `预算被钳制：${k} 请求 ${requested}，实际使用上限 ${cap}`)
    }
    out[k] = Math.min(requested ?? cap, cap)
  }
  out.route_notice = notices
  return out
}
export function customDispatchHint() {
  return '自定义指派 supervisor_dispatch_custom：仅当路由绑定的模型预设不可用或额度耗尽时使用，必须由主管显式给出 provider 与 model（可加 reasoning_effort 与预算 max_tokens/max_steps/max_minutes）。插件不会自动回退、不会静默切换模型，也不会在失败后自动重派；普通 supervisor_dispatch / supervisor_dispatch_batch 仍严格走路由，路由已保存时传入的模型一律被忽略。'
}

// ---- 只读 HTTP 通道（面板读取不再走命令通道）----
// 注册 API 照第三方插件 dsh-purge 的既有用法：dsh-purge\lib\index.js:1550-1556
//   ctx.inject(['webServer'], host => host.effect(() => host.webServer.register({kind:'exact',path,handler},label)))
// 宿主支持证据：tmp\asar-extract\docs\subsystems\web-server.md:106（register(route) 加一条具名路由并返回 disposer，
//   重复 (kind,path) 抛错）、tmp\asar-extract\dsh-client-modules\src\index.ts:705-709（官方插件同样 ctx.inject(['webServer']) 注册）。
// 鉴权照抄 dsh-purge\lib\index.js:1960-1990 allowPluginRequest：Host 须回环/监听地址，
//   sec-fetch-site 不得为 cross-site，Origin 必须与 Host 同源（防 DNS rebinding）。
function headerOf(request,name){const v=request?.headers?.[name.toLowerCase()]??request?.headers?.[name];return Array.isArray(v)?(v[0]??''):typeof v==='string'?v:''}
function hostnameOf(authority){const s=String(authority??'').trim();return (s.startsWith('[')?s.slice(1,s.indexOf(']')):s.split(':')[0]).toLowerCase()}
const LOOPBACK=/^(localhost|127(?:\.\d{1,3}){3}|::1)$/i
export function allowStateRequest(request,response,bindHost){
  const deny=()=>{response.writeHead(403,{'content-type':'application/json'});response.end('{"ok":false,"error":"cross-origin blocked"}');return false}
  const host=headerOf(request,'host').trim()
  const hostname=hostnameOf(host), bind=hostnameOf(bindHost)
  if(!host||!(LOOPBACK.test(hostname)||(bind&&bind!=='0.0.0.0'&&bind!=='::'&&hostname===bind))) return deny()
  if(headerOf(request,'sec-fetch-site').toLowerCase()==='cross-site') return deny()
  const origin=headerOf(request,'origin').trim()
  if(origin==='null') return deny()
  if(!origin) return true
  let originHost=''
  try{originHost=new URL(origin).host}catch{return deny()}
  if(originHost.toLowerCase()!==host.toLowerCase()) return deny()
  return true
}
export function installStateRoute(ctx,run){
  if(typeof ctx?.inject!=='function') return
  ctx.inject(['webServer'],host=>host.effect?.(()=>host.webServer.register({kind:'exact',path:'/supervisor-mode/state',handler:async(request,response)=>{
    const send=(status,body)=>{response.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});response.end(JSON.stringify(body))}
    if(request.method!=='GET'){response.writeHead(405,{allow:'GET'});response.end();return}
    if(!allowStateRequest(request,response,host.webServer?.host)) return
    try{
      const id=new URL(request.url??'/','http://localhost').searchParams.get('session')??''
      if(!id) return send(400,{ok:false,error:'缺少 session 参数'})
      const agent=ctx.agents?.get?.(id)??(ctx.agents?.list?.()||[]).find(a=>a?.session?.id===id)
      if(!agent) return send(404,{ok:false,error:'会话不存在或未加载',debug:recordIssue(null,'http.session',null,'SESSION_NOT_LOADED')})
      // 与命令通道 action='get' 走同一个 run()，payload 逐字段一致。
      send(200,{ok:true,state:{...await run(agent,{action:'get'}),debug:recentIssues(id)}})
    }catch(e){send(500,{ok:false,error:String(e?.message||e),debug:recordIssue(null,'http.state',e,'STATE_FAILED')})}
  }},'supervisor-mode state')))
}

// ---- 命令回执格式化 ----------------------------------------------------------
// 终端只显示人类可读摘要；完整 state 仍通过 data 字段交给 UI，或显式 {"format":"json"} 取原样 JSON。
const modelLabel = c => typeof c?.provider==='string'&&typeof c?.model==='string'
  ? c.provider+'/'+c.model+(c.reasoningEffort?' · '+c.reasoningEffort:'')
  : '未知'
const yn = v => v?'开':'关'

export function formatStateSummary(state,{action='get'}={}) {
  const s=state??{}
  const head={save:'主管配置已保存',enable:'主管模式已启用',disable:'主管模式已停用'}[action]??'主管模式'
  const warnings=Array.isArray(s.warnings)?s.warnings:[]
  const lines=[
    head+' · '+(s.enabled?'已开启':'未开启'),
    '  全局 '+yn(s.globalEnabled)+' / 会话 '+yn(s.sessionEnabled)+' / 注册 '+yn(s.registered),
    'activeMode：'+(s.activeMode??'—'),
    '当前模型：'+modelLabel(s.current),
    '可用模型：'+(Array.isArray(s.models)?s.models.length:0)+' 个',
    '配置：'+(JSON.stringify(s.config??null)===JSON.stringify(s.activeConfig??null)?'草稿与生效一致':'草稿与生效不一致（启用后生效）'),
    'warnings：'+(warnings.length?'共 '+warnings.length+' 条，例：'+String(warnings[0]).slice(0,48):'无'),
  ]
  const hint=typeof s.hint==='string'?s.hint.trim():''
  if(hint) lines.push('提示：'+hint.slice(0,48))
  lines.push('完整 JSON：/supervisor-mode {"action":"get","format":"json"}')
  return lines.join('\n')
}

// 命令入参解析：格式默认一律摘要（get 与 save/enable/disable 同）；显式 {"format":"json"} 或 {"format":"text"} 覆盖。
// UI 侧靠回执的 data 字段取完整 state（见 client.js:208 `result?.data ?? JSON.parse(result.text)`）。
export function parseCommandInput(rawInput) {
  const raw=typeof rawInput==='string'?rawInput.trim():''
  const input=raw?JSON.parse(raw):{}
  const action=input?.action??'get'
  const format=input?.format==='json'?'json':input?.format==='text'?'text':'summary'
  return {action,config:input?.config,format}
}

export function commandReply(state,{action='get',format}={}) {
  if(format==='json') return {kind:'success',text:JSON.stringify(state),data:state,format:'json'}
  return {kind:'success',text:formatStateSummary(state,{action}),data:state,format:'summary'}
}

// 面板成功回执的一句话摘要：宿主无条件渲染 command 行，text 缺省会回退成「已完成」，
// 所以这里沿用 commandReply 文案的首行，压成单行、≤60 字符（超长截断加省略号）。
export function panelReplyText(text) {
  const line=String(text??'').split('\n').map(s=>s.trim()).find(s=>s)||'主管模式'
  return line.length>60?line.slice(0,59)+'…':line
}

export function installMode(ctx,activate){
  const busy=new Set()
  async function run(agent,{action,config}){
    const id=agent.session.id
    if(!['get','save','enable','disable'].includes(action)) throw fail('unknown-action','未知主管操作')
    // Read-only state requests must not contend with a save/enable operation; the catalog
    // is independently safe to read and the UI can render its latest snapshot immediately.
    const readOnly=action==='get'
    if(!readOnly&&busy.has(id)) throw fail('busy','正在更新配置，请稍后刷新')
    if(!readOnly)busy.add(id)
    let stage=action
    let savedExtra=null
    try {
      if(action==='disable') await activate(agent,{enabled:false})
      const fallbackModelsNow=fallbackModels(agent)
      const fallbackCat={models:fallbackModelsNow,childSelection:true,selectionState:{hasSession:!!agent?.session,hasService:false,path:'all',enabled:true,allowedCount:fallbackModelsNow.length,probes:[],error:null,hasSelectionService:false},hint:'',warnings:[],listErrors:[]}
      let cat
      try{cat=await catalog(ctx,agent)}catch(e){recordIssue(id,'catalog.listProviders',e,'CATALOG_FAILED');cat={...fallbackCat,listErrors:[{provider:'*',message:String(e?.message||e)}]}}
      const models=cat.models
      if(action==='save'||action==='enable'){
        stage=action+'.validate'
        let draft=cleanConfig(config)
        const repaired=repairUnavailableModels(draft,agent,models)
        draft=repaired.config
        stage=action+'.config'
        const beforeMode=modeState(id)
        if(action==='save'){
          db.saveSessionConfig(saveDraft(db.loadSessionConfig(id),draft))
          const globalSaved=await persistGlobalMode(id,draft)
          // 保存不应顺带关闭主管模式；若保存期间登记行丢失，按保存前状态恢复。
          if(beforeMode.enabled){
            try{await activate(agent,{enabled:true})}catch(e){recordIssue(id,'save.restore',e,'RESTORE_FAILED');repaired.repaired.push({id:'__mode__',from:'enabled',to:'restore-failed: '+String(e?.message||e)})}
          }
          savedExtra={action:'saved',saved:true,globalSaved,modelWarnings:repaired.repaired.map(x=>`${x.id}: ${x.from} -> ${x.to}`)}
        }
        else {
          const state=modeState(id)
          if(!state.globalEnabled||!state.sessionEnabled) throw fail('mode-disabled','全局或会话协议已停用，请先开启')
          // 保存/启用不再校验模型白名单、目录成员、授权状态或 Flash 角色限制。
          const lead=draft.routes.find(r=>r.id==='supervisor') ?? draft.routes.find(r=>r.enabled)
          const hasRoute=!!(lead?.provider&&lead?.model)
          const selection=hasRoute?{provider:lead.provider,model:lead.model,...(lead.reasoning_effort?{reasoningEffort:lead.reasoning_effort}:{})}:null
          const before=current(agent)
          const change=!!selection && (!same(before,lead)||!!lead.reasoning_effort&&before.reasoningEffort!==lead.reasoning_effort)
          if(change){
            stage='enable.selectModel'
            if(agent.status && agent.status!=='idle') throw fail('busy-agent','请等待当前会话空闲后再切换主管模型')
            const admission=service(ctx,agent,'sessionController')?.agents
            if(!admission?.serializeImageAdmission||!agent.model?.select)throw fail('unsupported','宿主不支持会话独立选模')
            await admission.serializeImageAdmission(agent,async()=>{
              await service(ctx,agent,'llm')?.resolveCallConfig?.(selection)
              agent.model.select(selection)
            })
          }
          stage='enable.persist'
          const old=db.loadSessionConfig(id)
          try {
            db.saveSessionConfig({...saveDraft(old,draft),routing:draft})
            stage='enable.activate'
            await activate(agent,{enabled:true})
            await db.saveRegistryWith(()=>undefined)
          } catch(e){db.saveSessionConfig(old);if(change)agent.model.select(before);throw e}
          const globalSaved=await persistGlobalMode(id,draft)
          savedExtra={action:'saved',saved:true,globalSaved,modelWarnings:repaired.repaired.map(x=>`${x.id}: ${x.from} -> ${x.to}`)}
        }
      }
      const cfg=db.loadSessionConfig(id), selected=current(agent)
      // 旧会话里已经存过、但全局还没有的预设：补写进全局（只补空缺，绝不覆盖全局已有值），
      // 这样用户此前手动存好的预设不必重存一次就能对所有会话生效。
      await backfillGlobalModes(id,cfg)
      const saved=savedModes(cfg), last=cfg.routingDraft??cfg.routing, customs=customRoutes(cfg)
      if(process.env.SUP_DEBUG_ACK){const row=db.loadRegistry().sessions[id]??null;console.error('[ack]',JSON.stringify({id,action,row,globalEnabled:!!db.loadSettings().enabled,cfgEnabled:cfg.enabled,registered:cfg.registered,routingMode:cfg.routing?.mode??null,activeMode:modeState(id,cfg).activeMode}))}
      // 面板草稿与生效配置都并入全局自定义路由：任何预设、任何会话都能看到 custom_*。
      return {...(savedExtra??{}),...modeState(id,cfg),models,childSelection:true,selectionState:cat.selectionState,hint:'',warnings:[],listErrors:cat.listErrors??[],current:{provider:selected.provider,model:selected.model},savedModes:saved,config:withCustomRoutes(saved[last?.mode]??last??saved.economy??null,customs),activeConfig:withCustomRoutes(cfg.routing??null,customs)}
    } catch(e){
      const issue=recordIssue(id,stage,e,'ROUTE_FAILED')
      if(e instanceof Error && Object.isExtensible(e)) e.debug=issue
      throw e
    } finally {if(!readOnly)busy.delete(id)}
  }
  ctx.inject(['commands'],scope=>{
    const handler=async ({agent,rawInput})=>{
    try{
      // 无参数（终端直接 /supervisor-mode）= 只读摘要；参数非法仍按错误回执。
      const {action,config,format}=parseCommandInput(rawInput)
      const state=await run(agent,{action,config})
      const debug=recentIssues(agent.session.id)
      return commandReply(debug.length?{...state,debug}:state,{action,format})
    }
    catch(e){const debug=e?.debug??recordIssue(agent?.session?.id,'command.parseOrDispatch',e,'COMMAND_FAILED');return {kind:'error',text:`${e?.message??e} ${marker(debug)}`,debug,...asFailure(e)}}
    }
    // Separate identity lets Chat suppress panel operations while retaining manual command output.
    const spec={description:'当前会话主管路由与启停',recordInput:false,input:{hint:'JSON'},handler}
    // 宿主对每次命令都会无条件落一行 command 记录，text 只决定这行摘要（缺省回退「已完成」）。
    // 面板成功回执因此保留一句单行摘要；失败回执仍带原文，面板才能显示错误原因。
    const panelHandler=async args=>{
      const reply=await handler(args)
      if(reply?.kind!=='success')return reply
      return {...reply,text:panelReplyText(reply.text)}
    }
    scope.commands?.register({...spec,name:'supervisor-mode-panel',handler:panelHandler})
    scope.commands?.register({...spec,name:'supervisor-mode'})
  })
  installStateRoute(ctx,run)
  return run
}
