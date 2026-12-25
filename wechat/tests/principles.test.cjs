const test=require('node:test')
const assert=require('node:assert/strict')
const client=require('../miniprogram/lib/plan-contract')
const cloud=require('../cloudfunctions/plan/contract')
const {sensory}=require('../miniprogram/lib/skeleton-selection')
const mock=require('./model-fixture.cjs')
const bean={id:'b',process:'水洗',ag_color:94,ag_source:'label'}
const base={bean,dose:15,mode:'xbloom',goal:'',person_id:1}
const first=(fields,goal='')=>client.buildPlan({...base,bean:{...bean,...fields},goal})
const dwell=p=>p.payload.recipe.pours.reduce((s,x)=>s+x.pausing,0)

test('日晒阈值只接受确值，估值或缺失不会命中，处理法中英文一致',()=>{
  for (const process of ['日晒','Natural','Anaerobic Natural']) {
    for (const ag_source of ['label','measured']) {
      const plan=first({process,ag_source,ag_color:95})
      assert.equal(plan.identity,'③')
      assert.equal(plan.payload.recipe.pours.length,5)
    }
    for (const ag_color of [94,95]) assert.ok(first({process,ag_color,ag_source:'estimated'}).decision.open)
    assert.equal(first({process,ag_color:90,ag_source:'missing'}).card.ag_color,null)
    assert.equal(first({process,ag_color:97},'请用四段').identity,'①')
  }
  assert.equal(first({ag_source:'missing',brew_notes:'本批难萃取'}).identity,'③')
  assert.equal(first({ag_source:'estimated',brew_notes:'本批不难萃取'}).identity,'①')
})
test('水洗看同批资料，驻留是相对倾向，滞流可以改变强度',()=>{
  assert.equal(first({origin:'巴拿马 2100m',flavor:'白花 茶香'}).identity,'①')
  assert.equal(first({brew_notes:'本批难萃取'}).identity,'③')
  assert.ok(dwell(first({}))>dwell(first({ag_color:90})))
  assert.ok(dwell(first({brew_notes:'曾有滞流'}))<dwell(first({})))
  assert.equal(first({process:'厌氧水洗',ag_color:95,flavor:'葡萄干、蓝莓果酱、肉桂、朗姆酒香'}).identity,'③')
  assert.equal(first({process:'CM浸渍水洗',flavor:'浓烈酒糟味盖过主体'}).identity,'⑤')
})
test('普通高 AG 日晒优先五段，明确强酵感及贯穿口感分别处理',()=>{
  const natural=flavor=>first({process:'日晒',ag_color:95,flavor}).identity
  assert.equal(natural('有酒香和果酱香'),'③')
  assert.equal(natural('强烈酒糟味'),'①')
  assert.equal(natural('强烈酒糟味贯穿整杯'),'⑤')
})
test('蜜处理看整体表达，香型、否定和长词不重复判酵感',()=>{
  const honey=flavor=>first({process:'黑蜜处理',flavor,ag_color:95})
  assert.equal(honey('果汁感、成熟果甜').decision.method,'日晒')
  assert.equal(honey('轻盈、酸质清晰').decision.method,'水洗')
  assert.ok(honey('热带水果、蓝莓').decision.open)
  assert.ok(honey('轻盈、饱满').decision.open)
  const profile=sensory({flavor:'杏仁、黑樱桃、无浓烈酒香、酒体'})
  assert.equal(profile.fermentation,'未确认')
  assert.deepEqual(profile.terms.map(t=>t.term).sort(),['杏仁','黑樱桃','酒体'].sort())
  assert.equal(sensory({flavor:'酒渍樱桃'}).fermentation,'有提示，强度待定')
})
function history(details,skeleton='①',extra={}) {
  const payload=client.startingPayload(bean,15,240,80,skeleton)
  const recipes=[{id:'r',bean_id:'b',mode:'xbloom',skeleton,payload}]
  const brews=[{id:'c',recipe_id:'r',bean_id:'b',person_id:1,mode:'xbloom',status:'completed',created_at:2}]
  const feedback=[{id:'c-p1',brew_id:'c',person_id:1,verdict:'bad',concentration:'just',
    defects:Object.keys(details),defect_detail:details,...extra}]
  return {...base,recipes,brews,feedback}
}
function references(prompt) {
  return JSON.parse(prompt.split('\n资料 JSON：')[1].split('\n输出约束：')[0]).constraints.reference_payloads
}
function draft(engine,input) {
  const {context,messages}=engine.prepare(input)
  const obj=JSON.parse(mock(messages[0].content))
  return {context,obj,validate:()=>engine.validate(JSON.stringify(obj),context)}
}
for (const [name,engine] of [['手机',client],['云端',cloud]]) {
  test(name+'上杯四段满意或未评，本杯指定五段，实际注水也必须五段',()=>{
    for (const reviewed of [true,false]) {
      const input=history({},'①',{verdict:'good'})
      if (!reviewed) input.feedback=[]
      input.goal='我要五段'
      const x=draft(engine,input)
      assert.equal(x.context.request.target_skeleton,'③')
      assert.equal(x.context.payload.recipe.pours.length,5)
      assert.equal(x.validate().payload.recipe.pours.length,5)
      x.obj.payload=input.recipes[0].payload
      assert.throws(x.validate,/4段/)
      input.brews[0].status='needs_review'
      assert.throws(()=>engine.prepare(input),/核对/)
    }
  })
  test(name+'首杯带对应骨架样板，版本回退不引入旧正文，校验段数与选择',()=>{
    const input={...base,bean:{...bean,process:'Natural',ag_color:95}}
    const prompt=engine.prepare(input,{release:'v1.9.9',content:'旧规则冲突'}).messages[0].content
    assert.doesNotMatch(prompt,/旧规则冲突|40、43、46/)
    const refs=references(prompt)
    assert.deepEqual(Object.keys(refs),['③'])
    assert.deepEqual(refs['③'].recipe.pours.map(p=>p.pausing),[14,18,15,13,0])
    assert.equal(refs['③'].recipe.grinderSize,53)
    const x=draft(engine,input)
    assert.equal(x.validate().skeleton,'③')
    x.obj.skeleton='①'
    x.obj.payload=client.startingPayload(bean,15,240)
    assert.throws(x.validate,/优先③/)
  })
  test(name+'直接检查模型收到的样板，保留并列选择和外磨隔离',()=>{
    const refs=input=>references(engine.prepare(input).messages[0].content)
    const open=refs({...base,bean:{...bean,ag_source:'estimated'}})
    assert.deepEqual(Object.keys(open),['①','③'])
    for (const sample of Object.values(open)) assert.equal(sample.recipe.pours.reduce((s,p)=>s+p.volume,0),240)
    const washed=refs({...base,bean:{...bean,ag_color:85}})['①'].recipe
    assert.equal(washed.grinderSize,50)
    assert.deepEqual(washed.pours.map(p=>p.pausing),[12,16,12,0])
    assert.ok(refs(base)['①'].recipe.pours[1].pausing>16)
    for (const gear of [{c40:{axle:'standard',clicks:24}},{grinder:{model:'custom',setting:'52'}}]) {
      const r=refs({...base,mode:'grind_own',...gear})['①'].recipe
      assert.ok(!('grinderSize' in r || 'rpm' in r))
    }
    assert.equal(refs(history({},'①',{verdict:'good'})),undefined)
  })
  test(name+'拒绝异常模型回复，允许合理微调及明确连续注水',()=>{
    for (const goal of ['请用四段','请用五段']) {
      const x=draft(engine,{...base,goal})
      const r=x.obj.payload.recipe
      r.grinderSize-=2
      r.pours[1].pausing+=3
      assert.equal(x.validate().payload.recipe.grinderSize,r.grinderSize)
      const original=r.grinderSize
      r.grinderSize=10
      assert.throws(x.validate,/研磨明显偏细/)
      r.grinderSize=80
      assert.throws(x.validate,/研磨明显偏粗/)
      r.grinderSize=original
      r.pours.forEach(p=>p.pausing=0)
      assert.throws(x.validate,/段间驻留/)
      r.pours.at(-1).pausing=10
      assert.throws(x.validate,/段间驻留/)
    }
    const x=draft(engine,{...base,goal:'全程连续注水'})
    x.obj.payload.recipe.pours.forEach(p=>p.pausing=0)
    x.validate()
  })
  test(name+'单杯尾苦或尾杂只降末两段，明确尾杂遵守温度区间，旧编号保留',()=>{
    for (const d of [{bitter:'finish'},{muddy:'stale'}]) for (const id of ['①','②']) {
      const input=history(d,id)
      const before=structuredClone(input.recipes[0].payload)
      const x=draft(engine,input)
      const p=x.obj.payload.recipe.pours
      if (d.bitter) p[2].temperature-=2
      const result=x.validate()
      assert.equal(result.skeleton,id)
      assert.equal(result.payload.recipe.rpm,80)
      assert.deepEqual(result.payload.recipe.pours.slice(0,2),before.recipe.pours.slice(0,2))
      assert.deepEqual(input.recipes[0].payload,before)
      p[3].flowRate=3.2
      assert.throws(x.validate,/变量|末两段水温/)
      p[3].flowRate=before.recipe.pours[3].flowRate
      p[0].temperature--
      assert.throws(x.validate,/变量|末两段水温/)
    }
  })
  test(name+'五段过强先回粗，有依据可只缩短驻留，反向与叠加均拒绝',()=>{
    const x=draft(engine,history({bitter:'rising'},'③'))
    assert.equal(x.validate().skeleton,'③')
    const r=x.obj.payload.recipe
    r.pours[1].pausing-=3
    x.obj.adjustment_basis='上次试磨跨度过大'
    assert.throws(x.validate,/变量/)
    r.grinderSize--
    assert.equal(x.validate().reason_code,'tune_pause_less')
    r.pours[1].pausing+=6
    assert.throws(x.validate,/变量/)
  })
  test(name+'先好后差两杯实际配方都要引用，C40 按具体磨和轴隔离',()=>{
    const input=history({sour:'sharp'})
    input.recipes.push({...structuredClone(input.recipes[0]),id:'good'})
    input.recipes[1].payload.recipe.grinderSize-=3
    input.brews.push({...input.brews[0],id:'old',created_at:1,recipe_id:'good'})
    input.feedback.push({id:'old-p1',brew_id:'old',person_id:1,verdict:'good',concentration:'just',defects:[]})
    const x=draft(engine,input)
    assert.equal(x.context.route.reference_id,'old')
    assert.ok(x.context.required.includes('recipe:good') && x.context.required.includes('recipe:r'))
    x.obj.citations=x.obj.citations.filter(n=>x.context.catalog[n].source!=='recipe:good')
    assert.throws(x.validate,/缺少引用/)
    input.mode='grind_own'
    input.c40={grinder_id:'g',axle:'standard',clicks:23}
    for (const row of input.recipes) {row.mode='c40';row.c40={...input.c40};row.payload=input.recipes[0].payload}
    input.brews.forEach((b,i)=>{b.mode='c40';b.actual_clicks=i?22:24;b.brewer_id='mock-bluetooth-device'})
    assert.doesNotMatch(engine.prepare(input).messages[0].content,/mock-bluetooth-device|brewer_id/)
    const c=draft(engine,input)
    assert.match(c.context.route.userMessage,/24.*22/)
    assert.equal(c.context.request.c40.clicks,23)
    assert.equal(c.validate().skeleton,'①')
    for (const change of [{axle:'red_clix'},{grinder_id:'different'}]) {
      const isolated=engine.prepare({...input,c40:{...input.c40,...change}})
      assert.doesNotMatch(isolated.messages[0].content,/actual_clicks|recipe:good/)
    }
  })
}

