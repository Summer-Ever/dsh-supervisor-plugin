/**
 * dsh-supervisor · Client half（合并自 dsh-supervisor-envelope，行为、槽位、DOM 属性不变）。
 *
 * 把主管子代理回执从 Web 聊天流里摘掉，入口置于会话标题栏按钮左侧（order:-10，
 * 本插件唯一的入口；dsh-supervisor-ui 的“主管”按钮已移除）。
 *
 * 已核验的宿主契约（照做，不自行发挥）：
 *   1. 注册一个 exclusive 的 `target: 'chat'` 定义：claim 生效后同 target 的其它
 *      定义（ui-chat 的 `input-message`）不再收到该事件，原始回调文本被隐藏；
 *      `buildViewNode` 产出一条自定义 kind（supervisor-receipt-divider）的 visible
 *      chat 节点，由本插件注册到 keyed 槽 `conversation.chat.node`（ChatNodeSeat
 *      按 node.kind 分发，见 dsh-client-ui-chat chat/ChatNodeSeat.tsx:167）的
 *      ReceiptDivider 渲染成「细分割线 + 中间“回执”」。running 也出分割线，
 *      但只有终态才弹通知（见 trackReceipts 的 TERMINAL 过滤）；watchdog 检查单 /
 *      超时提醒同样出这条虚线，标签分别为「检查单」/「超时提醒」（data-status 保留
 *      check/reminder 以命中状态色）。
 *   2. 判定条件（任一命中）：`source.kind === 'supervisor-callback'`、文本以
 *      `<supervisor-callback>` 开头，或已登记主管会话里的宿主原生子代理通知
 *      （source.kind 为 agent-message / subagent-settled，首帧即 claim，不闪现原始卡片）。
 *   3. 回执入口挂在 session 级 list 槽 `conversation.session.header.utilities`；
 *      提示与回执面板用 `position: fixed` + `createPortal(..., document.body)` 渲染
 *      （titleCluster 是 `overflow: clip` + mask fade，浮层挂在槽内会被裁掉）；
 *      容器 `pointer-events: none`，浮层自身 `pointer-events: auto`。
 *
 * 主管识别与数据通道（沿用 dsh-supervisor-ui supervisor-panel 的做法）：
 *   - 纯客户端事件启发式：扫描 `sessions.binding(sessionId).eventSource` 的本会话
 *     事件窗口，`collectReceipts` + `detectSupervisorSession`（≥1 条回执 → 主管会话）。
 *     普通会话（0 条回执）不渲染任何入口。下方“回执解析与识别”段与
 *     dsh-supervisor-ui/lib/supervisor-session.js 保持同源（逐函数拷贝）。
 *   - 按 sessionId 隔离：binding.sessionId 与 props 不一致时拒收；组件 key=sessionId，
 *     切换会话即卸载旧订阅。不使用模块级共享 store。
 *
 * 面板：来源（下属会话）分组卡片；每条回执默认收拢为小信封 + 状态徽章 + 时间 +
 * 4 行摘要（-webkit-line-clamp: 4，摘要截断上限 200 字符不变）；点击单条展开完整
 * details / 建议动作（无分段时回退原文），再次点击收起，各条独立。
 *
 * 时序：单条 180ms 入场 / 停留至 t=3000ms 开始淡出 / 240ms 淡出；兜底 3440ms 强制移除。
 * 状态：只有终态（done / failed / blocked / need-approval / aborted）弹信封；
 *       其余静默登记为已见，不弹也不显示未读数（徽标固定为「✉ 回执」）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-supervisor',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const modeNames = ['economy','balanced','engineering','custom']
    const roleNames = ['supervisor','research','development','testing','review','diagnosis','default']
    const budgets = ['max_tokens','max_steps','max_minutes']
    const modeText = {
      loadActive:'载入生效配置', sessionOff:'会话协议已停用', title:'主管模式', economy:'极致省钱', balanced:'日常均衡', engineering:'复杂工程', custom:'自定义', supervisor:'主管决策', research:'信息搜集', development:'代码开发', testing:'测试验证', review:'独立审查', diagnosis:'疑难诊断', default:'通用执行',
      max_tokens:'Token 上限', max_steps:'步数', max_minutes:'分钟', provider:'供应商', model:'模型', effort:'思考强度', inherit:'模型默认', choose:'请选择', missing:'不可用', invalid:'请替换不可用的模型或思考档位',
      off:'已关闭', on:'已启用', globalOff:'全局开关关闭', current:'当前模型', active:'生效模式', saved:'已保存草稿，尚未应用', draft:'当前编辑', refresh:'刷新模型', discard:'放弃修改', save:'保存草稿', enable:'保存并启用', disable:'关闭主管', add:'添加路由', remove:'移除', reset:'恢复预设', label:'路由标识', description:'用途说明', toggle:'启用',
      upload:'导入 JSON', download:'导出 JSON', note:'保存的预设对所有会话生效（含新会话）。草稿不影响运行中的配置，启用后只对后续派工使用新路由。', importNote:'已载入到编辑区，请核对后保存。', error:'无法读取主管状态', bad:'配置无效，请检查版本、必需路由、重复标识和正整数预算。', budget:'每次派工预算', route:'派工路由', undecided:'未设置', dirty:'未保存', edit:'已修改，请检查后保存', match:'预设仅匹配唯一可用的模型。未匹配时请手动选择。', readbackUnavailable:'写入已生效，但状态回读不可用（主进程未重启时 /supervisor-mode/state 返回 404）。请重启 DSH 后点「刷新模型」；本次操作已生效，无需重试。', refreshFailed:'操作已成功，但状态刷新失败。请点「刷新模型」。', emptyTitle:'模型目录为空', emptyNext:'请点「刷新模型」重试。', routesGroup:'路由分组（可折叠）',
    }
    const modeEnglish = {
      loadActive:'Load active settings', sessionOff:'Session protocol off', title:'Supervisor', economy:'Economy', balanced:'Balanced', engineering:'Engineering', custom:'Custom', supervisor:'Supervisor', research:'Research', development:'Development', testing:'Testing', review:'Review', diagnosis:'Diagnosis', default:'General',
      max_tokens:'Token limit', max_steps:'Steps', max_minutes:'Minutes', provider:'Provider', model:'Model', effort:'Reasoning', inherit:'Model default', choose:'Select', missing:'Unavailable', invalid:'Replace unavailable models or reasoning levels',
      off:'Off', on:'Enabled', globalOff:'Global switch off', current:'Current model', active:'Active mode', saved:'Draft saved but not applied', draft:'Editing', refresh:'Refresh models', discard:'Discard changes', save:'Save draft', enable:'Save and enable', disable:'Turn off', add:'Add route', remove:'Remove', reset:'Reset preset', label:'Route ID', description:'Purpose', toggle:'Enabled',
      upload:'Import JSON', download:'Export JSON', note:'Saved presets apply to every session, including new ones. Drafts do not change active settings. New routes apply to future dispatches.', importNote:'Imported for review. Save when ready.', error:'Could not load supervisor status', bad:'Check version, required routes, unique identifiers and positive integer budgets.', budget:'Per-dispatch limits', route:'Dispatch routes', undecided:'Unset', dirty:'Unsaved', edit:'Review your changes before saving.', match:'Only unique models are matched. Choose missing models manually.', readbackUnavailable:'The write took effect, but status read-back is unavailable (the /supervisor-mode/state route returns 404 until DSH restarts). Restart DSH, then refresh models; do not retry this action.', refreshFailed:'Action succeeded, but status refresh failed. Refresh models to retry.', emptyTitle:'Model catalog is empty', emptyNext:'Select Refresh models to retry.', routesGroup:'Route groups (collapsible)',
    }
    // 所有宿主公布模型一律可选；不再按 child 授权标记过滤，也不再有模型校验阻断。
    function eligible(models,id) { return models }
    function modelFor(models,r) { return eligible(models,r.id).find(m=>m.provider===r.provider&&m.model===r.model) }
    function routeProblem() { return false }
    // 选模只看宿主目录（src/routes.mjs:128/136 原样给出 provider/model/efforts），不再用自造族正则
    // 猜“强/弱模型”：正则一旦与宿主改名不同步，就会零匹配并静默清空，这正是此前 provider/model 变空的根因。
    // 三条不变量：①列表里有用户已选值 → 原样沿用；②选值不在目录 → 保留原文并标记 unknown，
    // 绝不改写/清空；③无可选值 → 不写 ''，仅在行上标 unknown（UI 显式提示“无法确定”）。
    function isUnknownChoice(r) { return !!(r&&r.provider&&r.model&&r.unknown) }
    // 纯函数：只剔除标记，其它字段原样保留（不做 rest 解构，避免空名绑定在不同解析器上的差异）。
    function markUnknown(r,unknown) {
      const copy={...r}
      if(unknown)copy.unknown=true
      else delete copy.unknown
      return copy
    }
    // 纯函数：只在目录能确证时才推荐一个具体模型；否则返回 null（调用方交给 markUnknown）。
    function pickModel(models,id,prev) {
      const list=eligible(models,id)
      if(!list.length)return null
      const kept=prev?.provider&&prev?.model?list.find(m=>m.provider===prev.provider&&m.model===prev.model):null
      return kept||list[0]||null
    }
    Object.assign(modeText,{debugTitle:'最近诊断',copyDebug:'复制诊断给 AI',copied:'诊断已复制',copyManual:'请按 Ctrl+C 手动复制',debugHint:'仅含时间、操作、错误码、HTTP 状态和代码位置。派工后点「刷新模型」获取最新记录。',keepRoutes:'独立保存，不影响其他预设',diagnostics:'模型授权诊断',routesGroup:'展开或收起全部路由',max_steps:'步'})
    Object.assign(modeEnglish,{debugTitle:'Recent diagnostics',copyDebug:'Copy diagnostics for AI',copied:'Copied',copyManual:'Press Ctrl+C to copy',debugHint:'Time, action, error code, HTTP status and source locations only. Refresh models after dispatch.',keepRoutes:'Saved separately from presets',diagnostics:'Model diagnostics',routesGroup:'Show or hide routes',uncertain:'Cannot determine',reselect:'Pick another model',modelsEmpty:'Model list is empty; the saved choice is kept as-is'})
    Object.assign(modeText,{uncertain:'无法确定',reselect:'请重新选择模型',modelsEmpty:'模型列表为空，已保留保存的选值'})
    Object.assign(modeText,{bulk:'批量编辑派工路由',bulkHint:'含停用和自定义路由，不改主管决策。可逐行微调后保存。',applyModel:'同步模型',applyBudget:'同步预算',savedPreset:'已保存的预设',mixed:'各路由预算不同'})
    Object.assign(modeEnglish,{bulk:'Edit all dispatch routes',bulkHint:'Includes disabled and custom routes. The supervisor is unchanged. Fine-tune individual rows before saving.',applyModel:'Apply model',applyBudget:'Apply limits',savedPreset:'Saved preset',mixed:'Limits vary by route'})
    const presetLimits={
      economy:{max_tokens:200000,max_steps:16,max_minutes:10},
      balanced:{max_tokens:300000,max_steps:20,max_minutes:15},
      engineering:{max_tokens:400000,max_steps:24,max_minutes:20}
    }
    // 预设只改预算、并沿用当前草稿里的人工选择（id 原样透传）。目录里确实没有的选值不丢、不清空，
    // 只落 unknown 标记；不可用的思考档位降为“模型默认”，否则启用校验会被旧档位卡死。
    // 非内置路由（自定义 custom_* 等）原样保留：重算预设不得静默删除用户自定义路由。
    function routeTemplate(mode,models,t,prev) {
      const {max_tokens,max_steps,max_minutes}=presetLimits[mode]||presetLimits[mode==='custom'?'balanced':'economy']
      const old=new Map((prev?.routes||[]).map(r=>[r.id,r]))
      const builtin=roleNames.map(id=>{
        const o=old.get(id)
        const kept=o?.provider&&o?.model?o:null
        const p=kept?modelFor(models,kept):pickModel(models,id,null)
        const provider=kept?kept.provider:p?.provider||''
        const model=kept?kept.model:p?.model||''
        const efforts=(modelFor(models,{id,provider,model})?.efforts)||[]
        const effort=kept?.reasoning_effort&&efforts.includes(kept.reasoning_effort)?kept.reasoning_effort:''
        return markUnknown({id,description:t(id),enabled:o?o.enabled:true,provider,model,reasoning_effort:effort,max_tokens,max_steps,max_minutes},!!provider&&!!model&&!modelFor(models,{id,provider,model}))
      })
      const extras=(prev?.routes||[]).filter(r=>r&&typeof r.id==='string'&&!roleNames.includes(r.id)).map(r=>markUnknown({...r},!!r.provider&&!!r.model&&!modelFor(models,r)))
      return {version:1,mode,routes:[...builtin,...extras]}
    }
    // 载入/导入草稿时的归一化：只根据“目录是否确证”打标记，绝不回填、绝不改写用户选值；
    // 这样进出面板不会重置编辑，也不会因目录暂空把 provider/model 写成空串。
    function normalizeDraft(cfg,models,t) {
      if(!cfg||!Array.isArray(cfg.routes))return cfg
      return {...cfg,routes:cfg.routes.map(r=>markUnknown(r,!!r.provider&&!!r.model&&!modelFor(models,r)))}
    }
    // Strict allowlist for import/export. Unknown fields (including credentials) never round-trip.
    function cleanMode(input,t) {
      const bad=()=>{throw Error(t('bad'))}
      if(!input||input.version!==1||!modeNames.includes(input.mode)||!Array.isArray(input.routes)) bad()
      const ids=new Set()
      const routes=input.routes.map(r=>{
        if(!r||typeof r.id!=='string'||!/^[a-z][a-z0-9_-]{0,47}$/.test(r.id)||ids.has(r.id)||typeof r.enabled!=='boolean'||['description','model','provider','reasoning_effort'].some(k=>typeof r[k]!=='string'||r[k].length>256||/[\x00-\x1f]/.test(r[k]))||budgets.some(k=>!Number.isSafeInteger(r[k])||r[k]<1)) bad()
        ids.add(r.id)
        const {id,description,enabled,provider,model,reasoning_effort,max_tokens,max_steps,max_minutes}=r
        return {id,description,enabled,provider,model,reasoning_effort,max_tokens,max_steps,max_minutes}
      })
      if(routes.length>64||['supervisor','default'].some(id=>!routes.some(r=>r.id===id&&r.enabled))) bad()
      return {version:1,mode:input.mode,routes}
    }
    const MODE_CSS = `
/* 主题：light-dark() 只在计算出的 color-scheme 为 light/dark 时才生效。
   :where() 零优先级，宿主若已在自己的主题规则里声明 color-scheme 会覆盖本行；
   否则本行按宿主 data-theme（dark/light）或 :root 的 color-scheme 显式声明，
   保证深色主题下 --base/--paper 取深色值且表单控件原生配色同步，不会出现白底。
   同时用 [data-theme] 覆盖块兜底：宿主即使只改 data-theme 而不声明 color-scheme 也能跟随。 */
