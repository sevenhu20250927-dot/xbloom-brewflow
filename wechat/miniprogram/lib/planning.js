const {requestId} = require('./store')
const {frames} = require('./protocol')

const personal = require('./personal-deepseek')
const contract = require('./plan-contract')
const beanFields = ['id','name','roaster','origin','process','flavor','roast_date','variety','roast_level','ag_color','ag_estimated','storage_state']
async function personalResult(input) {
  const edition = input.task === 'recommendation' ? undefined : await require('./published-knowledge').forPlanning()
  const {messages,context} = contract.prepare(input,edition)
  const reply = await personal.complete(messages,input.task === 'recommendation' ? undefined : {timeout:120000,maxTokens:8192})
  return {...contract.validate(reply.content,context),model:reply.model,usage:reply.usage,source:'DeepSeek'}
}

const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms))
function project(record, keys) {
  const result = {}
  for (const key of keys) if (record[key] !== undefined) result[key] = record[key]
  return result
}
async function deepseek(input) {
  const env = getApp().globalData.cloudEnv
  if (!env || !wx.cloud) throw Error('请在「AI 设置」保存个人 DeepSeek API Key，或选用本地规则。')
  const id = requestId()
  const call = async data => {
    const reply = await wx.cloud.callFunction({name:'plan',config:{env},data})
    return reply.result
  }
  let submitted
  let reached = false
  // A client timeout may occur while the already-claimed inference is still running.
  call({action:'submit',request_id:id,input}).then(reply=>{ submitted = reply },()=>{})
  const start = Date.now()
  while (Date.now() - start < 325000) {
    await sleep(1800)
    let reply = submitted
    if (!reply) {
      try { reply = await call({action:'status',id}) } catch (_) { /* resume on the same ID */ }
    }
    if (reply && reply.ok) {
      const job = reply.data
      reached = true
      if (job.status === 'succeeded') return {...job.result, model:job.model,usage:job.usage,source:'DeepSeek'}
      if (job.status === 'failed') throw Error(job.error || 'DeepSeek 本次拟方失败')
      submitted = null
    } else if (reply && reply.code !== 'not_found') {
      throw Error(reply.message || '云函数未返回有效结果')
    } else if (!reached && Date.now() - start > 30000) {
      throw Error('未能确认云端收到任务，请核对云函数部署与网络。请求编号 '+id)
    }
  }
  throw Error('未收到任务结果，请凭编号 '+id+' 核对云端状态。')
}
function rule({bean, dose, mode, goal, currentDraft, note, state}) {
  const target = (currentDraft ? note : goal).trim()
  if (!['','保持','保持当前','保持当前参数','更甜','更干净','减少苦','更浓','更清爽','1:15','1:16'].includes(target)) {
    throw Error('规则草案支持保持、更甜、更干净、减少苦、更浓、更清爽、1:15 及 1:16。自由描述请使用 DeepSeek。')
  }
  const base = currentDraft || state.recipes.find(r=>r.bean_id===bean.id && r.mode===mode && r.payload.doseGrams===dose)
  const water = dose * (target==='1:15' ? 15 : 16)
  const payload = base ? JSON.parse(JSON.stringify(base.payload)) : contract.startingPayload(bean,dose,water)
  const r = payload.recipe
  if (target==='更甜') r.grinderSize--
  if (target==='更干净') r.grinderSize++
  if (target==='减少苦') r.pours.forEach(p=>p.temperature--)
  if (['更浓','更清爽','1:15','1:16'].includes(target)) {
    const diff = ['1:15','1:16'].includes(target) ? water-r.grandWater : (target==='更浓'?-dose:dose)
    r.grandWater += diff
    r.pours[r.pours.length-1].volume += diff
  }
  if (payload.doseGrams!==dose || r.rpm!==60 || r.grinderSize<48 || r.grinderSize>55 || (target==='更浓' && r.grandWater<14*dose)) {
    throw Error('调整超出本地规则的粉量、粉水比或研磨范围，请人工核对')
  }
  frames(payload)
  return {title:bean.name+' · '+(target || '参考配方'),mode,goal,payload,rationale:[(base?'参考同豆配方 '+base.title:'按豆卡选用四段起点')+'，'+r.grinderSize+' 档、'+r.grandWater+' ml 过粉水。'],
    risks:[bean.ag_estimated?'AG 为库存估值，风味待首杯验证':'请按本杯品饮复核。'],evidence:[],source:'本地规则'}
}
async function plan(options) {
  if (!options.useAI) return rule(options)
  const {bean,dose,mode,goal,state,person_id,currentDraft,note} = options
  const same = item=>item.bean_id===bean.id
  const brews = state.brews.filter(same).filter(b=>b.status!=='cancelled')
  const feedback = state.feedback.filter(f=>brews.some(b=>b.id===f.brew_id))
  const input = {bean,dose,mode,goal,person_id,person_name:(state.people.find(p=>p.id===person_id)||{}).name,
    recipes:state.recipes.filter(same).map(r=>project(r,['id','mode','title','payload','rationale','risks'])),
    brews,feedback,experiences:state.experiences.filter(same),
    preference:state.preferences.find(p=>p.person_id===person_id) || null,
    revision:currentDraft ? {current_payload:currentDraft.payload,previous_rationale:currentDraft.rationale,note} : null}
  let draft
  if (personal.configured()) {
    input.bean = project(bean,beanFields)
    input.feedback = feedback.filter(f => f.person_id === person_id)
    input.brews = brews.map(b => project(b,['id','bean_id','recipe_id','mode','status','created_at','finished_at']))
    draft = await personalResult(input)
  } else draft = await deepseek(input)
  frames(draft.payload)
  if (draft.payload.doseGrams !== dose) throw Error('本杯粉量与审核条件不一致')
  return draft
}
async function recommend({state,person_id}) {
  if (!personal.configured()) return deepseek({task:'recommendation',person_id})
  const candidates = state.beans.filter(b => b.remaining_grams >= 8).map(b => project(b,beanFields))
  if (!candidates.length) return {items:[]}
  const preference = state.preferences.find(p => p.person_id === person_id)
  return personalResult({task:'recommendation',person_id,candidates,preference:preference?.preference_text || '',
    feedback:state.feedback.filter(f => f.person_id === person_id).map(f => project(f,['brew_id','bean_id','score','text','next_idea']))})
}
module.exports = {plan,recommend}