test('旧版苦味选项不自动认定尾苦，补充位置后才动后两段，保留原旁通温度',()=>{
  const input=history({bitter:'late'})
  Object.assign(input.recipes[0].payload,{bypassMl:10,bypassTempC:87})
  assert.equal(client.buildPlan(input).route.action,'keep')
  input.feedback[0].note='入口好，后段苦'
  const x=draft(client,input)
  assert.equal(x.context.route.axis,'tail_temperature')
  assert.equal(x.validate().payload.bypassTempC,87)
})
test('五段降强度后仍反复严重过萃才回四段，换滤杯不合并判断',()=>{
  const input=history({bitter:'rising'},'③')
  input.recipes.push({...structuredClone(input.recipes[0]),id:'prior'})
  input.brews.push({...input.brews[0],id:'prior',recipe_id:'prior',created_at:1})
  input.feedback.push({...input.feedback[0],id:'prior-p1',brew_id:'prior'})
  assert.equal(client.buildPlan(input).identity,'③')
  input.recipes[0].payload.recipe.grinderSize++
  assert.equal(client.buildPlan(input).identity,'①')
  input.brews[1].observations={dripper:'V60'}
  assert.equal(client.buildPlan(input).identity,'③')
})

test('已复用符合联动方向的满意杯时，不再缩短一次驻留',()=>{
  const input=history({bitter:'rising'},'③',{note:'整杯偏苦，越喝越明显',drainage:'clear'})
  const good={...structuredClone(input.recipes[0]),id:'good'}
  good.payload.recipe.grinderSize++
  good.payload.recipe.pours[2].pausing-=2
  input.recipes.push(good)
  input.brews.push({...input.brews[0],id:'earlier',recipe_id:'good',created_at:1})
  input.feedback.push({id:'earlier-p1',person_id:1,brew_id:'earlier',verdict:'good',concentration:'just',defects:[]})
  const plan=client.buildPlan(input)
  assert.equal(plan.route.reference_id,'earlier')
  assert.deepEqual(plan.payload,good.payload)
})