.sv-mode {color-scheme:light dark}
:where([data-theme="dark"] .sv-mode,.sv-mode[data-theme="dark"]) {color-scheme:dark}
:where([data-theme="light"] .sv-mode,.sv-mode[data-theme="light"]) {color-scheme:light}
.sv-mode {
  --paper:light-dark(#fff,#212327); --base:light-dark(#f6f8fa,#181a1e);
  --ink:light-dark(#192839,#edf2fa); --muted:light-dark(#556679,#afbccb);
  --line:light-dark(#dce3eb,#39414b); --accent:light-dark(#006e65,#66ddcc);
  --tint:color-mix(in srgb,var(--accent) 8%,var(--paper)); --red:light-dark(#b33529,#ffaca1);
  --pad:clamp(12px,3vw,34px);
  /* 容器名保留（宿主容器已定义时 3cqw 生效）；布局分支改走下方媒体查询，不依赖容器成立。 */
  container:supervisor / inline-size; height:100%; min-height:0; width:100%; overflow:auto;
  font:14px/1.55 var(--dsw-font-family,system-ui),sans-serif; color:var(--ink); background:var(--base); overflow-wrap:anywhere;
}
.sv-mode * {box-sizing:border-box; min-width:0}
.sv-mode main {max-width:1100px;margin:auto;padding:20px var(--pad) 60px}
.sv-mode fieldset {margin:0;padding:0;border:0}
.sv-mode :is(h2,h3,p) {margin:0}
.sv-mode h2 {font-size:22px;letter-spacing:-.03em}
.sv-mode h3 {font-size:16px}
.sv-mode .flex {display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.sv-mode .push {margin-inline-start:auto}
.sv-mode .grow {flex:1 1 180px}
.sv-mode :is(.dim,small,code,label) {font-size:13px;color:var(--muted)}
.sv-mode :is(button,select,input:not([type=checkbox])) {background:var(--paper);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:7px 11px;font:inherit;font-size:13px;min-height:35px;max-width:100%}
.sv-mode :is(select,input:not([type=checkbox])) {display:block;width:100%;margin-top:4px}
.sv-mode :is(button,summary,select) {cursor:pointer}
.sv-mode button:disabled {opacity:.52;cursor:default}
.sv-mode button:not(:disabled):hover {border-color:var(--accent);box-shadow:0 2px 6px #0001}
.sv-mode :focus-visible {outline:2px solid var(--accent);outline-offset:2px}
.sv-mode input {accent-color:var(--accent)}
.sv-mode input[hidden] {display:none!important}
.sv-mode button.primary {color:white;background:#006e65;border-color:transparent;font-weight:600}
.sv-mode :is(.danger,.warn) {color:var(--red)}
.sv-mode .pill {border-radius:20px;padding:3px 10px;font-size:12px;background:var(--base)}
.sv-mode .state {background:var(--tint);color:var(--accent)}
.sv-mode .toolbar {position:sticky;top:0;z-index:5;isolation:isolate;display:grid;gap:10px;background:var(--paper);padding:16px;border:1px solid var(--line);border-radius:14px;box-shadow:0 3px 12px #142c4806}
.sv-mode .actions {border-top:1px solid var(--line);padding-top:12px}
.sv-mode .grid {display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:18px 0 9px}
.sv-mode .grid button {text-align:left;padding:14px;display:grid;gap:6px;border-radius:12px;align-content:start}
.sv-mode .grid strong {font-size:15px}
.sv-mode button[aria-pressed=true] {border-color:var(--accent);background:var(--tint);color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
.sv-mode .grid [aria-pressed=true] strong:after {content:'✓';float:right}
.sv-mode .tools {margin:24px 0 12px}
.sv-mode .bar,.sv-mode .empty {padding:10px 14px;border-radius:8px;background:var(--tint);font-size:13px}
.sv-mode :is(.error,.empty) {background:color-mix(in srgb,var(--red) 8%,var(--paper));color:var(--red)}
.sv-mode .empty>* {display:block}
.sv-mode .row {background:var(--paper);border:1px solid var(--line);border-radius:11px;margin:8px 0}
.sv-mode .row[open] {border-color:color-mix(in srgb,var(--accent) 55%,var(--line))}
.sv-mode .row>summary {display:grid;grid-template-columns:minmax(116px,1fr) 2fr 1.55fr auto;align-items:center;gap:10px;padding:14px 16px;list-style:none;font-variant-numeric:tabular-nums}
.sv-mode .row>summary:hover {color:var(--accent)}
.sv-mode .row>summary:after {content:'›';font-size:20px;line-height:1;color:var(--muted)}
.sv-mode .row[open]>summary:after {transform:rotate(90deg)}
.sv-mode .fields {border-top:1px solid var(--line);padding:14px 16px;display:grid;gap:14px}
.sv-mode .routes {display:grid;grid-template-columns:1fr 1.6fr 1fr;gap:12px}
.sv-mode .limits {grid-template-columns:repeat(3,1fr)}
.sv-mode .diagnostics {margin:12px 0;color:var(--muted);font-size:13px}
/* 响应式：原 @container supervisor 要求祖先元素是容器（content-visibility 不可见时 / 插槽外包 wrapper 变化时
   会整块失效）。媒体查询的成立条件可确定：宽度只取决于视口，不依赖宿主 DOM 结构。 */
@media(max-width:760px) {
 .sv-mode .grid {grid-template-columns:repeat(2,1fr)}
 .sv-mode .row>summary {grid-template-columns:1fr auto;gap:4px}
 .sv-mode .row>summary:after {grid-area:1/2}
 .sv-mode .row>summary>* {grid-column:1}
 .sv-mode .toolbar {position:static;z-index:auto}
}
@media(max-width:540px) {
 .sv-mode .routes:not(.limits) {grid-template-columns:1fr}
 .sv-mode .grid button {padding:10px}
 .sv-mode .push {margin-left:0}
 .sv-mode .actions>span,.sv-mode h3 {width:100%}
 .sv-mode .limits {grid-template-columns:1fr 1fr}
 .sv-mode .limits label:first-child {grid-column:1/-1}
}
@media(max-height:600px) {.sv-mode .toolbar {position:static;z-index:auto}}
`

    function styleSelector() {
      return 'style[data-plugin-style="' + PLUGIN_ID + '"], style[data-plugin-css="' + STYLE_KEY + '"]'
    }
    function installModes(scope) {
      if (!scope.locale?.bind || !scope.remote?.commands) return
      const ns='local-supervisor-routes'
      scope.effect(()=>scope.locale.register(ns,{zh:modeText,en:modeEnglish}),ns+' dictionaries')
      const t=scope.locale.bind(ns)
      // 宿主 dsh-commands/src/index.ts:243-247 的 normalizeResult 只保留 kind/text/sourceEventSeq，
      // data/format/debug 一律被剥离；面板回执又省略了 text（routes.mjs panelHandler），
      // 所以成功与否只能按 kind/text 判断，绝不能再读 result.data（必然 undefined → 恒 null）。
      function unwrapReply(result) {
        if (result?.kind !== 'success') return { applied: false, text: typeof result?.text === 'string' ? result.text : '' }
        return { applied: true, text: '' }
      }
      function completeState(data) {
        return Array.isArray(data?.models)&&typeof data.enabled==='boolean'&&typeof data.registered==='boolean'&&'config' in data
      }
      function diagnostic(stage,code,error,status) {
        const frames=[]
        for(const line of String(error?.stack||new Error().stack).split('\n').slice(1)){
          const match=line.match(/:(\d+):(\d+)\)?$/)
          if(match&&/client\.js|readState|request|run |load |download |diagnostic |capture /.test(line)&&!line.includes('at diagnostic '))frames.push('lib/client.js:'+match[1]+':'+match[2])
          if(frames.length===3)break
        }
        return {time:new Date().toISOString(),stage,code,frames,status}
      }
      function reportText(rows){
        return ['@local/dsh-supervisor 0.2.2 / debug-v1',...rows.map(row=>{
          const {time,stage,code,frames,status}=row||{}
          const source=Array.isArray(frames)?frames.filter(x=>/^(?:lib\/client\.js|index\.js|src\/[\w.-]+\.mjs):\d+:\d+$/.test(x)).slice(0,4):[]
          return [/^[\dT.Z:-]{20,30}$/.test(time)?time:'',/^[a-zA-Z_.]{1,60}$/.test(stage)?stage:'unknown',/^[\w-]{1,40}$/.test(code)?code:'UNKNOWN',Number.isInteger(status)?'HTTP '+status:'',source.join(' > ')].filter(Boolean).join(' ')
        })].join('\n')
      }
      function fault(message,stage,code,status,server){
        const error=Error(message)
        error.issues=[diagnostic(stage,code,error,status),...(server?[server]:[])]
        return error
      }
      async function request(sessionId,action,config) {
        let reply
        // 失败后自动改投旧命令，可能把其实已经生效的保存或选模再执行一次；操作只发送一次。
        try { reply=await scope.remote.commands.execute(sessionId,'/supervisor-mode-panel '+JSON.stringify({action,config}),[]) }
        catch(e) { throw fault(e?.message||t('error'),action+'.execute','COMMAND_TRANSPORT',null,diagnostic(action+'.execute','COMMAND_TRANSPORT',e)) }
        if(!reply?.ok) throw fault(reply?.error?.message||reply?.message||t('error'),action+'.execute','COMMAND_REJECTED',null,diagnostic(action+'.execute','COMMAND_REJECTED',null))
        const result=reply.value?.result
        const outcome=unwrapReply(result)
        if(!outcome.applied) {
          const tag=outcome.text.match?.(/\[SV ([\w.]+) ([\w-]+) ([^\]]*)\]$/)
          const server=result?.debug||(tag?{time:new Date().toISOString(),stage:tag[1],code:tag[2],frames:tag[3].split(' > ')}:null)
          throw fault(outcome.text||t('error'),action+'.reply','COMMAND_FAILED',null,server)
        }
        // 写入已生效（kind==='success'）。面板状态只能走只读 HTTP 路由回读；回读不可用（如主进程未重启、
        // 路由 404）时必须明说「写入已生效、回读不可用」，不得用「刷新失败」暗示写入失败，且绝不重发命令。
        try { return await readState(sessionId) }
        catch(e){
          const err=fault(t('readbackUnavailable')+' '+e.message,action+'.readback','WRITE_APPLIED_READBACK_UNAVAILABLE',e?.issues?.[0]?.status??null)
          err.writeApplied=true
          err.issues.push(...(e.issues||[diagnostic('readState.fetch','NETWORK',e)]))
          throw err
        }
      }
      // 只读通道：读取走插件自注册的 HTTP 路由（src/routes.mjs installStateRoute）。
      // 命令通道 execute 会把每次读取写进会话并回显，故读取一律不回落命令通道，失败只显示错误条。
      async function readState(sessionId) {
        let res
        try{res=await fetch('/supervisor-mode/state?session='+encodeURIComponent(sessionId),{method:'GET',headers:{accept:'application/json'},credentials:'same-origin',cache:'no-store'})}
        catch(e){throw fault(e.message||t('error'),'readState.fetch','NETWORK')}
        const body=await res.json().catch(()=>null)
        if(!res.ok||!body?.ok){
          // 404 = 路由未注册（主进程未重启）；其余按状态码 + 服务端原因展示，避免只剩一句笼统文案。
          if(res.status===404&&!body?.error) throw fault(t('error')+'（HTTP 404：/supervisor-mode/state 路由不存在，请重启 DSH 使新路由生效）','readState.fetch','ROUTE_MISSING',404)
          throw fault(t('error')+'（HTTP '+res.status+(body?.error?'：'+body.error:'')+'）','readState.response',body?'HTTP_ERROR':'NON_JSON',res.status,body?.debug)
        }
        if(!completeState(body.state))throw fault(t('error'),'readState.validate','INVALID_STATE',res.status)
        return body.state
      }
      function Editor({sessionId}) {
        const [state,setState]=React.useState(null), [draft,setDraft]=React.useState(null)
        const [pending,setPending]=React.useState(false),[error,setError]=React.useState(''),[note,setNote]=React.useState(''),[hint,setHint]=React.useState('')
        // dirty 用 ref 而不是派生比较：run() 在 await 之后要判断“这一帧是否有人改过草稿”，
        // state 闭包里的 draft 是旧值，JSON 相等比较会把“保存成功后服务端回灌”误判成“无人编辑”。
        const dirty=React.useRef(false)
        const [issues,setIssues]=React.useState([]),[copyNote,setCopyNote]=React.useState('')
        const box=React.useRef(null)
        function remember(rows){
          if(!rows.length)return
          setCopyNote('')
          setIssues(old=>[...new Map([...rows,...old].map(r=>[reportText([r]),r])).values()].sort((a,b)=>String(b.time).localeCompare(String(a.time))).slice(0,16))
        }
        function capture(stage,e){
          setError(e?.message||String(e))
          remember(e?.issues||[diagnostic(stage,e instanceof SyntaxError?'INVALID_JSON':'CLIENT_ERROR',e)])
        }
        async function copyReport(){
          try{await navigator.clipboard.writeText(reportText(issues));setCopyNote(t('copied'))}
          catch{box.current?.focus();box.current?.select();setCopyNote(t('copyManual'))}
        }
        const upload=React.useRef(null),lock=React.useRef(false)
        const rows=draft?.routes||[],models=state?.models||[]
        const [bulk,setBulk]=React.useState({})
        const dispatchRows=rows.filter(r=>r.id!=='supervisor')
        const modelId=m=>JSON.stringify([m.provider,m.model])
        const uniform=key=>dispatchRows.every(r=>r[key]===dispatchRows[0]?.[key])?dispatchRows[0]?.[key]:undefined
        function batchTools(){
          const selected=models.find(m=>modelId(m)===bulk.model)
          const limits=Object.fromEntries(budgets.map(k=>[k,bulk[k]??uniform(k)??'']))
          const valid=budgets.every(k=>Number.isSafeInteger(limits[k])&&limits[k]>0)
          const applyAll=patch=>edit({...draft,routes:rows.map(r=>r.id==='supervisor'?r:{...r,...patch(r)})})
          return h('section',{className:'row fields'},h('h3',null,t('bulk')),h('small',null,t('bulkHint')),
            h('div',{className:'flex'},h('label',{className:'grow'},t('model'),h('select',{'data-bulk':'model',value:selected?bulk.model:'',onChange:e=>setBulk({...bulk,model:e.target.value})},
              h('option',{value:''},t('choose')),models.map(m=>h('option',{key:modelId(m),value:modelId(m)},m.provider+' / '+m.model)))),
              button(t('applyModel'),()=>applyAll(r=>({provider:selected.provider,model:selected.model,reasoning_effort:selected.efforts?.includes(r.reasoning_effort)?r.reasoning_effort:''})),{disabled:!selected})),
            h('div',{className:'flex'},h('div',{className:'routes limits grow'},budgets.map(k=>h('label',{key:k},t(k),h('input',{'data-bulk':k,type:'number',min:1,step:1,value:limits[k],placeholder:'—',onChange:e=>setBulk({...bulk,[k]:e.target.value===''?'':Number(e.target.value)})})))),
              button(t('applyBudget'),()=>applyAll(()=>limits),{disabled:!valid})))
        }
        // 用户每次编辑都把草稿标脏；只有“从服务端载入/自身保存成功”才清脏。
        const edit=cfg=>{dirty.current=true;setDraft(normalizeDraft(cfg,models,t));setError('');setNote(t('edit'))}
        async function run(action) {
          if(lock.current||!sessionId)return
          lock.current=true;setPending(true);setError('');setNote('')
          const dirtyAtStart=dirty.current
          try {
            let config
            if(action==='save'||action==='enable')config=cleanMode(draft,t)
            // 保存与启用不再因模型目录、授权标记或思考档位判断被客户端拦截。
            // 读取（挂载/刷新）走 HTTP 只读路由；save/enable/disable 仍走命令通道 execute（写操作保持不变）。
            const next=action==='get'?await readState(sessionId):await request(sessionId,action,config)
            const warnings=Array.isArray(next.debug)?next.debug.filter(Boolean):[]
            if(!next.models.length||next.listErrors?.length)warnings.unshift(diagnostic(action+'.catalog',next.models.length?'PARTIAL_CATALOG':'EMPTY_CATALOG'))
            remember(warnings)
            if(!dirtyAtStart||action==='save'||action==='enable')setBulk({})
            setState(next);setHint(typeof next.hint==='string'?next.hint:'')
            // 谁来决定草稿：save/enable 成功后服务端已存下本次配置，草稿就地清脏、改用返回值归一化；
            // 刷新保留未保存的编辑。
            if(action==='save'||action==='enable'){
              dirty.current=false
              setDraft(normalizeDraft(next.config||config,next.models,t))
            } else if(!dirtyAtStart||!draft){
              dirty.current=false
              setDraft(normalizeDraft(next.savedModes?.[next.config?.mode||'economy']||next.config||routeTemplate('economy',next.models,t,draft||next.config||null),next.models,t))
            }
            if(action!=='get')setNote(t(action==='save'?'saved':next.enabled?'on':'off'))
          } catch(e){capture(action,e)}
          finally {lock.current=false;setPending(false)}
        }
        React.useEffect(()=>{void run('get')},[sessionId])
        function download() {
          try {
            const text=JSON.stringify(cleanMode(draft,t),null,2)
            const url=URL.createObjectURL(new Blob([text],{type:'application/json'}))
            const link=document.createElement('a');link.download='supervisor-routes.v1.json';link.href=url
            try{link.click()}finally{setTimeout(()=>URL.revokeObjectURL(url),1000)}
          }catch(e){capture('export',e)}
        }
        async function load(e) {
          const file=e.target.files?.[0];e.target.value=''
          if(!file)return
          setPending(true)
          try{
            if(file.size>512000)throw Error(t('bad')+'：导入文件超过 512KB')
            edit(cleanMode(JSON.parse(await file.text()),t));setNote(t('importNote'))
          // 导入失败（含 JSON 语法错误）必须把原始信息露出，否则用户只看到一句笼统“配置无效”。
          }catch(err){capture('import',err)}finally{setPending(false)}
        }
        const button=(label,onClick,props={})=>h('button',{type:'button',onClick,...props},label)
        const SOURCE_LABEL={projection:'投影',events:'事件',settings:'设置'}
        const sourceLabel=path=>path?String(path).replace(/^(projection|events|settings)(\..*)?$/,(m,base)=>(SOURCE_LABEL[base]||base)+(m.slice(base.length))):'无'
        const diagnose=s=>s?'【诊断】会话'+(s.hasSession?'有':'无')+' · 投影服务='+(s.hasService?'有':'无')+' · 授权来源='+sourceLabel(s.path)+' · allowedModels='+(s.allowedCount||0)+' 项'+(s.error?' · 异常：'+s.error:'')+(s.probes&&s.probes.length?' · 探测：'+s.probes.join(' / '):''):''
        const select=(label,items,value,update,blank='choose')=>h('label',null,t(label),h('select',{value,onChange:e=>update(e.target.value),title:value},
          h('option',{value:''},t(blank)),value&&!items.includes(value)&&h('option',{value},value+' · '+t(items.length?'missing':'uncertain')),
          items.map(item=>h('option',{key:item,value:item},item))))
        // 路由字段编辑保留当前模式；只有显式选择 custom 等模式切换才改写 mode。
        const alter=(index,patch)=>edit({...draft,routes:rows.map((r,i)=>i===index?{...r,...patch}:r)})
        const add=()=>{
          let n=1;while(rows.some(r=>r.id==='custom_'+n))n++
          const base=rows.find(r=>r.id==='default')
          edit({...draft,routes:[...rows,{...base,id:'custom_'+n,description:'',enabled:false}]})
        }
        function renderRoute(r,i){
          const list=eligible(models,r.id), current=modelFor(models,r), basic=roleNames.includes(r.id)
          const change=patch=>alter(i,patch)
          const locked=['default','supervisor'].includes(r.id)
          const invalid=r.enabled&&routeProblem(models,r)
          // 目录不可确证（模型列表为空/该模型未授权）与“选了但宿主没有”严格区分：前者是“无法确定”，
          // 只能提示、不能判错，因为判定依据不可靠；后者是宿主明确说没有，才算不可用。
          const unknown=!!r.provider&&!!r.model&&!current
          const title=basic?t(r.id):r.id||t('label')
          return h('details',{key:i,className:'row',open:!basic||!!invalid},
            h('summary',null,
              h('strong',null,title),
              h('span',null,r.model||t('choose'),h('small',{style:{display:'block'}},r.provider)),
              h('span',{className:invalid?'warn':'dim'},invalid?t('missing'):unknown&&!models.length?t('uncertain'):!r.enabled?t('off'):r.id==='supervisor'?t('current')+' · '+(state.current?.model||'—'):limitText(r))),
            h('div',{className:'fields'},
              h('div',{className:'flex'},
                basic?h('code',null,r.id):h('input',{'aria-label':t('label'),placeholder:t('label'),value:r.id,maxLength:48,style:{maxWidth:160},onChange:e=>{if(roleNames.includes(e.target.value))setError(t('bad'));else change({id:e.target.value})}}),
                h('label',{className:'grow'},t('description'),h('input',{value:r.description,maxLength:256,onChange:e=>change({description:e.target.value})})),
                !locked&&h('label',null,h('input',{type:'checkbox',checked:r.enabled,onChange:e=>change({enabled:e.target.checked})}),t('toggle')),
                !basic&&button(t('remove'),()=>edit({...draft,routes:rows.filter((_,k)=>k!==i)}),{className:'danger'})),
              h('div',{className:'routes'},
                // 换供应商时绝不把 model 写空（空 model 会被静默存成不可用配置）：保留原 model，
                // 新供应商若确实没有它，上方 unknown 分支会标出「缺失/请重选」让用户显式改。
                select('provider',[...new Set(list.map(m=>m.provider))],r.provider,provider=>change({provider,model:r.model||(list.find(m=>m.provider===provider)||{}).model||'',reasoning_effort:''})),
                select('model',list.filter(m=>m.provider===r.provider).map(m=>m.model),r.model,model=>change({model,reasoning_effort:''})),
                select('effort',current?.efforts||[],r.reasoning_effort,reasoning_effort=>change({reasoning_effort}),'inherit')),
              r.id!=='supervisor'&&h('div',null,h('b',null,t('budget')),h('div',{className:'routes limits'},budgets.map(k=>h('label',{key:k},t(k),h('input',{type:'number',min:1,step:1,value:r[k]??'',onChange:e=>change({[k]:e.target.value===''?null:Number(e.target.value)})}))))),
              // 只有“宿主列出目录、但其中没有这个模型/档位”才判错；目录为空或模型未授权时判错依据不足，
              // 交由 unknown/无法确定 分支提示，避免把可用配置误标红而阻断启用。
              invalid&&!unknown&&h('div',{className:'warn bar error'},t('invalid')),
              unknown&&h('div',{className:'warn bar'},models.length?t('missing')+'：'+r.provider+' / '+r.model+' · '+t('reselect'):t('uncertain')+' · '+t('modelsEmpty'))))
        }
        function limitText(r){
          return [(r.max_tokens?.toLocaleString()??'—')+' tokens',(r.max_steps??'—')+' '+t('max_steps'),(r.max_minutes??'—')+' '+t('max_minutes')].join(' · ')
        }
        // 预设/重置是全量重算，按“人工编辑”处理：否则随后一次 get 会把当前选值当无人编辑而覆盖。
        // 应用预设/恢复预设都不得静默删除自定义路由：预设里缺的 custom_* 从当前草稿原样补回。
        const keepCustoms=(base,prev)=>{
          if(!base||!Array.isArray(base.routes))return base
          const have=new Set(base.routes.map(r=>r?.id))
          const extra=(prev?.routes||[]).filter(r=>r&&typeof r.id==='string'&&r.id.startsWith('custom_')&&!have.has(r.id))
          return extra.length?{...base,routes:[...base.routes,...extra.map(r=>({...r}))]}:base
        }
        const chooseMode=(mode,reset=false)=>{
          if(mode===draft.mode&&!reset)return
          setBulk({})
          const saved=state.savedModes?.[mode]
          edit(keepCustoms(saved ?? (mode==='custom'&&!reset?{...draft,mode}:routeTemplate(mode,models,t,draft)),draft))
        }
        const isDirty=dirty.current
        function toolbar(){
          return h('header',{className:'toolbar'},
            h('div',{className:'flex'},h('h2',null,t('title')),state&&h('span',{className:state.enabled?'pill state':'pill dim'},(state.enabled?'● ':'○ ')+t(!state.globalEnabled?'globalOff':!state.sessionEnabled?'sessionOff':state.enabled?'on':'off')),
              // 放弃修改：run() 在 :265 同步捕获 dirtyAtStart，故必须先清脏再调用，回填分支才会真正载入服务端值。
              button(t('discard'),()=>{dirty.current=false;void run('get')},{className:'push'}),
              button(t('refresh'),()=>run('get'))),
            state&&h('p',{className:'dim'},t('active')+' · '+(state.activeMode?t(state.activeMode):t('undecided'))+'　'+t('current')+' · '+[state.current?.provider,state.current?.model].filter(Boolean).join(' / ')),
            draft&&h('div',{className:'flex actions'},h('span',null,t('draft')+' · '+t(draft.mode),isDirty&&h('small',{className:'warn'},' · '+t('dirty'))),
              button(t('disable'),()=>run('disable'),{className:'push danger',disabled:!state.registered}),button(t('save'),()=>run('save')),button(t('enable'),()=>run('enable'),{className:'primary',disabled:!state.globalEnabled||!state.sessionEnabled})),
            pending&&h('progress',null),error&&h('p',{className:'warn bar error',role:'alert'},error),note&&h('p',{className:'bar info',role:'status'},note))
        }
        function presets(){
          return h('div',{className:'grid'},modeNames.map(mode=>button(h(React.Fragment,null,h('strong',null,t(mode)),h('small',null,mode==='custom'?t('keepRoutes'):state.savedModes?.[mode]?t('savedPreset'):limitText(presetLimits[mode]))),()=>chooseMode(mode),{key:mode,'aria-pressed':draft.mode===mode})))
        }
        function routeTools(){
          return h('div',{className:'flex tools'},h('h3',null,t('route')+' · '+rows.filter(r=>r.enabled).length+' / '+rows.length+' '+t('toggle')),
            state.activeMode&&state.activeConfig&&button(t('loadActive'),()=>edit(state.activeConfig),{className:'push'}),
            button(t('reset'),()=>chooseMode(draft.mode,true),{className:state.activeMode?'':'push'}),
            button(t('upload'),()=>upload.current?.click()),h('input',{hidden:true,type:'file',accept:'application/json,.json',ref:upload,onChange:load}),button(t('download'),download))
        }
        return h('div',{className:'sv-mode'},h('main',null,h('fieldset',{disabled:pending},toolbar()),
          issues.length>0&&h('details',{className:'diagnostics'},
            h('summary',null,t('debugTitle')+' ('+issues.length+') · '+issues[0].stage+' · '+issues[0].code),
            h('p',{className:'dim'},t('debugHint')),
            h('textarea',{ref:box,readOnly:true,rows:5,style:{width:'100%'},'aria-label':t('debugTitle'),value:reportText(issues)}),
            button(t('copyDebug'),copyReport),h('span',{role:'status'},copyNote)),
          h('fieldset',{disabled:pending},
          draft&&h(React.Fragment,null,presets(),h('p',{className:'dim'},t('note')),
            !models.length&&h('div',{className:'empty'},h('b',null,t('emptyTitle')),state.listErrors?.map(e=>e.message).join(' · '),h('span',{className:'next'},t('emptyNext'))),
            batchTools(),routeTools(),hint&&h('p',{className:'bar info',role:'status'},hint),
            state.selectionState&&h('details',{className:'diagnostics'},h('summary',null,t('diagnostics')),diagnose(state.selectionState)),
            h('details',{className:'routes-group',open:true},h('summary',{className:'dim'},t('routesGroup')),rows.map(renderRoute)),button('+ '+t('add'),add,{disabled:rows.length>=64})))))
      }
      scope.slots.inject('conversation.view',()=>scope.slots.register({name:'conversation.view',id:PLUGIN_ID+':mode',order:20,label:()=>t('title')},
        ({sessionId})=>sessionId?h(Editor,{key:sessionId,sessionId}):null))
    }
    const PLUGIN_ID = '@local/dsh-supervisor'
    const STYLE_KEY = PLUGIN_ID + '/envelope.css'
    /** session 级 list 槽（list / session）。 */
    const SLOT_KEY = 'conversation.session.header.utilities'
    const ENTRY_ID = 'supervisor-envelope'
    const CHAT_KIND = 'supervisor-callback-hidden'
    /** 对话流分割线节点的自定义 kind（keyed 槽 conversation.chat.node 的注册键）。 */
    const DIVIDER_KIND = 'supervisor-receipt-divider'
    const CHAT_NODE_SLOT = 'conversation.chat.node'
    const CALLBACK_TAG = '<supervisor-callback>'
    const ENTER_MS = 180
    /**
     * 淡出开始时刻（从 toast 插入算起）。用户要求「新回执三秒之后就淡出」，
     * 因此停留时长 = FADE_START_MS - ENTER_MS：淡出在 t=3000ms 准点开始，
     * t=3240ms 完全透明；不是「入场 180ms 之后再停留 3000ms」（那会是 3.18s 才开始）。
     */
    const FADE_START_MS = 3000
    const HOLD_MS = FADE_START_MS - ENTER_MS
    const EXIT_MS = 240
    /**
     * 兜底移除时限：动画事件丢失（keyframes 被浏览器丢弃、DOM 重建、标签页节流）
     * 也必须移除，绝不让 toast「永远挂着」。比淡出结束多留 200ms。
     */
    const TOAST_TTL_MS = ENTER_MS + HOLD_MS + EXIT_MS + 200
    /**
     * CSS 动画名前缀。必须是合法 CSS 自定义标识符：PLUGIN_ID 含 `@` 与 `/`，
     * 直接拼成 `@keyframes @local/dsh-supervisor-in` 会被 CSS 解析器整条丢弃，
     * 动画不会运行、`animationend` 也永远不会触发（0.2.0 的实测根因）。
     */
    const ANIM_PREFIX = 'dsh-supervisor-envelope'
    const MAX_VISIBLE = 3
    const TERMINAL_STATUSES = ['done', 'failed', 'blocked', 'need-approval', 'aborted']
    const TERMINAL = new Set(TERMINAL_STATUSES)
    const STATUS_LABELS = {
      done: '完成',
      failed: '失败',
      blocked: '受阻',
      'need-approval': '待批准',
      aborted: '已中止',
      // watchdog 检查单不是子代理终态：用「待回报 / 超时提醒」两个独立标签，
      // 避免被读成「完成回执」。
      check: '待回报',
      reminder: '超时提醒',
    }
    /**
     * 宿主原生子代理通知的 source.kind（全部来自子代理的汇报/通知）：
     *   - agent-message / subagent-settled：dsh-subagent/src/continuation-messages.ts:15,30
     *   - team-message：dsh-agent-team/src/types.ts:121-127（历史 Team 信箱投递，
     *     发送方字段是 senderId 而非 senderSessionId）。
     * 其余宿主 MessageSourceMap kind（goal/agent-instructions/compact-checkpoint/
     * session-reference/skill-invocation/skill-catalog/model/tool/system-prompt）是系统注入，不是子代理汇报，不纳入。
     */
    const HOST_NOTICE_KINDS = new Set(['agent-message', 'subagent-settled', 'team-message'])
    /** subagent-settled 的 stopReason → 回执状态；未知原因保持非终态（不弹、只分割线）。 */
    const STOP_STATUS = { completed: 'done', aborted: 'aborted', error: 'failed', 'max-tokens': 'failed', refusal: 'failed' }
    /**
     * 主管会话集合：组件渲染/面板扫描登记（notify.mjs 只向主管会话投递回执）。
     * 仅用于面板 collectHostNotices 的会话过滤；chat claim 的归属判据见 senderIsSubagent
     * （真实宿主事件无 sessionId，不能靠本集合 gate match）。
     */
    const supervisorSessions = new Set()
    function markSupervisor(sessionId) {
      if (typeof sessionId === 'string' && sessionId !== '') supervisorSessions.add(sessionId)
    }
    /** 每个会话组默认列出的回执条数；更早的回执只报数量，不打破新→旧顺序。 */
    const GROUP_VISIBLE = 3
    /** 收拢态摘要截断上限（与 supervisor-panel formatReceipt 相同，不得提高）。 */
    const SUMMARY_LIMIT = 200

    /* ---------------------------------------------------------------- *
     * 回执解析与主管识别 —— 与 dsh-supervisor-ui/lib/supervisor-session.js
     * 同源拷贝（该文件是权威来源；改那边须同步这里）。
     * ---------------------------------------------------------------- */

    /**
     * 回执标签：
     *   - supervisor-callback / supervisor-eviction：dsh-supervisor/src/notify.mjs 投递，
     *     文本自带标签，source.kind 固定为 'supervisor-callback'。
     *   - supervisor-check / supervisor-reminder：watchdog 的检查单/再提醒
     *     （dsh-supervisor/src/watchdog.mjs:149 renderCheckRequest、:170 renderReminder）。
     *     它们同样经 deliverToAgent 以 user 消息投递（source.kind 也是
     *     'supervisor-callback'），因此必须按正文首标签识别，不能只看 source.kind。
     */
    const RECEIPT_TAGS = Object.freeze(['supervisor-callback', 'supervisor-eviction', 'supervisor-check', 'supervisor-reminder'])
    const CHECK_TAG = 'supervisor-check'
    const REMINDER_TAG = 'supervisor-reminder'
    /** 检查单/再提醒在面板里的独立状态键（不是子代理终态）。 */
    const CHECK_STATUS = 'check'
    const REMINDER_STATUS = 'reminder'

    /** 读取一行 `标签：值`（notify.mjs 用全角冒号）。 */
    function receiptField(body, label) {
      const match = new RegExp('^' + label + '：(.*)$', 'm').exec(body)
      return match === null ? '' : match[1].trim()
    }

    /** 标签 → 回执 kind；callback / eviction 之外的 watchdog 文本用独立 kind。 */
    function receiptKindFromTag(tag) {
      if (tag === 'supervisor-eviction') return 'eviction'
      if (tag === CHECK_TAG) return 'check'
      if (tag === REMINDER_TAG) return 'reminder'
      return 'callback'
    }

    /** 正文首标签是 watchdog 检查单/提醒时返回独立状态键，否则 ''。 */
    function watchdogStatus(text) {
      const head = String(text || '').trimStart()
      if (head.indexOf('<' + CHECK_TAG + '>') === 0) return CHECK_STATUS
      if (head.indexOf('<' + REMINDER_TAG + '>') === 0) return REMINDER_STATUS
      return ''
    }

    /** 把一个事件的文本内容拼出来；只认 user/message。 */
    function receiptText(event) {
      if (!event || typeof event !== 'object' || event.type !== 'user/message') return ''
      const data = event.data
      if (!data || typeof data !== 'object') return ''
      const content = Array.isArray(data.content)
        ? data.content
        : (data.message && Array.isArray(data.message.content) ? data.message.content : [])
      let text = ''
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type !== 'text' && block.kind !== 'text') continue
        if (typeof block.text === 'string') text += block.text
      }
      return text
    }

    /** 本事件是否是一条回执（source.kind 命中，或文本以回执标签开头）。 */
    function isReceiptEvent(event) {
      if (!event || typeof event !== 'object' || event.type !== 'user/message') return false
      const data = event.data
      const kind = data && data.source && typeof data.source.kind === 'string' ? data.source.kind : ''
      if (RECEIPT_TAGS.indexOf(kind) >= 0) return true
      const text = receiptText(event).trimStart()
      for (const tag of RECEIPT_TAGS) {
        if (text.indexOf('<' + tag + '>') === 0) return true
      }
      return false
    }

    /** 解析一段回执文本；没有对应标签时返回 null。 */
    function parseReceipt(text, tag) {
      const open = '<' + tag + '>'
      const close = '</' + tag + '>'
      const start = text.indexOf(open)
      if (start < 0) return null
      const end = text.indexOf(close, start + open.length)
      const body = text.slice(start + open.length, end < 0 ? text.length : end)

      const [head, ...sections] = body.split(/^##[ \t]+(结果摘要|说明|details|详情|建议动作)[ \t]*\r?$/im)
      const childLine = receiptField(head, '下属会话')
      const childMatch = /^(\S+?)(?:（(.*)）)?$/.exec(childLine)
      const fields = {}
      for (let i = 0; i < sections.length; i += 2) fields[sections[i].toLowerCase()] = sections[i+1].trim()
      return {
        raw: text,
        details: fields.details || fields['详情'] || '',
        action: fields['建议动作'] || '',
        tag,
        kind: receiptKindFromTag(tag),
        childId: childMatch === null ? childLine : childMatch[1],
        name: childMatch === null || childMatch[2] === undefined ? '' : childMatch[2],
        status: receiptField(head, '状态'),
        reason: receiptField(head, '原因'),
        title: receiptField(head, '标题'),
        task: receiptField(head, '任务'),
        summary: fields['结果摘要'] || receiptField(head, '结果摘要') || fields['说明'] || '',
      }
    }

    /** 读取 watchdog 检查单块里的一行 `- 标签：值`（全角/半角冒号都认）。 */
    function bulletField(block, label) {
      const match = new RegExp('^[ \\t]*[-*][ \\t]*' + label + '[：:](.*)$', 'm').exec(block)
      return match === null ? '' : match[1].trim()
    }

    /**
     * 解析 `<supervisor-check>`：一条消息最多含 3 张检查单（renderCheckRequest），
     * 每张各自成一条回执（同一 seq 用 instance 区分稳定键），随后按 childId 归组。
     */
    function parseCheckReceipts(text, tag) {
      const open = '<' + tag + '>'
      const close = '</' + tag + '>'
      const start = text.indexOf(open)
      if (start < 0) return []
      const end = text.indexOf(close, start + open.length)
      const body = text.slice(start + open.length, end < 0 ? text.length : end)
      const blocks = body.split(/^###[ \t]+检查单[ \t]+\d+[ \t]*\/[ \t]*\d+[ \t]*\r?$/m)
      const sections = blocks.length > 1 ? blocks.slice(1) : [body]
      const receipts = []
      for (const block of sections) {
        const childLine = bulletField(block, '下属会话')
        const childMatch = /^(\S+?)(?:（(.*)）)?$/.exec(childLine)
        const rawTitle = bulletField(block, '标题')
        // watchdog 对无标题写 '(未命名)'；统一成空串，交给面板回落「未命名任务」。
        const title = rawTitle === '(未命名)' || rawTitle === '（未命名）' ? '' : rawTitle
        const wait = bulletField(block, '已等待')
        const attemptMatch = /^[ \t]*[-*][ \t]*第[ \t]*(\d+)[ \t]*次提醒/m.exec(block)
        const attempt = attemptMatch === null ? '' : attemptMatch[1]
        const parts = []
        if (wait) parts.push('已等待 ' + wait)
        if (attempt) parts.push('第 ' + attempt + ' 次提醒')
        receipts.push({
          raw: text,
          details: '',
          action: '',
          tag,
          kind: receiptKindFromTag(tag),
          status: CHECK_STATUS,
          checkId: bulletField(block, '检查单 ID'),
          childId: childMatch === null ? childLine : childMatch[1],
          name: childMatch === null || childMatch[2] === undefined ? '' : childMatch[2],
          title,
          reason: '',
          task: '',
          summary: parts.join(' · '),
          instance: receipts.length,
        })
      }
      return receipts
    }

    /**
     * 解析 `<supervisor-reminder>`：每行 `- <检查单 ID> · 下属 <会话> · 已等待 N 分钟 · 第 N 次提醒`
     * 拆成一条回执；解析不到任何行时保留整段为单条，避免丢信号。
     */
    function parseReminderReceipts(text, tag) {
      const open = '<' + tag + '>'
      const close = '</' + tag + '>'
      const start = text.indexOf(open)
      if (start < 0) return []
      const end = text.indexOf(close, start + open.length)
      const body = text.slice(start + open.length, end < 0 ? text.length : end)
      const receipts = []
      for (const line of body.split(/\r?\n/)) {
        const match = /^[ \t]*[-*][ \t]*(\S+)[ \t]*·[ \t]*下属[ \t]+(\S+?)[ \t]*·[ \t]*已等待[ \t]+(\d+)[ \t]*分钟[ \t]*·[ \t]*第[ \t]+(\d+)[ \t]*次提醒/.exec(line)
        if (match === null) continue
        receipts.push({
          raw: text,
          details: '',
          action: '',
          tag,
          kind: receiptKindFromTag(tag),
          status: REMINDER_STATUS,
          checkId: match[1],
          childId: match[2],
          name: '',
          title: '',
          reason: '',
          task: '',
          summary: '已等待 ' + match[3] + ' 分钟 · 第 ' + match[4] + ' 次提醒',
          instance: receipts.length,
        })
      }
      if (receipts.length === 0) {
        receipts.push({
          raw: text, details: '', action: '',
          tag,
          kind: receiptKindFromTag(tag),
          status: REMINDER_STATUS,
          checkId: '', childId: '', name: '', title: '', reason: '', task: '',
          summary: body.trim().replace(/\s+/g, ' ').slice(0, SUMMARY_LIMIT),
          instance: 0,
        })
      }
      return receipts
    }

    /**
     * 合并投递（src/inbox.mjs:28 把多条回执的 short 用 \n 拼进同一条消息）时，一条消息里会有
     * 多个 `<tag>…</tag>` 块：逐块解析、全部产出，避免只显示第一条。
     * 只有一块时行为与旧 parseReceipt 完全一致：raw 仍是整条消息，且不写 instance（稳定键不变）。
     */
    function parseTaggedReceipts(text, tag) {
      const open = '<' + tag + '>'
      const close = '</' + tag + '>'
      const receipts = []
      let from = 0
      for (;;) {
        const start = text.indexOf(open, from)
        if (start < 0) break
        const end = text.indexOf(close, start + open.length)
        const block = text.slice(start, end < 0 ? text.length : end + close.length)
        const receipt = parseReceipt(block, tag)
        if (receipt !== null) {
          receipt.raw = text
          receipts.push(receipt)
        }
        if (end < 0) break
        from = end + close.length
      }
      if (receipts.length > 1) receipts.forEach((receipt, index) => { receipt.instance = index })
      return receipts
    }

    /** 按标签解析全部回执；watchdog 检查单/提醒可能一消息多条。 */
    function parseReceipts(text, tag) {
      if (tag === CHECK_TAG) return parseCheckReceipts(text, tag)
      if (tag === REMINDER_TAG) return parseReminderReceipts(text, tag)
      return parseTaggedReceipts(text, tag)
    }

    /** 从本会话的事件窗口里收集回执（按事件顺序，拒收错标 sessionId 的事件）。 */
    function collectReceipts(entries, sessionId) {
      const receipts = []
      if (!Array.isArray(entries)) return receipts
      for (const entry of entries) {
        const event = entry && typeof entry === 'object' && entry.event !== undefined ? entry.event : entry
        if (!isReceiptEvent(event)) continue
        if (sessionId && [entry.sessionId, event.sessionId, event.data?.sessionId].some(id => id != null && id !== sessionId)) continue
        const text = receiptText(event)
        const seq = typeof event.seq === 'number' ? event.seq : receipts.length
        const time = typeof event.time === 'number' ? event.time : 0
        let matched = false
        for (const tag of RECEIPT_TAGS) {
          const parsed = parseReceipts(text, tag)
          if (parsed.length === 0) continue
          matched = true
          for (const receipt of parsed) {
            receipt.seq = seq
            receipt.time = time
            receipts.push(receipt)
          }
        }
        if (!matched) {
          // source.kind 命中但文本里没有标签：仍然记一条，保留原文，不丢信号。
          const kind = event.data && event.data.source && typeof event.data.source.kind === 'string'
            ? event.data.source.kind
            : 'supervisor-callback'
          receipts.push({
            raw: text, details: '', action: '',
            tag: kind,
            kind: receiptKindFromTag(kind),
            childId: '',
            name: '',
            status: '',
            reason: '',
            title: '',
            task: '',
            summary: text.trim().slice(0, 200),
            seq,
            time,
          })
        }
      }
      return receipts
    }

    /** 启发式判定：只有本会话出现过回执才敢说是主管会话（true / null，永不 false）。 */
    function detectSupervisorSession(receipts) {
      return Array.isArray(receipts) && receipts.length > 0 ? true : null
    }

    /* ---------------------------------------------------------------- *
     * 样式
     * ---------------------------------------------------------------- */

    const LAYER_CSS = [
      '[data-supervisor-envelope-layer] {',
      '  position: fixed;',
      '  top: 64px;',
      '  left: 16px;',
      '  max-width: calc(100vw - 32px);',
      '  z-index: 2147483000;',
      '  display: flex;',
      '  flex-direction: column;',
      '  align-items: flex-start;',
      '  gap: 8px;',
      '  pointer-events: none;',
      '}',
      '@keyframes ' + ANIM_PREFIX + '-in {',
      '  from { opacity: 0; transform: translateY(-6px); }',
      '  to { opacity: 1; transform: translateY(0); }',
      '}',
      '[data-supervisor-envelope-toast] {',
      '  box-sizing: border-box;',
      '  width: 320px;',
      '  max-width: calc(100vw - 32px);',
      '  padding: 8px 12px;',
      '  border: 1px solid rgba(28, 35, 48, 0.24);',
      '  border-radius: 10px;',
      '  background: Canvas;',
      '  color: CanvasText;',
      '  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.22);',
      '  font-size: 12px;',
      '  line-height: 1.5;',
      '  pointer-events: auto; cursor: pointer; text-align: left;',
      '  animation: ' + ANIM_PREFIX + '-in ' + ENTER_MS + 'ms ease-out, ' + ANIM_PREFIX + '-out ' + EXIT_MS + 'ms ease-in ' + FADE_START_MS + 'ms forwards;',
      '  animation-play-state: running;',
      '}',
      '@keyframes ' + ANIM_PREFIX + '-out { from { opacity: 1 } to { opacity: 0 } }',
      // 不做 hover/focus 暂停：用户要求「3 秒后淡出」，暂停会让指针停在浮层上时无限延长；
      // 且点击已打开回执面板，3 秒内仍可点。需要细读时面板里保留完整回执。
      '[data-supervisor-envelope-toast] .title { font-weight: 600; }',
      '[data-supervisor-envelope-toast] .body { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; overflow-wrap: anywhere; white-space: pre-line; }',
      '[data-supervisor-envelope-badge] {',
      '  pointer-events: auto;',
      '  display: inline-flex;',
      '  align-items: center;',
      '  gap: 6px;',
      '  margin: 0;',
      '  padding: 3px 8px;',
      '  border: 0;',
      '  border-radius: var(--dsw-radius-md, 6px);',
      '  background: transparent;',
      '  color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, currentColor 68%, transparent)));',
      '  font: inherit;',
      '  font-size: 12px;',
      '  line-height: 1.4;',
      '  cursor: pointer;',
      '  box-shadow: none;',
      '  -webkit-tap-highlight-color: transparent;',
      '  transition: background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;',
      '}',
      '[data-supervisor-envelope-badge] .badge-icon { display: inline-flex; align-items: center; font-size: 13px; line-height: 1; }',
      '[data-supervisor-envelope-badge] .badge-label { letter-spacing: 0.01em; }',
      '[data-supervisor-envelope-badge]:hover {',
      '  background: var(--dsw-alias-interactive-bg-hover, var(--accent, color-mix(in srgb, currentColor 12%, transparent)));',
      '  color: var(--dsw-alias-label-primary, var(--accent-foreground, CanvasText));',
      '}',
      '[data-supervisor-envelope-badge]:active {',
      '  background: var(--dsw-alias-interactive-bg-active, var(--accent, color-mix(in srgb, currentColor 18%, transparent)));',
      '}',
      '[data-supervisor-envelope-badge]:focus-visible {',
      '  outline: none;',
      '  box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary, var(--ring, color-mix(in srgb, currentColor 55%, transparent)));',
      '}',
      '[data-supervisor-envelope-panel] {',
      '  pointer-events: auto;',
      '  box-sizing: border-box;',
      '  width: 380px;',
      '  max-width: calc(100vw - 32px);',
      '  max-height: min(60vh, 520px);',
      '  overflow: auto;',
      '  padding: 12px 14px;',
      '  border: 1px solid var(--dsw-alias-border-l2, var(--border, color-mix(in srgb, CanvasText 18%, transparent)));',
      '  border-radius: var(--dsw-radius-lg, 12px);',
      '  background: var(--dsw-alias-bg-overlay, var(--popover, var(--card, Canvas)));',
      '  color: var(--dsw-alias-label-primary, var(--card-foreground, CanvasText));',
      '  box-shadow: 0 16px 40px -12px color-mix(in srgb, CanvasText 28%, transparent), 0 2px 8px -2px color-mix(in srgb, CanvasText 12%, transparent);',
      '  font-size: 12px;',
      '  line-height: 1.5;',
      '}',
      '[data-supervisor-envelope-panel] pre {',
      '  margin: 6px 0 0;',
      '  white-space: pre-wrap;',
      '  word-break: break-word;',
      '  font: inherit;',
      '  font-size: 11px;',
      '  font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);',
      '}',
      '[data-supervisor-envelope-panel] .panel-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; padding-bottom: 8px; margin-bottom: 2px; border-bottom: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, CanvasText 10%, transparent)); }',
      '[data-supervisor-envelope-panel] .panel-title { font-size: 13px; font-weight: 600; letter-spacing: 0.01em; }',
      '[data-supervisor-envelope-panel] .panel-sub { color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); font-size: 11px; overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .sid { padding: 1px 4px; border-radius: 4px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, CanvasText 6%, transparent)); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace); font-size: 10.5px; }',
      '[data-supervisor-envelope-panel] .panel-empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 20px 8px 16px; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); }',
      '[data-supervisor-envelope-panel] .empty-icon { font-size: 18px; opacity: 0.55; }',
      '[data-supervisor-envelope-panel] .group { border: 1px solid var(--dsw-alias-border-l1, var(--border, color-mix(in srgb, CanvasText 12%, transparent))); border-radius: var(--dsw-radius-md, 8px); padding: 8px; margin-top: 10px; background: var(--dsw-alias-bg-layer-2, color-mix(in srgb, CanvasText 4%, transparent)); }',
      '[data-supervisor-envelope-panel] .group-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; font-weight: 600; margin-bottom: 4px; overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .group-identity { min-width: 0; }',
      '[data-supervisor-envelope-panel] .group-title { display: block; font-weight: 600; line-height: 1.45; overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .group-icon { margin-right: 4px; opacity: 0.72; }',
      '[data-supervisor-envelope-panel] .group-name { margin-top: 1px; font-weight: 400; font-size: 11px; line-height: 1.35; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); overflow-wrap: anywhere; }',
      '[data-supervisor-envelope-panel] .group-count { font-weight: 400; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); white-space: nowrap; }',
      '[data-supervisor-envelope-panel] .group-more { margin-top: 4px; padding: 4px 6px 0; border-top: 1px dashed var(--dsw-alias-border-l1, color-mix(in srgb, CanvasText 14%, transparent)); font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 62%, transparent))); }',
      '[data-supervisor-envelope-panel] .receipt { display: block; width: 100%; box-sizing: border-box; text-align: left; font: inherit; color: inherit; background: transparent; border: 0; border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, CanvasText 10%, transparent)); border-radius: 6px; padding: 6px; cursor: pointer; transition: background-color 120ms ease; }',
      '[data-supervisor-envelope-panel] .receipt:first-of-type { border-top: 0; }',
      '[data-supervisor-envelope-panel] .receipt:hover { background: var(--dsw-alias-interactive-bg-hover, var(--accent, color-mix(in srgb, currentColor 8%, transparent))); }',
      '[data-supervisor-envelope-panel] .receipt:focus-visible { outline: none; box-shadow: 0 0 0 2px var(--dsw-alias-brand-primary, var(--ring, color-mix(in srgb, currentColor 45%, transparent))); }',
      '[data-supervisor-envelope-panel] .row-head { display: flex; align-items: center; gap: 6px; margin-bottom: 2px; }',
      '[data-supervisor-envelope-panel] .status { padding: 0 6px; border-radius: 999px; border: 1px solid color-mix(in srgb, currentColor 30%, transparent); background: color-mix(in srgb, currentColor 8%, transparent); font-size: 11px; font-weight: 500; line-height: 1.6; white-space: nowrap; }',
      '[data-supervisor-envelope-panel] .status[data-status="done"] { color: var(--dsw-alias-state-success-primary, #1a7f37); }',
      '[data-supervisor-envelope-panel] .status[data-status="failed"] { color: var(--dsw-alias-state-error-primary, #cf222e); }',
      '[data-supervisor-envelope-panel] .status[data-status="blocked"], [data-supervisor-envelope-panel] .status[data-status="need-approval"] { color: var(--dsw-alias-state-warn-primary, #9a6700); }',
      '[data-supervisor-envelope-panel] .status[data-status="eviction"] { color: var(--dsw-alias-label-secondary, #57606a); }',
      // 检查单提醒 ≠ 完成回执：实底浮层 + 主题 brand/warn 前景 + 左侧色条，
      // 保证 11px 徽章在浅色会话组背景上也达到 ≥4.5:1。
      '[data-supervisor-envelope-panel] .status[data-status="check"], [data-supervisor-envelope-panel] .status[data-status="reminder"] { background: var(--dsw-alias-bg-overlay, #fff); }',
      // 60% 品牌色 + 40% label-primary：浅色下约 7.6:1（纯品牌色对白底仅 4.50），
      // 深色约 8.1:1；品牌感保留，同时给 11px 徽章留足对比度余量。
      '[data-supervisor-envelope-panel] .status[data-status="check"] { color: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b6cf6) 60%, var(--dsw-alias-label-primary, CanvasText)); border-style: dashed; }',
      '[data-supervisor-envelope-panel] .status[data-status="reminder"] { color: var(--dsw-alias-state-warn-primary, #9a6700); }',
      '[data-supervisor-envelope-panel] .receipt[data-kind="check"] { box-shadow: inset 3px 0 0 var(--dsw-alias-brand-primary, #3b6cf6); padding-left: 9px; }',
      '[data-supervisor-envelope-panel] .receipt[data-kind="reminder"] { box-shadow: inset 3px 0 0 var(--dsw-alias-state-warn-primary, #9a6700); padding-left: 9px; }',
      '[data-supervisor-envelope-panel] .time { margin-left: auto; color: var(--dsw-alias-label-secondary, var(--muted-foreground, color-mix(in srgb, CanvasText 55%, transparent))); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }',
      '[data-supervisor-envelope-panel] .clamp4 { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden; overflow-wrap: anywhere; white-space: pre-line; }',
      // 零流高：分割线只是视觉标记。若它占 19.4px 流高，贴底跟随时每次回执到达都会撑高滚动列，
      // 触发 ScrollFollow 的 onResize→followTail 立即跳到底，视觉上就是聊天区“往上漂”一格。
      // 元素自身高度 0，内部 .row 绝对定位居中渲染，既保留可见的「细线 + 回执」，又不参与撑高。
      '[data-supervisor-envelope-divider] { position: relative; display: block; height: 0 !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; border: 0; font-size: 11px; line-height: 1.4; color: CanvasText; opacity: 0.72; user-select: none; overflow: visible; }',
      // 宿主为每个 chat 节点自动包一层 .flowItem（display:block; margin-top:4px，由框架 CSS 定死）。
      // 只把自己的元素压成 0 高还不够，这层包装的 4px 外边距仍会让滚动列每次 +4px。
      // 用结构选择器（不依赖 CSS Module 的哈希类名）把仅包裹本分割线的那层包装归零。
      // 主选择器：仅当宿主仍按 div>[data-slot]>.divider 包装时生效。
      'div:has(> [data-slot="conversation.chat.node"] > [data-supervisor-envelope-divider]) { margin: 0 !important; height: 0 !important; min-height: 0 !important; padding: 0 !important; }',
      // 兜底降级（不依赖 :has）：自身零流高已保证可见内容不被撑开；contain:layout 隔离内部
      // 绝对定位对父级布局的参与，宿主把包装层换成任意层级时最坏只是多 4px 滚动余量，不会错位。
      '[data-supervisor-envelope-divider] { contain: layout style; }',

      '[data-supervisor-envelope-divider] .row { position: absolute; left: 0; right: 0; top: 0; display: flex; align-items: center; gap: 8px; transform: translateY(-50%); pointer-events: none; }',
      // 虚线：height 0 + border-top 1px dashed，仍由 flex:1 占据 label 左侧全部空间。
      // 「回执」贴右端（padding-right 0），第二条线由下一条规则隐藏，只留一条可见虚线。
      '[data-supervisor-envelope-divider] .line { flex: 1 1 auto; height: 0; border-top: 1px dashed currentColor; background: none; opacity: 0.45; }',
      '[data-supervisor-envelope-divider] .line + .label + .line { display: none; }',
      '[data-supervisor-envelope-divider] .label { flex: 0 0 auto; white-space: nowrap; padding: 0 0 0 8px; background: var(--dsw-alias-bg-primary, Canvas); }',
      '[data-supervisor-envelope-divider][data-status="check"], [data-supervisor-envelope-divider][data-status="reminder"] { opacity: 1; }',
      '[data-supervisor-envelope-divider][data-status="check"] .label { color: color-mix(in srgb, var(--dsw-alias-brand-primary, #3b6cf6) 60%, var(--dsw-alias-label-primary, CanvasText)); font-weight: 600; }',
      '[data-supervisor-envelope-divider][data-status="reminder"] .label { color: var(--dsw-alias-state-warn-primary, #9a6700); font-weight: 600; }',
    ].join('\n')

    /**
     * 统一样式表：浮层 CSS 与模式页 CSS 合成一张 <style>，全文档只注入一次。
     *
     * 幂等策略（三层，按代价从低到高）：
     *  1. 模块级 refCount：本模块自身只创建一张表；mountStyle/unmountStyle 增减引用计数，
     *     计数归零才移除，因此 React 严格模式的双次 effect、多实例挂载都不会重复插入。
     *  2. DOM 反查：热更新 / 二次 apply 时内存计数可能清零，但 head 里已有表且内容一致
     *     （data-css-hash 比对）时直接复用它，不再插入第二份。
     *  3. 旧标签清理：历史上按 data-plugin-css 注入的旧表（可能多份）一并移除，保证最终只有一份。
     * 内容变化（hash 不同）时原地替换 textContent，而不是追加新标签。
     */
    const styleState = { refs: 0, tag: null, hash: '' }
    function cssHash(text) {
      let hash = 2166136261
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 16777619) >>> 0
      }
      return hash.toString(36)
    }
    function dropLegacyStyles() {
      for (const stale of document.querySelectorAll('style[data-plugin-css="' + STYLE_KEY + '"]')) stale.remove()
    }
    function applyStyleText(text) {
      const hash = cssHash(text)
      if (styleState.tag && styleState.tag.isConnected) {
        if (styleState.hash !== hash) {
          styleState.tag.textContent = text
          styleState.tag.dataset.cssHash = hash
          styleState.hash = hash
        }
        return styleState.tag
      }
      const existing = document.head && document.head.querySelector('style[data-plugin-style="' + PLUGIN_ID + '"]')
      if (existing && existing.dataset.cssHash === hash) {
        styleState.tag = existing
        styleState.hash = hash
        return existing
      }
      const tag = existing || document.createElement('style')
      tag.dataset.plugin = PLUGIN_ID
      tag.dataset.pluginStyle = PLUGIN_ID
      tag.dataset.cssHash = hash
      tag.textContent = text
      if (!existing) document.head.appendChild(tag)
      styleState.tag = tag
      styleState.hash = hash
      return tag
    }

    function mountStyle() {
      if (typeof document === 'undefined' || !document.head) return function noop() {}
      dropLegacyStyles()
      styleState.refs += 1
      applyStyleText(LAYER_CSS + '\n' + MODE_CSS)
      let released = false
      return function unmountStyle() {
        if (released) return
        released = true
        styleState.refs -= 1
        if (styleState.refs > 0) return
        styleState.refs = 0
        const tag = styleState.tag
        styleState.tag = null
        styleState.hash = ''
        if (tag && tag.isConnected) tag.remove()
      }
    }

    /* ---------------------------------------------------------------- *
     * 聊天流摘除（exclusive chat 定义）
     * ---------------------------------------------------------------- */

    /** content 可能是字符串或分片数组；统一取纯文本。 */
    function extractText(content) {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      let out = ''
      for (const part of content) {
        if (typeof part === 'string') out += part
        else if (part && typeof part.text === 'string') out += part.text
      }
      return out
    }

    /** `状态：done / stopReason` → `done`。取不到返回 ''（非终态，只计数）。 */
    function readStatus(text) {
      const matched = /^[ \t]*状态[:：][ \t]*([^\s/]+)/m.exec(String(text || ''))
      return matched === null ? '' : String(matched[1]).toLowerCase()
    }

    /** 双重判据：source.kind === 'supervisor-callback' 或文本以标签开头。 */
    function readReceipt(event) {
      try {
        if (!event || event.type !== 'user/message') return null
        const data = event.data || {}
        const message = data.message && typeof data.message === 'object' ? data.message : {}
        const source = data.source || message.source || {}
        // 与 receiptText 同规：兼容 data.content 与 data.message.content 两种历史形状。
        let text = extractText(data.content)
        if (text === '') text = extractText(message.content)
        // watchdog 检查单/提醒也经 deliverToAgent 投递（source.kind 仍是
        // supervisor-callback），所以 claim 判据必须包含正文首标签。
        const watchdog = watchdogStatus(text)
        const kindHit = source.kind === 'supervisor-callback'
        const tagHit = text.trimStart().startsWith(CALLBACK_TAG) || watchdog !== ''
        if (!kindHit && !tagHit) return null
        const rawId = data.id !== undefined && data.id !== null ? data.id
          : (message.id !== undefined && message.id !== null ? message.id : event.seq)
        return {
          id: String(rawId),
          seq: Number(event.seq) || 0,
          status: watchdog || readStatus(text),
          kind: watchdog || 'callback',
          text,
          at: Date.now(),
        }
      } catch {
        return null
      }
    }

    /**
     * 宿主原生子代理通知（首帧即 claim，杜绝原始卡片闪现）：
     *   - agent-message：createAgentMessage 在正文前加 "Agent X sent a message: " 前缀
     *     （continuation-messages.ts:71），标签判据必然落空，只能按 source.kind + 发送方归属 claim。
     *   - subagent-settled：createSettlementMessage 的完成通知（continuation-messages.ts:168-174），
     *     runtime 子代理终结通知只投递给该子代理的主管 → 形状判据无条件 claim，零异步依赖。
     *   - team-message：Team 信箱投递（dsh-agent-team/src/types.ts:121-127），发送方可能是
     *     根会话（团队成员），只按正证据 claim，不做缺席推断。
     * 归属判据（真实宿主 SessionEvent 无 sessionId 字段，dsh-session/src/types.ts:506-529；
     * match 也只收 event，event-registry.ts:79）：
     *   ① sessions.list.byId[sender].origin==='subagent'（service.ts:36）；
     *   ② sessions.subagentAddress(sender) 已知子代理地址（service.ts:356-358，同步、无需 open）；
     *   ③ 仅 agent-message：list.phase==='ready' 且 sender 不在 byId ⇒ 非根会话即子代理。
     *      闪现根因：切换到主管会话首帧，子代理行可能尚未进 byId（projectList 依赖父会话
     *      projection/catalog 异步补齐，service.ts:638-711），①②落空；ready 列表含全部根会话，
     *      缺席者必为子代理，兜底保证首帧 claim。已知非 subagent 发送方（lead，在 byId）→ 不 claim，
     *      子代理会话收 lead 消息保留原始卡。phase==='pending'（首载列表未到）不做缺席推断。
     */
    function noticeSender(source) {
      const sender = source.senderSessionId !== undefined && source.senderSessionId !== null
        ? source.senderSessionId : source.senderId
      return typeof sender === 'string' ? sender : ''
    }
    /**
     * 宿主英文通知正文里的 agent 名：
     * "Background subagent <name> finished/was stopped/ran out... "（continuation-messages.ts）。
     * 该通知没有「标题：」行，名字只能在正文首行解析。
     */
    function hostNoticeAgentName(text) {
      const match = /^Background subagent\s+(\S+?)\s+(?:finished|was stopped|ran out|declined|failed|ended)\b/.exec(String(text || '').trim())
      return match === null ? '' : match[1]
    }
    /**
     * 派发元数据：父会话投影 subagentCatalog 的 label/name 最权威（持久化、重启后仍在），
     * 其次子会话自身 subagent 投影的 label。取不到时返回空串，由 UI 回落「未命名任务」。
     */
    function subagentMeta(sessions, parentSessionId, childId) {
      const meta = { title: '', name: '' }
      if (!sessions || !sessions.list || typeof sessions.list.getSnapshot !== 'function') return meta
      if (typeof childId !== 'string' || childId === '') return meta
      try {
        const snapshot = sessions.list.getSnapshot()
        const projection = snapshot && snapshot.projectionsBySession
          ? snapshot.projectionsBySession[parentSessionId] : undefined
        const catalog = projection && projection.values ? projection.values.subagentCatalog : undefined
        if (Array.isArray(catalog)) {
          const entry = catalog.find(item => item && item.id === childId)
          if (entry) {
            return {
              title: typeof entry.label === 'string' ? entry.label : '',
              name: typeof entry.name === 'string' ? entry.name : '',
            }
          }
        }
        const row = snapshot && snapshot.byId ? snapshot.byId[childId] : undefined
        const identity = row && row.projectionValues ? row.projectionValues.subagent : null
        if (identity && typeof identity.label === 'string') meta.title = identity.label
      } catch { /* 投影未就绪：不阻塞渲染，标题回落到「未命名任务」 */ }
      return meta
    }
    function senderIsSubagent(senderSessionId, sessions) {
      try {
        if (typeof senderSessionId !== 'string' || senderSessionId === '') return false
        if (!sessions) return false
        if (typeof sessions.subagentAddress === 'function' && sessions.subagentAddress(senderSessionId)) return true
        if (!sessions.list || typeof sessions.list.getSnapshot !== 'function') return false
        const byId = sessions.list.getSnapshot().byId
        const summary = byId ? byId[senderSessionId] : undefined
        return !!summary && summary.origin === 'subagent'
      } catch {
        return false
      }
    }
    /** chat claim 与面板归组共用的归属判定，保证两处口径一致。 */
    function hostNoticeClaimed(source, sessions) {
      if (source.kind === 'subagent-settled') return true
      const sender = noticeSender(source)
      if (senderIsSubagent(sender, sessions)) return true
      if (source.kind === 'agent-message') {
        try {
          if (sessions && sessions.list && typeof sessions.list.getSnapshot === 'function') {
            const snap = sessions.list.getSnapshot()
            if (snap.phase === 'ready' && sender !== '' && snap.byId && !snap.byId[sender]) return true
          }
        } catch { /* 保守：不 claim */ }
      }
      return false
    }
    function readHostNotice(event, sessions = sessionsRef) {
      try {
        if (!event || event.type !== 'user/message') return null
        const data = event.data || {}
        const source = data.source || {}
        if (!HOST_NOTICE_KINDS.has(source.kind)) return null
        if (!hostNoticeClaimed(source, sessions)) return null
        const text = extractText(data.content)
        const rawId = data.id !== undefined && data.id !== null ? data.id : event.seq
        const status = source.kind === 'subagent-settled'
          ? (STOP_STATUS[source.stopReason] || '')
          : readStatus(text)
        return {
          id: String(rawId),
          seq: Number(event.seq) || 0,
          status,
          text,
          senderSessionId: noticeSender(source),
        }
      } catch {
        return null
      }
    }

    /** 主管会话面板补充：宿主原生通知按 senderSessionId 归组，与回执同列（不弹通知）。 */
    function collectHostNotices(entries, sessionId) {
      const notices = []
      if (!Array.isArray(entries) || !supervisorSessions.has(sessionId)) return notices
      for (const entry of entries) {
        const event = entry && typeof entry === 'object' && entry.event !== undefined ? entry.event : entry
        if (!event || event.type !== 'user/message') continue
        const data = event.data || {}
        const source = data.source || {}
        if (!HOST_NOTICE_KINDS.has(source.kind)) continue
        // 面板与 chat 同口径；sessions 不可用时（未 install）退化为形状判据——
        // 面板本就仅主管会话渲染（supervisorSessions gate），主管会话里的宿主通知必来自子代理。
        if (sessionsRef !== null && !hostNoticeClaimed(source, sessionsRef)) continue
        if (sessionId && [entry.sessionId, event.sessionId, data.sessionId].some(id => id != null && id !== sessionId)) continue
        const text = extractText(data.content)
        const childId = noticeSender(source)
        const meta = subagentMeta(sessionsRef, sessionId, childId)
        const status = source.kind === 'subagent-settled' ? (STOP_STATUS[source.stopReason] || '') : readStatus(text)
        notices.push({
          raw: text, details: '', action: '',
          tag: 'host-notice', kind: 'callback',
          childId,
          name: meta.name || hostNoticeAgentName(source.summary || text),
          title: meta.title,
          status, reason: '', task: '',
          summary: text.trim().slice(0, SUMMARY_LIMIT),
          seq: typeof event.seq === 'number' ? event.seq : notices.length,
          time: typeof event.time === 'number' ? event.time : 0,
        })
      }
      return notices
    }

    /* ---------------------------------------------------------------- *
     * 提示队列 / 摘要 / 分组
     * ---------------------------------------------------------------- */

    function resolveSessionId(props) {
      const source = props && typeof props === 'object' ? props : {}
      if (typeof source.sessionId === 'string' && source.sessionId !== '') return source.sessionId
      if (typeof source.envelopeSessionId === 'string' && source.envelopeSessionId !== '') {
        return source.envelopeSessionId
      }
      return ''
    }

    function statusLabel(status) {
      return STATUS_LABELS[status] || status || '回执'
    }

    /** `done / stopReason` → `done`；空值返回 ''。 */
    function normStatus(status) {
      return String(status || '').split(/[\s/]/)[0].toLowerCase()
    }

    /** 一条回执的稳定键（同一事件可含多种标签/多张检查单，故带 tag 与 instance）。 */
    function receiptKey(receipt) {
      const instance = typeof receipt.instance === 'number' ? '#' + receipt.instance : ''
      return receipt.seq + ':' + receipt.tag + instance
    }

    /** 浮层对齐会话标题栏徽章；左右各留 16px，窄屏不越出视口。 */
    function computeLayerPosition(rect, viewportWidth, viewportHeight) {
      const panelWidth = Math.min(380, Math.max(0, viewportWidth - 32))
      const maxLeft = Math.max(16, viewportWidth - panelWidth - 16)
      return {
        top: Math.max(16, Math.min(rect.bottom + 8, viewportHeight - 80)),
        left: Math.max(16, Math.min(rect.left, maxLeft)),
      }
    }

    // 原文不变；新格式优先展示任务与结果，旧格式保留两行回退。
    function summarize(text) {
      const lines = text.replace(/<\/?supervisor-callback>/g, '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)
      const task = lines.find(x => /^任务[:：]/.test(x)) || lines.find(x => /^下属会话[:：]/.test(x))
      const result = lines.find(x => /^结果摘要[:：]/.test(x))
      const head = (result ? [task, result].filter(Boolean) : lines.slice(0, 2)).join('\n')
      return head.length > 160 ? head.slice(0, 160) + '…' : head
    }

    /** 收拢态摘要：截断上限 200 字符（与 supervisor-panel 一致，不得提高）。 */
    function panelSummary(receipt) {
      return String(receipt.summary || receipt.raw || '').replace(/\s+/g, ' ').slice(0, SUMMARY_LIMIT)
    }

    // 最多六个槽位（含正在显示的三个）；溢出移除最早项，历史仍可查看。
    function enqueue(previous, arrivals, now) {
      const queue = previous.slice()
      for (const receipt of arrivals) {
        if (!TERMINAL.has(receipt.status)) continue
        queue.push({ id: receipt.id, at: now, receipts: [receipt] })
        const first = queue.findIndex(x => now - x.at <= 1500)
        const recent = queue.slice(first)
        if (recent.length >= 5 || recent.some(x => x.receipts.length >= 5)) {
          queue.splice(first, recent.length, {
            id: receipt.id, at: now, receipts: recent.flatMap(x => x.receipts),
          })
        }
        if (queue.length > 6) queue.shift()
      }
      return queue
    }

    /** 回执时间序：事件 seq 优先（单调递增），缺失时退回事件时间；两者都缺失按 0。 */
    function receiptOrder(receipt) {
      const seq = Number(receipt && receipt.seq)
      if (Number.isFinite(seq)) return seq
      const time = Number(receipt && receipt.time)
      return Number.isFinite(time) ? time : 0
    }

    /**
     * 按来源（下属会话 childId）分组，未知来源单独成组：
     *   - 组内按时间从新到旧，仅保留最近 GROUP_VISIBLE 条（total 记原始条数）；
     *   - 组间按「该组最新一条」从新到旧，有新回执的会话自然置顶；
     *   - 标题/名字取组内最新一条非空值，避免旧条目的空值覆盖新条目。
     */
    function groupReceipts(receipts) {
      const list = Array.isArray(receipts) ? receipts : []
      const bySource = new Map()
      for (const receipt of list) {
        if (!receipt || typeof receipt !== 'object') continue
        const source = receipt.childId || '（未知来源）'
        let group = bySource.get(source)
        if (!group) {
          group = { source, name: '', title: '', items: [] }
          bySource.set(source, group)
        }
        group.items.push(receipt)
      }
      const groups = Array.from(bySource.values())
      for (const group of groups) {
        group.items.sort((a, b) => receiptOrder(b) - receiptOrder(a))
        group.total = group.items.length
        const named = group.items.find(item => item.name)
        const titled = group.items.find(item => item.title)
        group.name = named ? named.name : ''
        group.title = titled ? titled.title : ''
        group.latest = receiptOrder(group.items[0])
        group.items = group.items.slice(0, GROUP_VISIBLE)
      }
      groups.sort((a, b) => b.latest - a.latest)
      return groups
    }

    /** 会话标题回落顺序：任务标题 →「未命名任务」；UUID 短码不得当主标题。 */
    function groupHeading(group) {
      return group.title || '未命名任务'
    }

    /** 事件时间（ms）→ 本地 hh:mm:ss；0/缺失返回 ''。 */
    function formatTime(time) {
      if (!time) return ''
      const date = new Date(time)
      const pad = value => String(value).padStart(2, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds())
    }

    /** 同一时刻的完整本地化文案（悬停 title），供跨天回执辨别日期。 */
    function timeTitle(time) {
      if (!time) return ''
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? '' : date.toLocaleString()
    }

    function timeIso(time) {
      if (!time) return undefined
      const date = new Date(time)
      return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
    }

    /* ---------------------------------------------------------------- *
     * 组件
     * ---------------------------------------------------------------- */

    /**
     * 对话流分割线：两侧细线 + 中间“回执”。替代被 exclusive claim 隐藏的原始回调文本。
     * 由 keyed 槽 conversation.chat.node 按 DIVIDER_KIND 分发（props.node 为 chat 节点）。
     */
    function ReceiptDivider(props) {
      const node = props && props.node
      const status = node && node.data && typeof node.data.status === 'string' ? node.data.status : ''
      // 检查单/提醒不是普通完成回执：分割线上直接写明来源。
      const label = status === CHECK_STATUS ? '检查单' : status === REMINDER_STATUS ? '超时提醒' : '回执'
      return h('div', {
        'data-supervisor-envelope-divider': '',
        'data-status': status || 'unknown',
        role: 'separator',
        'aria-label': label,
      },
        h('span', { className: 'row' },
          h('span', { className: 'line', 'aria-hidden': 'true' }),
          h('span', { className: 'label' }, label),
          h('span', { className: 'line', 'aria-hidden': 'true' })))
    }

    function EnvelopeToast({ item, onDone, onOpen }) {
      const count = item.receipts.length
      const receipt = item.receipts[count - 1]
      return h('button', {
        type: 'button',
        'data-supervisor-envelope-toast': '',
        'data-status': count > 1 ? 'group' : receipt.status,
        onClick: () => onOpen(),
        onAnimationEnd(event) {
          if (event.target === event.currentTarget && event.animationName === ANIM_PREFIX + '-out') onDone(item.id)
        },
      },
        h('span', { className: 'title' }, count > 1 ? `✉ ${count} 条回执` : statusLabel(receipt.status)),
        h('span', { className: 'body' }, summarize(receipt.text)))
    }

    /** 单条回执：收拢 = 小图标 + 状态徽章 + 时间 + clamp4 摘要；点击展开/收起。 */
    function ReceiptRow({ receipt, open, onToggle }) {
      const key = receiptKey(receipt)
      // 检查单/提醒用独立 kind 与状态键，不和 done/failed 等终态混用。
      const watchdog = receipt.kind === 'check' ? CHECK_STATUS : receipt.kind === 'reminder' ? REMINDER_STATUS : ''
      const status = receipt.kind === 'eviction'
        ? 'eviction'
        : (watchdog || normStatus(receipt.status) || 'unknown')
      const label = receipt.kind === 'eviction'
        ? '回收' + (receipt.reason ? ' · ' + receipt.reason : '')
        : watchdog ? STATUS_LABELS[watchdog] : statusLabel(normStatus(receipt.status))
      const icon = receipt.kind === 'check' ? '⏱' : receipt.kind === 'reminder' ? '⏰' : '✉'
      const children = [
        h('span', { key: 'head', className: 'row-head' },
          h('span', { className: 'row-env', 'aria-hidden': 'true' }, icon),
          h('span', { className: 'status', 'data-status': status }, label),
          receipt.time ? h('time', {
            key: 'time',
            className: 'time',
            dateTime: timeIso(receipt.time),
            title: timeTitle(receipt.time),
          }, formatTime(receipt.time)) : null),
      ]
      if (open) {
        children.push(h('pre', { key: 'summary', className: 'full' }, receipt.summary || receipt.raw))
        if (receipt.details) children.push(h('pre', { key: 'details', className: 'details' }, 'details\n' + receipt.details))
        if (receipt.action) children.push(h('pre', { key: 'action', className: 'action' }, '建议动作\n' + receipt.action))
        if (!receipt.details && !receipt.action) children.push(h('pre', { key: 'raw', className: 'raw' }, receipt.raw))
      } else {
        children.push(h('span', { key: 'summary', className: 'clamp4' }, panelSummary(receipt)))
      }
      return h('button', {
        type: 'button',
        className: 'receipt',
        'data-supervisor-envelope-receipt': key,
        'data-kind': receipt.kind || 'callback',
        'data-open': open ? 'true' : 'false',
        title: receipt.checkId ? '检查单 ' + receipt.checkId : undefined,
        'aria-expanded': open ? 'true' : 'false',
        onClick: () => onToggle(key),
      }, children)
    }

    /** 回执面板：来源分组卡片，组间/条间均有边框分隔；ref 供外点关闭判定。 */
    function ReceiptPanel({ sessionId, receipts, openIds, onToggle, panelRef }) {
      const groups = groupReceipts(receipts)
      return h('div', {
        ref: panelRef,
        className: PLUGIN_ID + '-panel',
        'data-supervisor-envelope-panel': '',
        'data-session': sessionId,
        role: 'dialog',
        'aria-label': '主管回执',
      },
        h('div', { className: 'panel-head' },
          h('strong', { className: 'panel-title' }, '回执'),
          h('span', { className: 'panel-sub' },
            '会话 ',
            h('code', { className: 'sid' }, sessionId),
            ' · ' + receipts.length + ' 条')),
        groups.length === 0
          ? h('div', { className: 'panel-empty' },
            h('span', { className: 'empty-icon', 'aria-hidden': 'true' }, '✉'),
            h('span', null, '暂无回执'))
          : groups.map(group => {
            const heading = groupHeading(group)
            const hover = group.name ? group.name + '\n' + group.source : group.source
            return h('div', {
              key: 'g:' + group.source,
              className: 'group',
              'data-supervisor-envelope-group': group.source,
            },
              h('div', { className: 'group-head', title: hover },
                h('div', { className: 'group-identity' },
                  h('div', { className: 'group-title' },
                    h('span', { className: 'group-icon', 'aria-hidden': 'true' }, '✉'),
                    h('span', { className: 'group-title-text' }, heading)),
                  group.name && group.name !== heading
                    ? h('div', { className: 'group-name' }, group.name)
                    : null),
                h('span', { className: 'group-count' }, group.total + ' 条')),
              group.items.map(receipt => h(ReceiptRow, {
                key: receiptKey(receipt), receipt, open: !!openIds[receiptKey(receipt)], onToggle,
              })),
              group.total > group.items.length
                ? h('div', { className: 'group-more' },
                  '还有 ' + (group.total - group.items.length) + ' 条更早回执')
                : null)
          }))
    }

    /**
     * 跨挂载持久化的「已见回执」集合，按 sessionId 隔离。
     * 组件因会话切换/刷新而 remount 时，已弹出/已过期/已合并/已关闭的通知
     * 不得重新入队：历史回执在挂载时即登记为已见，绝不补弹。
     */
    const notifiedBySession = new Map()
    function seenSetFor(sessionId) {
      let seen = notifiedBySession.get(sessionId)
      if (!seen) {
        seen = new Set()
        notifiedBySession.set(sessionId, seen)
        // 轻量上限：只保留最近 64 个会话，避免长生命周期内存累积。
        if (notifiedBySession.size > 64) {
          const oldest = notifiedBySession.keys().next().value
          notifiedBySession.delete(oldest)
        }
      }
      return seen
    }

    function EnvelopeHost(props) {
      const sessionId = resolveSessionId(props)
      return sessionId ? h(SessionEnvelope, { key: sessionId, sessionId }) : null
    }

    function SessionEnvelope({ sessionId }) {
      const [, bump] = React.useReducer(n => n + 1, 0)
      const [toasts, setToasts] = React.useState(function initial() { return [] })
      const [expanded, setExpanded] = React.useState(false)
      const [openIds, setOpenIds] = React.useState(function initial() { return {} })
      const anchorRef = React.useRef(null)
      const layerRef = React.useRef(null)
      const panelRef = React.useRef(null)
      // 浮层是否「抢过」焦点（键盘/浮层入口打开）：只有 true 时 Esc 关闭才把焦点还给触发按钮。
      const grabbedFocus = React.useRef(false)
      const sessionRef = React.useRef(null)
      const [layerStyle, setLayerStyle] = React.useState({ top: 64, left: 16 })

      const feed = React.useMemo(function bindFeed() {
        try {
          const binding = getSessions().binding(sessionId)
          if (!binding || (binding.sessionId != null && binding.sessionId !== sessionId) || !binding.eventSource) return null
          return binding.eventSource
        } catch {
          return null
        }
      }, [sessionId])

      React.useEffect(function subscribeFeed() {
        if (!feed || typeof feed.subscribe !== 'function') return undefined
        let live = true
        const dispose = feed.subscribe(function onChange() { if (live) bump() })
        bump() // 补上渲染与订阅之间的空窗。
        return function cleanup() {
          live = false
          try { if (typeof dispose === 'function') dispose() } catch { /* 宿主已释放 */ }
        }
      }, [feed])

      let snapshot = null
      try { snapshot = feed ? feed.getSnapshot() : null } catch { snapshot = null }
      const receipts = React.useMemo(function collect() {
        return collectReceipts(snapshot ? snapshot.entries : [], sessionId)
      }, [snapshot, sessionId])
      const supervisor = detectSupervisorSession(receipts) === true
      // 面板扫描也登记主管会话（与 match 的重放登记互为兜底）。
      if (supervisor) markSupervisor(sessionId)
      // 面板历史 = 回执 + 宿主原生通知（仅主管会话）；通知队列仍只用回执，原生通知不弹。
      const panelReceipts = React.useMemo(function mergePanel() {
        if (!supervisor) return receipts
        const notices = collectHostNotices(snapshot ? snapshot.entries : [], sessionId)
        if (notices.length === 0) return receipts
        return receipts.concat(notices).sort((a, b) => a.seq - b.seq)
      }, [receipts, snapshot, sessionId, supervisor])

      React.useEffect(function trackReceipts() {
        if (!supervisor) return
        const seen = seenSetFor(sessionId)
        const switching = sessionRef.current !== sessionId
        sessionRef.current = sessionId
        if (switching) {
          // 挂载/会话切换：清空通知队列，历史回执登记为已见，绝不补弹（含 F5/remount）。
          setToasts(function clear() { return [] })
          for (const receipt of receipts) seen.add(receiptKey(receipt))
          return
        }
        // 仅挂载后到达的新 live 回执才可能弹出。
        const fresh = receipts.filter(receipt => !seen.has(receiptKey(receipt)))
        if (fresh.length === 0) return
        for (const receipt of fresh) seen.add(receiptKey(receipt))
        const popping = fresh.filter(receipt => receipt.kind === 'callback' && TERMINAL.has(normStatus(receipt.status)))
        if (popping.length === 0) return
        const now = Date.now()
        setToasts(previous => enqueue(previous, popping.map(receipt => ({
          id: receiptKey(receipt), status: normStatus(receipt.status), text: receipt.raw,
        })), now))
      }, [receipts, sessionId, supervisor])

      React.useEffect(function positionLayer() {
        const update = function update() {
          const anchor = anchorRef.current
          if (!anchor || typeof window === 'undefined') return
          setLayerStyle(computeLayerPosition(anchor.getBoundingClientRect(), window.innerWidth, window.innerHeight))
        }
        update()
        if (typeof window === 'undefined') return undefined
        window.addEventListener('resize', update)
        window.addEventListener('scroll', update, true)
        return function cleanup() {
          window.removeEventListener('resize', update)
          window.removeEventListener('scroll', update, true)
        }
      }, [expanded, toasts, supervisor])

      /**
       * 外点关闭：面板展开期间在 document 捕获阶段监听 pointerdown/keydown（Esc）。
       * 命中面板、浮层（toast）或触发按钮时不关闭——按钮由 onClick 走 toggle 语义。
       * 依赖 [expanded]：收起/卸载时 effect cleanup 精确解绑，多实例互不影响。
       */
      React.useEffect(function dismissOutside() {
        if (!expanded || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
        const onPointerDown = function onPointerDown(event) {
          const target = event.target
          if (!target || typeof target.nodeType !== 'number') return
          const anchor = anchorRef.current
          const layer = layerRef.current
          if (anchor && anchor.contains(target)) return
          if (layer && layer.contains(target)) return
          setExpanded(false)
        }
        const onKeyDown = function onKeyDown(event) {
          if (event.key !== 'Escape' && event.key !== 'Esc') return
          if (event.defaultPrevented) return
          // 只在浮层真打开、且焦点确实落在浮层（面板）内部时才收面板：
          // 焦点在宿主输入框 / 其它组件时 Esc 是宿主快捷键，必须原样交给宿主（不 stopPropagation、
          // 不 preventDefault），否则会把宿主的「取消/关闭」一并吞掉。
          const focusTarget = event.target
          if (!focusTarget || typeof focusTarget.nodeType !== 'number') return
          const outermost = typeof focusTarget.closest === 'function' ? focusTarget : focusTarget.parentElement
          if (!outermost || typeof outermost.contains !== 'function') return
          const inPanel = Boolean(panelRef.current && panelRef.current.contains(focusTarget))
          const inLayer = Boolean(layer && layer.contains(focusTarget))
          if (!inPanel && !inLayer) return
          // 面板内部若有自己的 Esc 语义（如 <details open> 的默认行为），尊重已处理的。
          setExpanded(false)
          // 焦点归还仅当浮层确实抢过焦点（见 openFromKeyboard）——鼠标打开时焦点本就在触发按钮上，
          // 强行 anchor.focus() 会打断用户在别处的输入。
          const anchor = anchorRef.current
          if (grabbedFocus.current && anchor && typeof anchor.focus === 'function') anchor.focus()
          grabbedFocus.current = false
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return function cleanup() {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [expanded])

      const dropToast = React.useCallback(function dropToast(id) {
        setToasts(function remove(previous) {
          // animationend 与兜底 timer 可能对同一条各调用一次：已经移除时返回原数组，
          // 避免无意义的二次 setState（React 对相同引用会跳过重渲染）。
          if (!previous.some(function has(item) { return item.id === id })) return previous
          return previous.filter(function keep(item) { return item.id !== id })
        })
      }, [])

      /**
       * 兜底移除：动画事件可能永远收不到（keyframes 被丢弃、DOM 重建、后台节流），
       * 到期必须无条件移除。截止时间按 item.at 计算，重复渲染只重建 timer，
       * 不会把已存在 toast 的寿命越拖越长；卸载时统一 clearTimeout。
       */
      React.useEffect(function armToastDeadline() {
        if (toasts.length === 0) return undefined
        const now = Date.now()
        const timers = toasts.map(function arm(item) {
          const arrived = Number(item.at)
          const remain = Math.max(0, (Number.isFinite(arrived) ? arrived : now) + TOAST_TTL_MS - now)
          return setTimeout(function fire() { dropToast(item.id) }, remain)
        })
        return function cleanup() {
          for (const timer of timers) clearTimeout(timer)
        }
      }, [toasts, dropToast])

      const onBadgeClick = React.useCallback(function onBadgeClick(event) {
        // 记录焦点来源：键盘（Enter/Space）/ 空格键触发（detail===0）视为「浮层抢焦点」，
        // 关闭时才把焦点还回按钮；鼠标点开不记，关闭时不强行挪动宿主焦点。
        const fromKeyboard = !event || event.detail === 0
        setExpanded(function toggle(value) {
          grabbedFocus.current = !value && fromKeyboard
          return !value
        })
      }, [])

      const toggleReceipt = React.useCallback(function toggleReceipt(key) {
        setOpenIds(function toggle(previous) { return { ...previous, [key]: !previous[key] } })
      }, [])

      // 普通会话（启发式未识别为主管）不渲染任何入口/浮层。
      if (!supervisor || typeof document === 'undefined' || !document.body) return null

      // 入口本身留在标题栏槽内；只有提示和回执面板 Portal 到 body。
      const badge = h('button', {
        key: 'badge',
        ref: anchorRef,
        type: 'button',
        className: PLUGIN_ID + '-badge',
        'data-supervisor-envelope-badge': '',
        'aria-expanded': expanded ? 'true' : 'false',
        'aria-haspopup': 'dialog',
        title: '主管回执',
        onClick: onBadgeClick,
      },
        h('span', { className: 'badge-icon', 'aria-hidden': 'true' }, '✉'),
        ' ',
        h('span', { className: 'badge-label' }, '回执'))

      const children = []
      for (const item of toasts.slice(0, MAX_VISIBLE)) {
        children.push(h(EnvelopeToast, {
          key: `toast:${item.id}`, item, onDone: dropToast,
          onOpen() { setExpanded(true) },
        }))
      }
      if (expanded) {
        children.push(h(ReceiptPanel, {
          key: 'panel', sessionId, receipts: panelReceipts, openIds, onToggle: toggleReceipt, panelRef,
        }))
      }

      return h(React.Fragment, null,
        badge,
        ReactDOM.createPortal(
          h('div', {
            ref: layerRef,
            className: PLUGIN_ID + '-layer',
            'data-supervisor-envelope-layer': '',
            'data-session': sessionId,
            style: layerStyle,
          }, children),
          document.body,
        ))
    }

    /** 当前生效的服务（apply 时写入；组件按 sessionId 取 binding，绝不共享 store）。 */
    let sessionsRef = null
    function getSessions() {
      if (sessionsRef === null) throw new Error('sessions unavailable')
      return sessionsRef
    }

    function install(scope) {      const slots = scope && scope.slots
      const ui = scope && scope.uiConversation
      const sessions = scope && scope.sessions
      if (!slots || !ui || !ui.events || !sessions) {
        console.error('[' + PLUGIN_ID + '] missing slots / uiConversation / sessions services; envelope disabled')
        return
      }
      sessionsRef = sessions

      if (typeof scope.effect === 'function') {
        scope.effect(mountStyle, PLUGIN_ID + ': envelope styles')
      } else {
        mountStyle()
      }

      const registerAll = function registerAll() {
        const disposers = []
        try {
          // 关键：exclusive + target:'chat'。claim 隐藏原始消息；
          // buildViewNode 对所有 claim 命中的事件产出分割线节点（running 也产出，
          // 通知另行按终态过滤）；检查单/超时提醒同为分割线，靠标签与 data-status 区分。
          disposers.push(ui.events.register({
            kind: CHAT_KIND,
            target: 'chat',
            match: function match(event) {
              // Only the panel command's start is claimed. Host command/done is an update
              // without a start and cannot materialize a command card. Keep the session log intact.
              if(event.type==='command/run'&&event.data?.name==='supervisor-mode-panel')
                return {id:'panel:'+event.data.commandId,role:'start',exclusive:true}
              const receipt = readReceipt(event)
              if (receipt !== null) {
                // 回执只投递到主管会话：见到即登记，供后续宿主原生通知的首帧 claim。
                markSupervisor(event && event.sessionId)
                return { id: receipt.id, role: 'start', exclusive: true }
              }
              const notice = readHostNotice(event)
              return notice === null ? null : { id: notice.id, role: 'start', exclusive: true }
            },
            start: function start(_context, match) {
              if(match.event.type==='command/run')return {panel:true}
              const receipt = readReceipt(match.event) || readHostNotice(match.event)
              return {
                id: match.id,
                seq: receipt ? receipt.seq : 0,
                status: receipt ? receipt.status : '',
              }
            },
            update: function update(context) { return context.state },
            publication: function publication() { return 'immediate' },
            buildViewNode: function buildViewNode(context) {
              const state = context.state
              if (!state||state.panel) return null
              // 检查单/超时提醒与完成回执同款：exclusive claim 隐藏原文后，把这一条
              // 虚线留在流里（标签「检查单」/「超时提醒」，data-status 保留 check/reminder
              // 以命中状态色）。回执面板 collectReceipts 仍全量收集，互不影响。
              return {
                key: context.key,
                kind: DIVIDER_KIND,
                id: context.id,
                target: 'chat',
                anchorSeq: state.seq,
                location: context.start && context.start.location ? context.start.location : { kind: 'unresolved' },
                // groupTree:'turn' —— 节点留在本回合主流、process 折叠区之外。
                // 宿主依据：group-tree.ts:35 isAtOrOutside(node,'turn') 要求 groupTree 已定义；
                // ChatNodeSeat.tsx:85-91 processMember 需 !isAtOrOutside(node,'turn')。
                // 缺省时历史重放/切回会话后（turn 已完成、foldCompletedTurns）分割线被折进
                // 已完成回合的 process 折叠区而“消失”；live 时因 liveProcess→alwaysOpen 才可见。
                // 不用 'input'（interleaved 会撑开整个回合）也不用 'exchange'（会另开交换组）。
                groupTree: 'turn',
                visibility: 'visible',
                data: { seq: state.seq, status: state.status || 'unknown' },
              }
            },
          }))
        } catch (error) {
          console.error('[' + PLUGIN_ID + '] chat definition failed:', error)
        }
        try {
          // keyed 渲染器：ChatNodeSeat 按 node.kind 分发到本组件（官方同款注册范式）。
          slots.inject(CHAT_NODE_SLOT, function registerDivider() {
            return slots.register({ name: CHAT_NODE_SLOT, key: DIVIDER_KIND }, ReceiptDivider)
          })
        } catch (error) {
          console.error('[' + PLUGIN_ID + '] divider renderer failed:', error)
        }
        return function disposeAll() {
          for (const dispose of disposers) {
            try { dispose() } catch { /* 已释放 */ }
          }
        }
      }

      if (typeof scope.effect === 'function') {
        scope.effect(registerAll, PLUGIN_ID + ': conversation definitions')
      } else {
        registerAll()
      }

      slots.inject(SLOT_KEY, function registerEntry() {
        return slots.register({
          name: SLOT_KEY,
          id: ENTRY_ID,
          // 更小值保证本入口排在标题栏其他按钮左侧；这是本插件唯一的入口。
          order: -10,
          // 兜底通道：session 作用域内按会话调用，返回值并入组件 props。
          inject: function inject(sessionId) {
            return { envelopeSessionId: typeof sessionId === 'string' ? sessionId : '' }
          },
        }, EnvelopeHost)
      })
    }

    return {
      name: PLUGIN_ID,
      apply(ctx) {
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['slots', 'locale', 'remote', 'remote.commands'], installModes)
            ctx.inject(['slots', 'uiConversation', 'sessions'], function onScope(scope) {
              try {
                install(scope)
              } catch (error) {
                console.error('[' + PLUGIN_ID + '] install failed:', error)
              }
            })
          } else {
            install(ctx)
          }
        } catch (error) {
          console.error('[' + PLUGIN_ID + '] apply failed:', error)
        }
      },
    }
  },
})
