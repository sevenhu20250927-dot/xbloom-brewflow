const store = require('./store')
const {feedbackVersionId} = require('./archive-ledger')
const mills = require('./grinders')
const {dripperList} = require('./equipment')
const {frames} = require('./protocol')

const personal = require('./personal-deepseek')
const contract = require('./plan-contract')
const {requestedSkeleton,matchesSkeleton} = require('./skeleton-selection')
const {bypassVolume} = require('./bypass-preference')
const beanFields = ['id','name','roaster','origin','process','brew_notes','ag_basis','flavor','roast_date','variety','roast_level','ag_color','ag_estimated','ag_source','storage_state']
async function personalResult(input,trace) {
  const edition = input.task === 'recommendation' ? undefined : await require('./published-knowledge').forPlanning()
  if (trace) trace.knowledge = project(require('./knowledge-edition').activeEdition(edition),['release','revision','offline'])
  const {messages,context} = contract.prepare(input,edition)
  if (trace) {
    trace.model = personal.model
    trace.failure_stage = 'request'
    if (context.request.target_skeleton) trace.target_skeleton = context.request.target_skeleton
    if (context.route.source_brew_id) trace.source_brew_id = context.route.source_brew_id
    if (context.route.rule_id) trace.rule_id = context.route.rule_id
  }
  const reply = await personal.complete(messages,input.task === 'recommendation' ? undefined : {timeout:120000,maxTokens:8192})
  if (trace) Object.assign(trace,{raw_reply:reply.content,model:reply.model,finish_reason:'stop',failure_stage:'validation'})
  return {...contract.validate(reply.content,context),model:reply.model,usage:reply.usage,source:'DeepSeek'}
}