test('联动调整只接受对应反馈支持的变量与段次',()=>{
  const cases=[
    [history({bitter:'rising'},'③',{note:'整杯偏苦，越喝越明显',drainage:'clear'}),'mid_pause'],
    [history({thin:'finish'},'①',{verdict:'ok',drainage:'clear'}),'mid_pause'],
    [history({bitter:'rising'},'①',{verdict:'ok',concentration:'strong',note:'喝到后面有点苦'}),'finish_temperature']
  ]
  for (const [input,axis] of cases) {
    for (const engine of [client,cloud]) {
      const x=draft(engine,input)
      assert.equal(x.context.route.companion.axis,axis)
      const accepted=x.validate()
      assert.equal(accepted.skeleton,input.recipes[0].skeleton)
      x.obj.payload.recipe.pours[0].temperature--
      assert.throws(x.validate,/变量|尾温/)
    }
  }
})

for (const [name,engine] of [['手机',client],['云端',cloud]]) {
  const knowledge=x=>x.context.catalog.filter(c=>c?.source==='yiyi-knowledge').map(c=>c.excerpt).join('\n')
  test(name+'旧版浅烘和蜜处理分档随实测及表达变化，估值不套用',()=>{
    for (const [process,flavor,expected] of [
      ['水洗','',[13,18,14,0]],['日晒','',[14,14,12,0]],['红蜜','轻盈茶汤',[13,17,14,0]],
      ['蜜处理','成熟果甜',[14,14,12,0]],['蜜处理','蓝莓',[13,16,13,0]]
    ]) {
      const input={...base,bean:{...bean,process,flavor,ag_color:88}}
      const x=draft(engine,input)
      assert.deepEqual(x.validate().payload.recipe.pours.map(p=>p.pausing),expected)
      assert.match(knowledge(x),/浅烘首杯/)
      assert.doesNotMatch(knowledge(x),/## 新鲜豆|## 陈豆|## ⑥/)
    }
    const estimated=draft(engine,{...base,bean:{...bean,ag_source:'estimated'}})
    assert.deepEqual(estimated.obj.payload.recipe.pours.map(p=>p.pausing),[12,16,12,0])
    assert.match(knowledge(estimated),/## ③/)
    assert.match(knowledge(estimated),/## ①/)
    const ext=draft(engine,{...base,mode:'grind_own',c40:{axle:'standard',clicks:24}})
    assert.doesNotMatch(knowledge(ext),/## 本机研磨/)
  })
  test(name+'实际收取的样板含新鲜豆补偿，未知豆龄不套，陈豆和冰饮分流',()=>{
    const date=d=>new Date(Date.now()+8*3600000-d*86400000).toISOString().slice(0,10)
    const aged=(days,goal='',extra={})=>draft(engine,{...base,goal,bean:{...bean,ag_color:85,roast_date:date(days),...extra}})
    for (const [days,rest] of [[1,26],[4,23],[6,21],[7,16]]) {
      const x=aged(days)
      const r=x.validate().payload.recipe
      assert.equal(r.pours[1].pausing,rest)
      assert.equal(r.grinderSize,days<7?51:50)
      if (days<7) {
        assert.match(knowledge(x),/## 新鲜豆/)
        assert.deepEqual(r.pours.map(p=>p.temperature),[92,91,91,89])
        assert.ok(r.pours.every(p=>p.flowRate===3))
      }
    }
    const old=aged(90)
    const p=old.validate().payload
    assert.deepEqual([p.recipe.grandWater,p.bypassMl,p.bypassTempC],[195,40,92])
    assert.deepEqual(p.recipe.pours.map(p=>p.volume),[30,55,55,55])
    assert.match(knowledge(old),/## 陈豆/)
    assert.equal(aged(89).validate().payload.bypassMl,undefined)
    const ice=aged(90,'冰饮')
    assert.equal(ice.validate().payload.recipe.grandWater,150)
    assert.doesNotMatch(knowledge(ice),/## 陈豆/)
    assert.match(knowledge(ice),/## ⑥/)
    const heavy=aged(90,'',{flavor:'浓烈酒糟味贯穿整杯'})
    assert.equal(heavy.validate().skeleton,'⑤')
    assert.equal(heavy.obj.payload.bypassMl,40)
    assert.match(knowledge(heavy),/## ⑤/)
  })
  test(name+'五段回退档可执行，过短驻留无法冒充五段',()=>{
    const x=draft(engine,{...base,goal:'请用五段',bean:{...bean,brew_notes:'曾有滞流'}})
    assert.deepEqual(x.validate().payload.recipe.pours.map(p=>p.pausing),[13,15,13,12,0])
    x.obj.payload.recipe.pours[1].pausing=1
    assert.throws(x.validate,/中间三段/)
  })
  test(name+'五段单独判断尾段，保留前三段，验证本地与模型调整范围',()=>{
    for (const defect of ['bitter','thin']) {
      const input=history({[defect]:'finish'},'③',{drainage:'clear'})
      const x=draft(engine,input)
      const before=input.recipes[0].payload.recipe.pours
      assert.match(knowledge(x),/## 尾段/)
      for (const payload of [x.context.payload,x.validate().payload]) {
        const p=payload.recipe.pours
        assert.deepEqual(p.slice(0,3),before.slice(0,3))
        assert.ok(p.slice(-2).every((q,i)=>(q.temperature-before[i+3].temperature)*(defect==='thin'?1:-1)>0))
        if (defect==='thin') assert.ok(p[3].pausing>before[3].pausing)
      }
      x.obj.payload.recipe.pours[2].temperature--
      assert.throws(x.validate,/变量/)
    }
  })
  test(name+'④⑦和厚粉床使用相应样板，旧云端版本不会盖掉新库',()=>{
    const hot=draft(engine,{...base,goal:'用骨架4'})
    assert.match(knowledge(hot),/## ④/)
    assert.match(hot.validate().risks.join(''),/高温探索/)
    const clear=draft(engine,{...base,bean:{...bean,brew_notes:'没有滞流，也无尾涩'}})
    assert.deepEqual(clear.obj.payload,draft(engine,base).obj.payload)
    assert.deepEqual(hot.validate().payload.recipe.pours.map(p=>p.temperature),[95,95,94,94])
    const dark=draft(engine,{...base,bean:{...bean,ag_color:70,roast_level:'深烘'}})
    assert.match(knowledge(dark),/## ⑦/)
    assert.deepEqual(dark.validate().payload.recipe.pours.map(p=>p.temperature),[85,83,82,80])
    dark.obj.payload.recipe.grinderSize=65
    dark.validate()
    const ice=draft(engine,{...base,goal:'冰饮'})
    ice.obj.payload.recipe.grinderSize=35
    ice.validate()
    ice.obj.payload.recipe.grinderSize=10
    assert.throws(ice.validate,/明显偏细/)
    const thick=draft(engine,{...base,dose:18})
    assert.ok(thick.validate().payload.recipe.pours[0].pausing>=25)
    const fallback=engine.prepare(base,{release:'v2.0.0',revision:1,content:'旧版测试占位'})
    assert.match(knowledge(fallback),/v2\.0\.1/)
    assert.doesNotMatch(knowledge(fallback),/旧版测试占位/)
  })
}
