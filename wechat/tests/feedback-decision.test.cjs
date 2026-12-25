const {test} = require('node:test')
const assert = require('node:assert/strict')
const {feedbackDecision, curveSnapshot, agSource} = require('../miniprogram/lib/feedback-decision')
const {adjustOne, followsDirection} = require('../miniprogram/lib/plan-payload')
const {validateFeedback} = require('../miniprogram/lib/cup-feedback')
const bean = {id:'b',process:'水洗'}
function cup(id,verdict,defect_detail = {},extra = {},skeleton = '①') {
  const brew = {id,bean_id:'b',person_id:'a',mode:'xbloom',recipe_id:'r'+id,status:'completed'}
  return {brew, recipe:{id:brew.recipe_id,bean_id:'b',mode:'xbloom',skeleton,
    payload:{doseGrams:15,bypassMl:10,recipe:{grandWater:225,pours:[{volume:45},{volume:60},{volume:60},{volume:60}]}}},
    feedback:{person_id:'a',brew_id:id,verdict,concentration:'just',defects:Object.keys(defect_detail),defect_detail,...extra}}
}
const decide = (cups,more = {}) => feedbackDecision({cups,bean,mode:'xbloom',person_id:'a',targetRatio:16,...more})
test('新版反馈按明确的收尾目标和放温后的甜感分开调温',()=>{
  const make = (detail,extra) => {
    const current = cup('new','ok',detail,{drainage:'clear',...extra})
    current.recipe.payload = {cupType:'xdripper',doseGrams:15,recipe:{
      grinderSize:50,rpm:90,grandWater:240,pours:[45,65,65,65].map((volume,index)=>({
        volume,temperature:[93,92,92,88][index],flowRate:3,pattern:index===3?1:2,
        pausing:[15,23,12,0][index],vibBefore:false,vibAfter:false
      }))
    }}
    Object.assign(current.feedback,validateFeedback(current.feedback))
    return current
  }
  const verify = (current,axis,temperatures) => {
    const route=decide([current])
    assert.equal(route.axis,axis)
    const original=current.recipe.payload
    const next=structuredClone(original)
    adjustOne(next,route,'xbloom')
    assert.equal(next.recipe.grinderSize,50)
    assert.deepEqual(next.recipe.pours.map(p=>p.temperature),temperatures)
    assert.ok(followsDirection(next,original,route))
    return {route,original,next}
  }
  const muddy=make({muddy:'unknown'},{finish_goal:true})
  verify(muddy,'tail_temperature',[93,92,88,85])
  const explicit=make({muddy:'stale'}, {})
  assert.equal(verify(explicit,'tail_temperature',[93,92,88,85]).route.rule_id,
    'feedback.tail_muddy.lower_temperature')
  const interrupted=make({muddy:'stale'}, {})
  interrupted.brew.observations={curve_snapshot:{flags:['device_event']}}
  assert.equal(decide([interrupted]).action,'retry')
  assert.equal(decide([interrupted]).rule_id,undefined)
  assert.equal(decide([make({muddy:'unknown'}, {})]).action,'keep')
  const legacy=decide([make({muddy:'murky'}, {})])
  assert.equal(legacy.axis,'grind')
  assert.equal(legacy.rule_id,undefined)
  const acid=make({sour:'sharp_nosweet'},{cooling:'sweeter'})
  const {route,original,next}=verify(acid,'early_temperature',[94,93,92,88])
  verify(make({sour:'warm_sweet'},{cooling:'same'}),'early_temperature',[94,93,92,88])
  assert.equal(decide([make({sour:'sharp_nosweet'},{cooling:'better'})]).action,'keep')
  next.recipe.pours[2].temperature++
  assert.equal(followsDirection(next,original,route),false)
})
test('苦味位置决定下一杯先改整体还是收尾，凉后变差可单独保留',()=>{
  const bitter = (detail,extra={}) => decide([cup('bitter','ok',{bitter:detail},extra)])
  assert.equal(bitter('mouth').axis,'grind')
  assert.equal(bitter('finish').axis,'tail_temperature')
  assert.equal(bitter('both',{drainage:'clear'}).axis,'grind')
  assert.equal(bitter('both').action,'keep')
  assert.equal(bitter('mouth',{cooling:'rougher'}).action,'keep')
})
test('浓度单独修正，保持上一杯旁通；陈豆结构与冰饮分别判断',()=>{
  const last = cup('last','bad',{sour:'sharp'},{concentration:'strong'})
  const next = decide([last])
  assert.equal(next.action,'ratio')
  assert.equal(next.target_ratio,16)
  assert.equal(next.bypass_ml,10)
  assert.equal(next.skeleton,'①')
  assert.equal(decide([last],{bean:{...bean,roast_age_days:100}}).target_ratio,13)
  assert.equal(decide([],{bean:{...bean,roast_age_days:100}}).bypass_ml,40)
  assert.equal(decide([],{bean:{...bean,roast_age_days:100},goal:'我要冰冲'}).skeleton,'⑥')
  assert.equal(decide([],{bypassMl:10}).bypass_ml,10)
})
test('还行先单变量，连续同毛病且明确无改善才换；满意继承',()=>{
  const now = cup('now','ok',{sour:'sharp'}), old=cup('old','ok',{sour:'sharp'})
  assert.equal(decide([now,old]).axis,'grind')
  now.feedback.improvement='same'
  assert.equal(decide([now,old]).action,'tune')
  Object.assign(now.feedback,{drainage:'clear',cooling:'weak'})
  assert.equal(decide([now,old]).skeleton,'③')
  assert.equal(decide([now,old]).action,'switch')
  now.feedback.improvement='better'
  assert.equal(decide([now,old]).action,'tune')
  assert.equal(decide([cup('now','good')]).action,'keep')
})
test('bad 换向、粒径豁免和换后止损',()=>{
  assert.equal(decide([cup('1','bad',{thin:'all',sour:'sharp'},{drainage:'clear'})]).skeleton,'③')
  assert.equal(decide([cup('1','bad',{thin:'all',bitter:'late'})]).action,'keep')
  assert.equal(decide([cup('1','bad',{sour:'sharp',astringent:'gritty'})]).action,'keep')
  assert.equal(decide([cup('1','bad',{thin:'all',astringent:'dry'})]).action,'keep')
  let recent=cup('2','bad',{bitter:'rising'}, {},'②')
  let earlier=cup('1','bad',{bitter:'rising'})
  assert.equal(decide([recent,earlier]).action,'stop')
  assert.deepEqual(decide([recent,earlier]).avoid_skeletons,['①'])
  assert.equal(decide([cup('1','bad',{bitter:'woody'})]).action,'stop')
})
test('3 杯才给观察汇总；未评杯打断连续性，跨人/豆/模式不进材料',()=>{
  const a=cup('A','good'), b=cup('B','good'), c=cup('C','good')
  assert.equal(decide([a,b]).summary,null)
  assert.equal(decide([a,b,c]).summary.cups,3)
  b.feedback.person_id='other'
  assert.equal(decide([a,b,c]).summary,null)
  a.brew.bean_id='other'
  c.brew.mode='manual'
  assert.equal(decide([a,b,c]).action,'new')
  const unrated=cup('unrated','good'); unrated.feedback=null
  assert.equal(decide([unrated,cup('earlier','bad',{thin:'all'})]).action,'keep')
})
test('估值无法证实耐萃；旧来源缺失保守处理',()=>{
  assert.equal(agSource({ag_color:94,ag_estimated:false}),'measured')
  assert.equal(agSource({ag_color:94}),'estimated')
  assert.equal(agSource({ag_color:90,ag_source:'missing'}),'missing')
  assert.equal(agSource({ag_color:null}),'missing')
})
test('曲线峰值、尾段流速与缺口按实际采样；不把手冲视作故障',()=>{
  const payload={recipe:{grandWater:10,pours:[{},{}]}}
  const point=(elapsedS,cupG,waterMl,stage)=>({elapsedS,cupG,waterMl,stage})
  const samples=[point(0,0,0,1),point(1,2,4,1),point(2,5,7,2),point(3,6,10,2)]
  const snap=curveSnapshot({samples,machine_completion:'program_ended'},payload)
  assert.equal(snap.duration_s,3)
  assert.equal(snap.peak_flow_g_s,3)
  assert.equal(snap.tail_flow_g_s,1)
  assert.equal(snap.stage_splits,0)
  assert.deepEqual(snap.flags,[])
  assert.equal(curveSnapshot({samples:[],machine_completion:'manual'},payload),null)
  const broken=curveSnapshot({samples:[samples[0],{...samples.at(-1),waterMl:13}]},payload)
  assert.equal(broken.missing_intervals,1)
  assert.ok(!broken.flags.includes('sampling_gap'))
  assert.ok(broken.flags.includes('excess_water'))
  const c=cup('bad','bad',{sour:'sharp'})
  c.brew.observations={curve_snapshot:broken}
  assert.equal(decide([c]).action,'retry')
})