const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms))
function project(record, keys) {
  const result = {}
  for (const key of keys) if (record[key] !== undefined) result[key] = record[key]
  return result
}
function reviewSnapshot(draft) {
  // 手调可从旧配方开始。母方编号与创建时间留在复用记录中。
  return project(draft,['title','mode','goal','payload','skeleton','reason_code','rule_id','rationale','risks','evidence','source','provenance'])
}
async function deepseek(input,state) {
  const env = getApp().globalData.cloudEnv
  if (state.viewer?.scope==='local' || !env || !wx.cloud) throw Error('请在「AI 设置」保存个人 DeepSeek API Key，或选用本地规则。')
  const id = store.requestId()
  const call = async data => {
    const reply = await wx.cloud.callFunction({name:'plan',config:{env},data})
    return reply.result
  }
  let submitted
  let reached = false
  // A client timeout may occur while the already-claimed inference is still running.
  const pref=input.preference || {}
  // Guests see only their own orders. Only the workspace can advertise C40 support.
  const requiresC40=!!input.c40 || input.task==='recommendation' && state.c40_supported===true
  const version=input.equipment_notes ? 'v2-equipment' : input.grinder ? 'v2-external' : requiresC40 ? 'v2-c40' : pref.recipe_prompt || pref.bypass_percent!=null || (pref.bypass_ml && pref.bypass_ml!==10) ? 'v2-pref' : 'v2'
  call({action:version+'/submit',request_id:id,input}).then(reply=>{ submitted = reply },()=>{})
  const start = Date.now()
  while (Date.now() - start < 325000) {
    await sleep(1800)
    let reply = submitted
    if (!reply) {
      try { reply = await call({action:version+'/status',id}) } catch (_) { /* resume on the same ID */ }
    }
    if (reply && reply.ok) {
      const job = reply.data
      reached = true
      if (job.status === 'succeeded') return {...job.result, model:job.model,usage:job.usage,source:'DeepSeek'}
      if (job.status === 'failed') throw Error(job.error || 'DeepSeek 本次拟方失败')
      submitted = null
    } else if (reply && reply.code !== 'not_found') {
      if (reply.message==='拟方请求或编号无效') throw Error('共享工作室需要更新 plan 云函数才能使用新版拟方。')
      throw Error(reply.message || '云函数未返回有效结果')
    } else if (!reached && Date.now() - start > 30000) {
      throw Error('未能确认云端收到任务，请核对云函数部署与网络。请求编号 '+id)
    }
  }
  throw Error('未收到任务结果，请凭编号 '+id+' 核对云端状态。')
}
function rule(input,trace) {
  const plan=contract.buildPlan(input)
  const {payload,route,identity,enforceCup}=plan
  if (trace) {
    const target = plan.structureRequest || plan.appliedRule?.target
    if (target) trace.target_skeleton = target
    if (route.source_brew_id) trace.source_brew_id = route.source_brew_id
    if (route.rule_id) trace.rule_id = route.rule_id
  }
  const {bean,dose,mode,goal,revision}=input
  const target=(revision?revision.note:goal).trim()
  const finesObservation=!revision && (input.c40 || input.grinder) && /^细粉(?:较|偏|比较)?多[。！!]?$/.test(target)
  const adjusts={'更甜':['grind',-1],'更干净':['grind',1],'减少苦':['temperature',-1],'更浓':['water',-1],'更清爽':['water',1]}
  let draft=payload, adjustmentNotice=''
  if (plan.structureRequest) {
    for (const part of target.split(/[。！!；;，,\n]/).map(s=>s.trim()).filter(Boolean)) {
      if (requestedSkeleton(part)===plan.structureRequest || /^(其他|其它|其余)(参数)?(保持)?不变$/.test(part)) continue
      const excluded=/^(?:不要|而?不是)\s*([四4五5])\s*段$/.exec(part)
      if (excluded && payload.recipe.pours.length !== (/[四4]/.test(excluded[1]) ? 4 : 5)) continue
      throw Error('本地规则可单独换骨架。要同时调整其他参数，请选择 DeepSeek。')
    }
  }
  if (!['','保持','保持当前','保持当前参数','1:14','1:15','1:16','1:17','冰冲','冰饮','陈豆方案','老豆方案'].includes(target) && !adjusts[target] &&
      !finesObservation && !plan.structureRequest && plan.appliedRule?.source!=='request' && !plan.decision?.candidates.some(c=>c.source==='request')) {
    throw Error('本地规则支持保持、更甜、更干净、减少苦、更浓、更清爽或指定 1:14–1:17。自由描述可选 DeepSeek。')
  }
  const {resize,adjustOne,executableWater}=require('./plan-payload')
  // A new general goal cannot silently stack another change onto the tasted cup.
  if (adjusts[target] && (!enforceCup || revision)) {
    const [axis,delta]=adjusts[target]
    if (axis==='water') {
      if (route.target_ratio===13 && route.bypass_ml===40) throw Error('陈豆方案固定 1:13 过粉，请保留该结构。')
      const next=payload.recipe.grandWater/dose+delta
      if (next<14 || next>17) adjustmentNotice='本次调整会超出常规过粉比 1:14–1:17，已保留当前水量。'
      else {
        const bypass=plan.useProfileBypass ? bypassVolume(plan.preference,executableWater(dose,next)) : payload.bypassMl||0
        draft=resize(payload,dose,next,bypass)
      }
    } else if (axis==='grind' && (input.c40 || input.grinder)) {
      adjustmentNotice='本杯沿用手动研磨度 '+mills.planned(input.grinder || input.c40)+'。'
    } else adjustmentNotice=adjustOne(payload,{axis,delta},mode) || ''
  }
  frames(draft)
  const message=[!revision && !enforceCup && plan.decision?.reason,route.userMessage,adjustmentNotice,
    finesObservation ? '已记下「'+target+'」。本杯沿用选定刻度 '+mills.planned(input.grinder || input.c40)+'，按基础方案注水。' : '',
    '过粉水 '+draft.recipe.grandWater+' ml，旁通 '+(draft.bypassMl||0)+' ml。'].filter(Boolean)
  return {title:bean.name+' · '+(route.action==='tune' && route.axis==='tail_temperature' && route.delta<0 ? (identity||'')+'四段 · 尾段降温' : target||'本杯配方'),mode,goal,payload:draft,
    ...(identity?{skeleton:identity}:{}),...(route.rule_id?{rule_id:route.rule_id}:{}),reason_code:route.reason_code,rationale:message,
    risks:[plan.card.ag_estimated?'AG 缺失或为估值，继续以本杯品饮核对。':'请按本杯品饮复核。'],
    evidence:plan.appliedRule ? [plan.appliedRule] : [],source:'本地规则'}
}
async function plan(options,version) {
  const {bean,dose,mode,goal,state,person_id,currentDraft,note} = options
  const pref=contract.personalPreference(state.preferences.find(p=>String(p.person_id)===String(person_id)),person_id,options.useAI)
  const input = {bean,dose,mode,goal,person_id,person_name:(state.people.find(p=>p.id===person_id)||{}).name,
    ...(options.c40 ? {c40:project(options.c40,['axle','clicks','grinder_id'])}:{}),
    ...(options.grinder ? {grinder:{...mills.checkDialGear(options.grinder),grinder_id:options.grinder.grinder_id}} : {}),
    ...contract.planningHistory(bean.id,person_id,state,options.c40 || options.grinder),preference:{...pref,person_id},
    revision:currentDraft ? {current_payload:currentDraft.payload,skeleton:currentDraft.skeleton,note} : null}
  const gear = options.grinder || options.c40
  const grinder = gear ? (state.grinders || []).find(row=>row.id===gear.grinder_id)
    : mode==='xbloom' ? state.internalGrinder : null
  const dripper = dripperList(state.drippers).find(row=>row.id===options.dripperId)
  if (dripper) input.dripper=dripper.name
  if (options.filter) input.filter=options.filter
  const notes = {}
  for (const [kind,row] of [['grinder',grinder],['dripper',dripper]]) {
    if (row && !row.archived && row.recipe_prompt?.trim()) notes[kind] = {name:row.name, note:row.recipe_prompt.trim()}
  }
  if (Object.keys(notes).length) input.equipment_notes = notes
  if (!version) return generate(input,options)

  const account = state.viewer.account
  // 两台设备可能分别改出同一修订号。用本轮实际读到的品评快照标识区分两版。
  const feedback = new Map((state.feedback || []).map(row=>[row.id,row]))
  const feedback_refs = input.feedback.map(row=>({...project(row,['id','brew_id','revision']),
    version_id:feedbackVersionId(feedback.get(row.id))}))
  const pending = {...version,status:'pending',input:{...version.input,preference:pref,feedback_refs}}
  await store.savePlanVersion(pending,account)
  const trace = {failure_stage:'prepare'}
  let draft
  try {
    draft = await generate(input,options,trace)
  } catch (err) {
    if (err.reply) Object.assign(trace,project(err.reply,['model','finish_reason','raw_reply']),{failure_stage:'response'})
    await store.savePlanVersion({...pending,...trace,status:'failed',error:err.message},account)
    throw err
  }
  delete trace.failure_stage
  await store.savePlanVersion({...pending,...trace,status:'succeeded',draft:reviewSnapshot(draft)},account)
  return draft
}
async function generate(input,{useAI,bean,dose,state,currentDraft,note},trace) {
  if (!useAI) {
    if (trace) {
      trace.knowledge = project(require('./knowledge-edition').baseline,['release','revision'])
      trace.failure_stage = 'rules'
    }
    return rule(input,trace)
  }
  input.bean=project(bean,beanFields)
  let draft, target = currentDraft && requestedSkeleton(note)
  if (personal.configured()) {
    draft = await personalResult(input,trace)
  } else {
    // 共享工作室的云函数可能仍是旧版，不能直接接受未落实器材规则的程序。
    if (!currentDraft && input.equipment_notes) target = contract.buildPlan(input).appliedRule?.target
    if (trace) trace.failure_stage = 'request'
    draft = await deepseek(input,state)
  }
  frames(draft.payload)
  if (target && !matchesSkeleton(target,draft.skeleton,draft.payload)) {
    throw Error('本次要求骨架 '+target+'，返回的配方为'+(draft.skeleton ? '骨架 '+draft.skeleton : '未标注骨架')+'、'+draft.payload.recipe.pours.length+' 段注水，请重新拟方。')
  }
  if (draft.payload.doseGrams !== dose) throw Error('本杯粉量与审核条件不一致')
  return draft
}
function menuPreference(row) {
  if (!row) return null
  const pref=contract.personalPreference(row,row.person_id)
  return Object.keys(pref).length ? pref : null
}
async function recommend({state,person_id}) {
  if (!personal.configured()) return deepseek({task:'recommendation',person_id},state)
  const c40Cups=new Set((state.brews||[]).filter(b=>['c40','external'].includes(b.mode)).map(b=>b.id))
  const candidates = state.beans.filter(b => b.remaining_grams >= 8).map(b => project(b,beanFields))
  if (!candidates.length) return {items:[]}
  const preference = state.preferences.find(p => p.person_id === person_id)
  return personalResult({task:'recommendation',person_id,candidates,preference:menuPreference(preference),
    feedback:state.feedback.filter(f => f.person_id === person_id && !c40Cups.has(f.brew_id)).map(f => project(f,contract.reviewFields))})
}
module.exports = {plan,recommend,reviewSnapshot}
