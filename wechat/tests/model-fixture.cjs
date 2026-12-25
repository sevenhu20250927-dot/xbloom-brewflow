// Offline model double. Build a response using only the transmitted facts.
const {adjustOne}=require('../miniprogram/lib/plan-payload')
module.exports=function reply(content) {
  const {decision:dataDecision,request:q,constraints:c,revision,feedback_decision:f}=JSON.parse(content.split('\n资料 JSON：')[1].split('\n输出约束：')[0])
  const skeleton=c.skeleton||dataDecision?.options?.[0]||undefined
  const payload=c.baseline_payload || c.reference_payloads?.[skeleton] || revision?.current_payload
  if (!payload) throw Error('模型未收到拟方样板或实际基准')
  const r=payload.recipe
  if (f.action==='tune') {
    if (f.axis==='grind') r.grinderSize+=f.delta
    if (f.axis==='pause') r.pours[1].pausing+=f.delta
    if (f.axis==='temperature') r.pours.forEach(p=>p.temperature+=f.delta)
    if (f.axis==='early_temperature') {
      r.pours.slice(0,2).filter(p=>p.temperature>=40 && p.temperature<95).forEach(p=>p.temperature++)
    }
    if (f.axis==='tail_temperature') r.pours.slice(-2).forEach((p,i)=>{
      p.temperature=c.tail_temperature_ranges?.[i]?.recommended_c ?? p.temperature+(f.delta>0?1:-4)
    })
  }
  if (f.companion) adjustOne(payload,f.companion,q.mode)
  if (q.grinder || q.c40) {delete r.grinderSize;delete r.rpm}
  if (c.bypass) payload.bypassMl=c.bypass
  delete r.grandWater
  delete payload.bypassTempC
  const citations=JSON.parse(content.match(/包含 (\[[\d,]+\])/)[1])
  return JSON.stringify({bean_id:q.bean_id,mode:q.mode,goal:q.goal,title:'模拟',skeleton,
    payload,citations,rationale:[f.userMessage || '依据本杯资料'],risks:['复核']})
}
