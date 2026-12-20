// Offline model double. Build a response using only the transmitted facts.
const {adjustOne}=require('../miniprogram/lib/plan-payload')
const {startingPayload}=require('../miniprogram/lib/plan-contract')
module.exports=function reply(content) {
  const {decision:dataDecision,request:q,constraints:c,revision,feedback_decision:f,sources}=JSON.parse(content.split('\n资料 JSON：')[1].split('\n输出约束：')[0])
  const bean=JSON.parse(Object.values(sources['bean:'+q.bean_id].passages).join(''))
  const original=revision && !q.target_skeleton?revision.current_payload:null
  const payload=c.baseline_payload || original || startingPayload(bean,q.dose_grams,c.water,90,c.skeleton,f.target_ratio===13)
  const r=payload.recipe
  if (f.action==='tune') {
    if (f.axis==='grind') r.grinderSize+=f.delta
    if (f.axis==='pause') r.pours[1].pausing+=f.delta
    if (f.axis==='temperature') r.pours.forEach(p=>p.temperature+=f.delta)
    if (f.axis==='tail_temperature') r.pours.slice(2).forEach(p=>p.temperature+=f.delta>0?1:-4)
  }
  if (f.companion) adjustOne(payload,f.companion,q.mode)
  if (q.grinder || q.c40) {delete r.grinderSize;delete r.rpm}
  if (c.bypass) payload.bypassMl=c.bypass
  delete r.grandWater
  delete payload.bypassTempC
  const citations=JSON.parse(content.match(/包含 (\[[\d,]+\])/)[1])
  return JSON.stringify({bean_id:q.bean_id,mode:q.mode,goal:q.goal,title:'模拟',skeleton:c.skeleton||dataDecision?.options?.[0]||undefined,
    payload,citations,rationale:[f.userMessage || '依据本杯资料'],risks:['复核']})
}