test('自己的磨豆机只给调磨提示，仍允许按原方冲；明确冷热切换重新拟方',()=>{
  const self = cup('s','ok',{sour:'sharp'})
  self.brew.mode = self.recipe.mode = 'grind_own'
  const keep = decide([self],{mode:'grind_own'})
  assert.equal(keep.action,'keep')
  assert.match(keep.userMessage,/自己的磨豆机/)
  const hot = cup('h','good')
  const iced = decide([hot],{goal:'冰冲',bypassMl:10})
  assert.deepEqual([iced.action,iced.skeleton,iced.target_ratio,iced.bypass_ml],['new','⑥',10,0])
  hot.recipe.skeleton = '⑥'
  hot.recipe.payload.recipe.grandWater = 150
  const freshHot = decide([hot],{goal:'热冲'})
  assert.deepEqual([freshHot.action,freshHot.target_ratio,freshHot.bypass_ml],['new',16,0])
})
test('采样时长差异不覆盖品饮反馈，长时间采样缺失仍提示复核',()=>{
  const samples = [0,1,3].map(t=>({elapsedS:t,cupG:t,waterMl:t,stage:1}))
  const sparse = curveSnapshot({samples,machine_completion:'program_ended'},{recipe:{grandWater:15}})
  assert.deepEqual(sparse.flags,[])
  const c = cup('now','bad',{thin:'all'},{drainage:'clear',cooling:'weak'})
  c.brew.observations = {curve_snapshot:sparse}
  assert.equal(decide([c]).action,'switch')
  samples.push({elapsedS:40,cupG:10,waterMl:15,stage:1})
  c.brew.observations.curve_snapshot = curveSnapshot({samples,machine_completion:'program_ended'},{recipe:{grandWater:15}})
  assert.equal(decide([c]).action,'retry')
  const prior = cup('prior','ok',{thin:'all'})
  prior.brew.observations = {curve_snapshot:{duration_s:100,flags:[]}}
  c.brew.observations = {curve_snapshot:{duration_s:121,flags:[]}}
  assert.equal(decide([c,prior]).action,'switch')
  c.brew.observations.dripper='V60'
  for (const dripper of ['V60','Origami']) {
    prior.brew.observations.dripper=dripper
    assert.equal(decide([c,prior]).action,'switch')
  }
  prior.recipe.skeleton='③'
  assert.notEqual(decide([c,prior]).action,'retry')
})

test('估值低不能证明中深烘，实测与明确标注可选专用骨架；旧偏好不干预调方',()=>{
  assert.notEqual(decide([],{bean:{...bean,ag_color:70,ag_estimated:true}}).skeleton,'⑦')
  assert.equal(decide([],{bean:{...bean,ag_color:70,ag_estimated:false}}).skeleton,'⑦')
  assert.equal(decide([],{bean:{...bean,roast_level:'深烘焙'}}).skeleton,'⑦')
  const agree = decide([cup('t','ok',{bitter:'rising'},{direction:'less'})])
  assert.deepEqual([agree.axis,agree.delta],['grind',1])
  const conflict = decide([cup('t','ok',{bitter:'rising'},{direction:'more'})])
  assert.deepEqual(conflict,agree)
})

test('按位置、方向和反证选变量，混合症状保留复核',()=>{
  for (const [details,axis,sign] of [
    [{sour:'sharp'},'grind',-1],[{sour:'nosweet'},'grind',-1],[{thin:'empty'},'grind',-1],
    [{bitter:'rising'},'grind',1],[{bitter:'burnt'},'temperature',-1],[{muddy:'murky'},'grind',1],
    [{bitter:'finish'},'tail_temperature',-1],[{muddy:'stale'},'tail_temperature',-1],
    [{thin:'finish'},'tail_temperature',1],[{astringent:'dry'},'grind',1],
    [{sour:'sharp',thin:'all'},'grind',-1],[{bitter:'rising',astringent:'dry'},'grind',1]
  ]) {
    const d=decide([cup('cup','ok',details)])
    assert.deepEqual([d.action,d.axis,Math.sign(d.delta)],['tune',axis,sign])
  }
  for (const d of [{thin:'tail'},{bitter:'cool'},{sour:'green'},{astringent:'gritty'},
    {sour:'nosweet',bitter:'late'},{thin:'all',astringent:'tight'},{sour:'sharp',astringent:'dry'}])
    assert.equal(decide([cup('pair','ok',d)]).action,'keep')
})
test('只统计同段连续测得的注水中断；固件正常拆段和尾段旁通不判事故',()=>{
  const samples = [0,4,4,4,8].map((v,t)=>({elapsedS:t,cupG:t,waterMl:v,stage:1}))
  const trace = (volume,bypassMl) => curveSnapshot({samples},{bypassMl,recipe:{grandWater:volume,pours:[{volume}]}})
  assert.equal(trace(50,0).stage_splits,1)
  assert.ok(trace(50,0).flags.includes('stage_split'))
  assert.ok(!trace(50,10).flags.includes('stage_split'))
  assert.ok(!trace(130,0).flags.includes('stage_split'))
})
test('专用发酵/冰骨架遵循规则本编号；不用反馈跨越已知专用边界',()=>{
  const heavy = {...bean,process:'厌氧日晒',flavor:'强烈酒糟味贯穿整杯',roast_age_days:100}
  const agedHeavy = decide([],{bean:heavy})
  assert.deepEqual([agedHeavy.skeleton,agedHeavy.target_ratio,agedHeavy.bypass_ml],['⑤',13,40])
  const ice = decide([],{bean:heavy,goal:'冰饮'})
  assert.deepEqual([ice.skeleton,ice.target_ratio,ice.bypass_ml],['⑥',10,0])
  const keptWash={...bean,process:'浸渍水洗',flavor:'白花 红茶'}
  assert.equal(decide([cup('w','bad',{thin:'all'})],{bean:keptWash}).action,'tune')
  const tooWeak=cup('w','ok',{thin:'all'},{concentration:'weak'})
  tooWeak.recipe.payload.recipe.grandWater=210
  assert.equal(decide([tooWeak]).reason_code,'ratio_limit')
})
