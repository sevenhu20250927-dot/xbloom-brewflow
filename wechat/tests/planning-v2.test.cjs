const test=require('node:test')
const assert=require('node:assert/strict')
const client=require('../miniprogram/lib/plan-contract')
const cloud=require('../cloudfunctions/plan/contract')
const {plan}=require('../miniprogram/lib/planning')
const {baseline}=require('../miniprogram/lib/knowledge-edition')
const bean={id:'sim-bean',name:'测试水洗',process:'水洗',ag_color:94,ag_estimated:true,flavor:'青柠 白茶'}
const machine=client.startingPayload(bean,15,225,90)
const recipe={id:'sim-recipe',bean_id:bean.id,mode:'xbloom',skeleton:'①',payload:machine}
const brew={id:'sim-cup',status:'completed',bean_id:bean.id,recipe_id:recipe.id,person_id:1,mode:'xbloom',created_at:10}
const clean={id:'sim-cup-p1',person_id:1,bean_id:bean.id,brew_id:brew.id,concentration:'just',verdict:'good',defects:[]}
test('只有酸没甜与尖酸同向，保留原水温',()=>{
  const hot=structuredClone(machine)
  hot.recipe.pours[0].temperature=95
  const input=options({recipes:[{...recipe,payload:hot}],feedback:[{...clean,verdict:'ok',defects:['sour'],defect_detail:{sour:'nosweet'}}]})
  for (const engine of [client,cloud]) {
    const result=draft(engine,input).check()
    assert.deepEqual(result.payload.recipe.pours,hot.recipe.pours)
    assert.ok(result.payload.recipe.grinderSize<hot.recipe.grinderSize)
  }
})
function options(change={}) {
  return {bean,dose:15,mode:'xbloom',goal:'',person_id:1,recipes:[recipe],brews:[brew],feedback:[clean],
    experiences:[],preference:{person_id:1,target_ratio:17,bypass_ml:10,preference_text:'不可进入拟方的私人旧文本'},...change}
}
function draft(contract,input,edition=baseline) {
  const {context,messages}=contract.prepare(input,edition)
  const content=messages[0].content
  const obj=JSON.parse(require('./model-fixture.cjs')(content))
  return {context,obj,content,check:raw=>contract.validate(JSON.stringify(raw||obj),context)}
}
const zp6 = {model:'zp6',setting:'5.2'}
test('尾杂拟方先向模型提供推荐尾温和区间，接受区间内方案',()=>{
  const payload=structuredClone(machine)
  payload.recipe.pours.forEach((part,index)=>{part.temperature=[93,92,92,88][index]})
  const input=options({recipes:[{...recipe,payload}],feedback:[{
    ...clean,verdict:'ok',defects:['muddy'],defect_detail:{muddy:'stale'}
  }]})
  for (const engine of [client,cloud]) {
    const planned=draft(engine,input)
    const {constraints}=JSON.parse(planned.content.split('\n资料 JSON：')[1].split('\n输出约束：')[0])
    assert.deepEqual(constraints.tail_temperature_ranges,[
      {stage:3,original_c:92,recommended_c:88,min_c:87,max_c:89},
      {stage:4,original_c:88,recommended_c:85,min_c:84,max_c:86}
    ])
    const temperatures=result=>result.payload.recipe.pours.map(p=>p.temperature)
    const tooSmall=structuredClone(planned.obj)
    tooSmall.payload.recipe.pours[2].temperature=91
    tooSmall.payload.recipe.pours[3].temperature=87
    assert.throws(()=>planned.check(tooSmall),/87–89℃.*84–86℃/)
    const milder=structuredClone(planned.obj)
    milder.payload.recipe.pours[2].temperature=89
    milder.payload.recipe.pours[3].temperature=86
    assert.deepEqual(temperatures(planned.check(milder)),[93,92,89,86])
    const tooLow=structuredClone(planned.obj)
    tooLow.payload.recipe.pours[2].temperature=86
    assert.throws(()=>planned.check(tooLow),/87–89℃/)
    assert.deepEqual(temperatures(planned.check()),[93,92,88,85])
    assert.deepEqual(temperatures(planned.context),[93,92,88,85])
  }
})
test('灰度回归：同豆首杯后连续三次反馈，实际采用的配方传给下一次拟方',()=>{
  for (const engine of [client,cloud]) {
    const history={recipes:[],brews:[],feedback:[]}
    let next=draft(engine,options(history)).check()
    const record=(i,defect,detail,extra={})=>{
      const id='gray-cup-'+i
      const recipeId='gray-recipe-'+i
      history.recipes.unshift({...recipe,id:recipeId,payload:next.payload,skeleton:next.skeleton})
      history.brews.unshift({...brew,id,recipe_id:recipeId,created_at:i,observations:{machine_completion:'program_ended'}})
      history.feedback.unshift({...clean,id:id+'-p1',brew_id:id,verdict:'ok',defects:[defect],
        defect_detail:{[defect]:detail},drainage:'clear',...extra})
      const plan=draft(engine,options(history))
      next=plan.check()
      if (detail==='stale') {
        const ruleId='feedback.tail_muddy.lower_temperature'
        assert.equal(next.rule_id,ruleId)
        assert.ok(plan.content.includes(ruleId))
        const changedGrind=structuredClone(plan.obj)
        changedGrind.payload.recipe.grinderSize++
        assert.throws(()=>plan.check(changedGrind),/只允许按反馈方向/)
        const unchangedTail=structuredClone(plan.obj)
        unchangedTail.payload.recipe.pours.at(-1).temperature=plan.context.tuneBase.recipe.pours.at(-1).temperature
        assert.throws(()=>plan.check(unchangedTail),/只允许按反馈方向/)
      }
      return plan.context.route
    }
    const first=structuredClone(next.payload.recipe)
    assert.equal(record(1,'sour','sharp_nosweet').axis,'grind')
    assert.equal(next.payload.recipe.grinderSize,first.grinderSize-1)
    assert.deepEqual(next.payload.recipe.pours,first.pours)
    const afterGrind=structuredClone(next.payload.recipe)
    assert.equal(record(2,'sour','sharp',{cooling:'sweeter'}).axis,'early_temperature')
    assert.deepEqual(next.payload.recipe.pours.map(p=>p.temperature),
      afterGrind.pours.map((p,i)=>p.temperature+(i<2?1:0)))
    const afterWarm=structuredClone(next.payload.recipe)
    assert.equal(record(3,'muddy','stale').axis,'tail_temperature')
    assert.deepEqual(next.payload.recipe.pours.slice(0,-2),afterWarm.pours.slice(0,-2))
    assert.ok(next.payload.recipe.pours.slice(-2).every((p,i)=>p.temperature<afterWarm.pours.slice(-2)[i].temperature))
    assert.equal(next.payload.recipe.grinderSize,afterWarm.grinderSize)
  }
})
const millRule = {name:'ZP6',note:'水洗用五段'}
const own = options({mode:'grind_own',grinder:zp6,equipment_notes:{grinder:millRule}})
test('ZP6 水洗用五段，手机与共享拟方按命中规则生成和校验实际注水',()=>{
  const simulated={release:'v1.10.0',revision:3,content:'虚构经验资料，仅供离线验证'}
  for (const engine of [client,cloud]) for (const edition of [baseline,simulated]) {
    for (const card of [bean,{...bean,process:'Washed',ag_color:null},{...bean,ag_estimated:false}]) {
      const run=draft(engine,{...own,bean:card},edition)
      assert.equal(run.context.request.target_skeleton,'③')
      assert.match(run.content,/equipment_notes 与经验库同级/)
      const result=run.check()
      assert.equal(result.skeleton,'③')
      assert.equal(result.payload.recipe.pours.length,5)
      assert.equal(result.payload.recipe.grandWater,255)
      assert.equal(result.payload.bypassMl,10)
      assert.equal(result.payload.bypassTempC,92)
      assert.ok(result.evidence.some(r=>r.source==='equipment:grinder' && r.excerpt===millRule.note))
      const citations=run.obj.citations.filter(i=>run.context.catalog[i].source!=='equipment:grinder')
      assert.throws(()=>run.check({...run.obj,citations}),/缺少引用/)
      const four=client.startingPayload(card,15,255)
      for (const skeleton of ['①','③']) {
        assert.throws(()=>run.check({...run.obj,skeleton,payload:four,rationale:['已按 ZP6 采用五段']}),/骨架③.*4段/)
      }
      const hot=structuredClone(run.obj)
      hot.payload.recipe.pours[0].temperature=101
      assert.throws(()=>run.check(hot),/水温/)
    }
  }
})

test('器材指令按处理法生效，手动覆盖优先，修方不跳回默认，冲突给出提示',()=>{
  const fromNote=(note,process='水洗')=>draft(client,{...own,bean:{...bean,process},equipment_notes:{grinder:{...millRule,note}}})
  for (const note of ['水洗豆，使用骨架3','水洗用五段，日晒用四段','日晒用四段。水洗豆默认使用5段','ZP6 水洗用五段','如果是水洗，走五段']) {
    assert.equal(fromNote(note).check().payload.recipe.pours.length,5,note)
  }
  for (const note of ['水洗不用五段','水洗用五段吗？','如果太淡，请用五段','如果太淡，水洗用五段','日晒，使用五段','细粉较多']) {
    assert.equal(fromNote(note).context.request.target_skeleton,undefined,note)
  }
  assert.equal(fromNote(millRule.note,'日晒').context.request.target_skeleton,undefined)
  assert.equal(fromNote('水洗用五段，日晒用四段','日晒').context.request.target_skeleton,'①')
  assert.equal(fromNote('蜜处理用骨架3','蜜处理').context.request.target_skeleton,'③')
  assert.throws(()=>fromNote('水洗用五段，骨架1'),/器材规则指定了不同骨架/)
  const conflict={...own,equipment_notes:{grinder:millRule,dripper:{name:'V60',note:'水洗用四段'}}}
  assert.throws(()=>draft(client,conflict),/器材规则指定了不同骨架/)
  const manual=draft(client,{...conflict,goal:'这杯用四段'}).check()
  assert.equal(manual.skeleton,'①')
  const five=draft(client,own).check()
  const four=draft(client,{...own,revision:{current_payload:five.payload,skeleton:'③',note:'改成四段'}}).check()
  assert.equal(four.payload.recipe.pours.length,4)
  const keep=draft(client,{...own,revision:{current_payload:four.payload,skeleton:'①',note:'保持'}}).check()
  assert.deepEqual(keep.payload,four.payload)
  const ice=draft(client,{...own,goal:'冰饮'}).check()
  assert.equal(ice.skeleton,'⑥')
  assert.match(ice.rationale.join(''),/未采用/)
  const history=draft(client,options({equipment_notes:{dripper:{name:'V60',note:'水洗用五段'}}})).check()
  assert.deepEqual(history.payload,machine)
  assert.equal(history.skeleton,'①')
  assert.match(history.rationale.join(''),/沿用同豆反馈方案/)
})

test('实际选择的磨和滤杯独立生效，同名、停用、未选器材不串用，模拟个人 DeepSeek 与本地一致',async t=>{
  const personal=require('../miniprogram/lib/personal-deepseek')
  t.mock.method(personal,'configured',()=>true)
  t.mock.method(require('../miniprogram/lib/published-knowledge'),'forPlanning',async()=>baseline)
  t.mock.method(personal,'complete',async messages=>({content:require('./model-fixture.cjs')(messages[0].content),model:'离线模拟'}))
  const state={people:[{id:1}],preferences:[],grinders:[
    {id:'a',name:'ZP6',recipe_prompt:'水洗用五段'},{id:'b',name:'ZP6'},
    {id:'c',name:'ZP6',recipe_prompt:'水洗用五段',archived:true}],
    drippers:[{id:'v60',name:'V60',recipe_prompt:'水洗用五段'}]}
  for (const useAI of [false,true]) {
    const make=(grinder_id,dripperId='flat',goal='')=>plan({state,bean,mode:'grind_own',goal,dose:15,person_id:1,
      grinder:{...zp6,grinder_id},dripperId,useAI})
    const withMill=await make('a')
    assert.equal(withMill.payload.recipe.pours.length,5)
    assert.ok(withMill.evidence.some(r=>r.source==='equipment:grinder'))
    assert.equal((await make('a','flat','本杯用四段')).payload.recipe.pours.length,4)
    for (const id of ['b','c']) assert.equal((await make(id)).payload.recipe.pours.length,4)
    const withFilter=await make('b','v60')
    assert.equal(withFilter.payload.recipe.pours.length,5)
    assert.ok(withFilter.evidence.some(r=>r.source==='equipment:dripper'))
    const xb=await plan({state,bean,mode:'xbloom',goal:'',dose:15,person_id:1,useAI})
    assert.equal(xb.payload.recipe.pours.length,4)
  }
})

test('共享拟方的旧服务即使返回成功，手机仍拦截与 ZP6 规则不符的四段程序',async t=>{
  const before={wx:global.wx,app:global.getApp}
  t.after(()=>{global.wx=before.wx; global.getApp=before.app})
  t.mock.method(require('../miniprogram/lib/personal-deepseek'),'configured',()=>false)
  global.getApp=()=>({globalData:{cloudEnv:'offline'}})
  const calls=[]
  global.wx={cloud:{callFunction:async ({data})=>{
    calls.push(data)
    return {result:{ok:true,data:{status:'succeeded',result:{skeleton:'③',payload:machine}}}}
  }}}
  const state={people:[{id:1}],preferences:[],grinders:[{id:'a',name:'ZP6',recipe_prompt:millRule.note}]}
  await assert.rejects(plan({state,bean,mode:'grind_own',goal:'',dose:15,person_id:1,useAI:true,
    grinder:{...zp6,grinder_id:'a'}}),/骨架 ③.*4 段注水/)
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].input.equipment_notes.grinder,millRule)
})

test('自研磨由程序补齐机器研磨字段，同时校验真实注水参数',()=>{
  const first=options({recipes:[],brews:[],feedback:[],goal:'细粉较多'})
  for (const engine of [client,cloud]) {
    for (const gear of [{grinder:{model:'custom',setting:'52'}},{grinder:{model:'df64_lsv3',setting:'52'}},{c40:{axle:'standard',clicks:24}}]) {
      const x=draft(engine,{...first,mode:'grind_own',...gear})
      const {grinderSize,rpm}=x.context.payload.recipe
      for (const oldFields of [{grinderSize:52,rpm:100},{}]) {
        const reply=structuredClone(x.obj)
        delete reply.payload.recipe.grinderSize
        delete reply.payload.recipe.rpm
        Object.assign(reply.payload.recipe,oldFields)
        reply.payload.recipe.pours[0].temperature=91
        const result=x.check(reply)
        assert.equal(result.payload.recipe.grinderSize,grinderSize)
        assert.equal(result.payload.recipe.rpm,rpm)
        assert.equal(result.payload.recipe.pours[0].temperature,91)
      }
      assert.equal(x.obj.payload.recipe.grinderSize,undefined)
      assert.equal(x.obj.payload.recipe.rpm,undefined)
      x.obj.payload.recipe.pours[0].temperature=105
      assert.throws(()=>x.check(),/段水温/)
    }
    const full=draft(engine,first)
    full.obj.payload.recipe.grinderSize=52
    assert.equal(full.check().payload.recipe.grinderSize,52)
    full.obj.payload.recipe.rpm=175
    assert.throws(()=>full.check(),/转速/)
  }
})
test('本地自研磨保留细粉观察和自选刻度，未知调参要求仍须明确',async()=>{
  const input=options({mode:'grind_own',grinder:{model:'df64_lsv3',setting:'52'},recipes:[],brews:[],feedback:[]})
  const local=goal=>plan({...input,goal,useAI:false,state:{...input,people:[{id:1}],preferences:[]}})
  const base=await local('')
  const result=await local('细粉较多')
  assert.deepEqual(result.payload,base.payload)
  assert.equal(result.goal,'细粉较多')
  assert.match(result.rationale.join(''),/细粉较多/)
  await assert.rejects(local('细粉较多，末段降温'),/DeepSeek/)
})
test('首杯按实际过粉水换算比例，修方、同豆和专用结构保留原旁通',async()=>{
  const pref={person_id:1,bypass_percent:10,target_ratio:15,recipe_prompt:'保留白茶香',preference_text:'旧笔记不发送'}
  const first=options({preference:pref,brews:[],recipes:[],feedback:[]})
  for (const engine of [client,cloud]) {
    for (const [dose,water,bypass] of [[15,225,25],[12,180,20]]) {
      const x=draft(engine,{...first,dose})
      assert.equal(x.check().payload.recipe.grandWater,water)
      assert.equal(x.check().payload.bypassMl,bypass)
      assert.equal(x.check().payload.bypassTempC,92)
      assert.match(x.content,/保留白茶香/)
      assert.doesNotMatch(x.content,/旧笔记不发送/)
      const wrong=structuredClone(x.obj);wrong.payload.bypassMl=bypass+1
      assert.throws(()=>x.check(wrong),/水|旁通/)
    }
    const explicit=draft(engine,{...first,goal:'1:16'})
    assert.equal(explicit.check().payload.bypassMl,27)
    const actual={...machine,bypassMl:10,bypassTempC:92}
    const paired=draft(engine,options({preference:pref,recipes:[{...recipe,payload:actual}]}))
    assert.equal(paired.check().payload.bypassMl,10)
    const revised=draft(engine,{...first,revision:{current_payload:actual,note:'保持',skeleton:'①'}})
    assert.match(revised.content,/保留白茶香/)
    assert.equal(revised.check().payload.bypassMl,10)
    const huge={...first,preference:{...pref,bypass_percent:85}}
    assert.throws(()=>draft(engine,huge),/500 ml/)
    assert.equal(draft(engine,{...huge,goal:'冰冲'}).check().payload.bypassMl,undefined)
    assert.equal(draft(engine,{...huge,bean:{...bean,roast_date:'2020-01-01'}}).check().payload.bypassMl,40)
    const other=draft(engine,{...first,person_id:2})
    assert.doesNotMatch(other.content,/保留白茶香/)
    assert.equal(other.check().payload.bypassMl,undefined)
  }
  const local=await plan({...first,goal:'更浓',useAI:false,state:{...first,people:[{id:1}],preferences:[pref]}})
  assert.equal(local.payload.recipe.grandWater,210)
  assert.equal(local.payload.bypassMl,23)
})
test('云端和手机锁定反馈调整；异人反馈与旧偏好不入提示',()=>{
  for (const engine of [client,cloud]) {
    const pref=draft(engine,options({brews:[],recipes:[],feedback:[]}))
    assert.equal(pref.check().payload.recipe.grandWater,255)
    assert.equal(pref.check().payload.bypassMl,10)
    assert.doesNotMatch(pref.content,/不可进入拟方/)
    const strong={...clean,concentration:'strong',verdict:'bad',defects:['bitter'],defect_detail:{bitter:'rising'}}
    const x=draft(engine,options({feedback:[strong,{...strong,id:'sim-cup-p2',person_id:2,note:'隔离的原话'}]}))
    assert.equal(x.check().payload.recipe.grandWater,240)
    assert.equal(x.check().payload.bypassMl,undefined)
    assert.doesNotMatch(x.content,/隔离的原话|不可进入拟方/)
    assert.ok(x.content.indexOf('本人最近品饮反馈')<x.content.indexOf('库存豆卡'))
    assert.ok(x.content.indexOf('尹壹壹经验库')<x.content.indexOf('输出约束：'))
    const changed=structuredClone(x.obj)
    changed.payload.recipe.grinderSize++
    assert.throws(()=>x.check(changed),/本轮允许范围/)
    const qa=draft(engine,options({feedback:[],dose:12}))
    assert.equal(qa.check().payload.recipe.grandWater,180)
    assert.equal(qa.check().reason_code,'no_feedback')
    const foreign=draft(engine,options({feedback:[],brews:[{...brew,person_id:2}]}))
    assert.equal(foreign.check().payload.recipe.grandWater,255)
    assert.doesNotMatch(foreign.content,/sim-cup|sim-recipe/)
  }
})
test('反馈能覆盖首杯选型；确认严重欠萃才转③，整体过强先回粗',()=>{
  for (const engine of [client,cloud]) for (const [defect,detail,skeleton] of [['sour','sharp','③'],['bitter','rising','①']]) {
    const x=draft(engine,options({feedback:[{...clean,verdict:'bad',drainage:'clear',cooling:defect==='sour'?'weak':undefined,defects:[defect],defect_detail:{[defect]:detail}}]}))
    const accepted=x.check()
    assert.equal(accepted.skeleton,skeleton)
    assert.match(accepted.reason_code,skeleton==='③'?/switch/:/tune_grind/)
    assert.equal(accepted.payload.recipe.grandWater,225)
    if (skeleton==='③') assert.deepEqual(accepted.payload.recipe.pours.map(s=>s.pausing),[14,18,15,13,0])
    else assert.ok(accepted.payload.recipe.grinderSize>machine.recipe.grinderSize)
    const wrong=structuredClone(x.obj);wrong.skeleton='②'
    assert.throws(()=>x.check(wrong),/骨架/)
  }
})
test('本地和 AI 的同豆继承、粉量缩放及陈豆过粉水/旁通一致',async()=>{
  for (const data of [options({dose:12}),options({bean:{...bean,roast_date:'2020-01-01'},brews:[],feedback:[],recipes:[]})]) {
    const state={...data,people:[{id:1}],preferences:[data.preference]}
    const local=await plan({...data,state,useAI:false})
    const generated=draft(client,data).check()
    assert.deepEqual(local.payload,generated.payload)
    if (data.bean.roast_date) {
      assert.equal(local.payload.bypassMl,40);assert.equal(local.payload.bypassTempC,92)
      assert.equal(local.payload.recipe.grandWater,195)
    }
  }
})
test('改冰饮重建三段热水程序；自磨口味调整保留机器程序并显示手动提示',async()=>{
  for(const engine of [client,cloud]) {
    const ice=draft(engine,options({goal:'冰饮'})).check()
    assert.equal(ice.skeleton,'⑥')
    assert.equal(ice.payload.recipe.grandWater,150)
    assert.equal(ice.payload.bypassMl,undefined)
    assert.equal(ice.payload.recipe.pours.length,3)
    const own=options({mode:'grind_own',brews:[{...brew,mode:'grind_own'}],recipes:[{...recipe,mode:'grind_own'}],
      feedback:[{...clean,verdict:'ok',defects:['sour'],defect_detail:{sour:'sharp'}}]})
    const x=draft(engine,own); x.obj.rationale=['按上杯水量'];x.obj.risks=['现场核对']
    const next=x.check()
    assert.deepEqual(next.payload,machine)
    assert.match(next.risks.join(''),/自己的磨豆机/)
  }
})

test('只降低末段水温 1℃，保留段数、骨架及其余参数；点名换骨架仍可换',()=>{
  const revision={current_payload:machine,skeleton:'①',note:'只把最后一段温度降低 1℃'}
  for (const engine of [client,cloud]) {
    const x=draft(engine,options({revision}))
    x.obj.payload.recipe.pours.at(-1).temperature--
    assert.equal(x.check().payload.recipe.pours.at(-1).temperature,machine.recipe.pours.at(-1).temperature-1)
    for (const modify of [
      r=>{ r.pours[0].volume+=r.pours.pop().volume; r.grinderSize++ },
      r=>{ r.grinderSize++ },
      r=>{ r.pours[0].temperature-- },
      r=>{ r.pours.at(-1).temperature-=2 },
      r=>{ r.pours.at(-1).temperature++; r.grinderSize++ }
    ]) {
      const wrong=structuredClone(x.obj)
      modify(wrong.payload.recipe)
      delete wrong.payload.recipe.grandWater
      assert.throws(()=>x.check(wrong),/段数|变量|未指定|幅度|无关/)
    }
    const chosen=draft(engine,options({revision:{...revision,note:'改用五段'}})).check()
    assert.equal(chosen.skeleton,'③'); assert.equal(chosen.payload.recipe.pours.length,5)
    const lastPour=draft(engine,options({revision:{...revision,note:'第四段降温1℃'}}))
    lastPour.obj.skeleton='②'
    assert.throws(()=>lastPour.check(),/骨架/)
  }
})

test('审核意见从骨架1改到骨架3，手机及云端都校验目标和实际注水段数',()=>{
  const simulatedEdition={release:'v1.10.0',revision:3,content:'虚构经验资料，仅供离线验证'}
  for (const engine of [client,cloud]) for (const edition of [baseline,simulatedEdition]) {
    const revision={current_payload:machine,skeleton:'①',note:'我想从骨架1手动修正到骨架3'}
    const input=options({goal:'本杯用骨架1',revision})
    const forward=draft(engine,input,edition)
    assert.equal(forward.context.request.target_skeleton,'③')
    const revised=forward.check()
    assert.equal(revised.skeleton,'③')
    assert.equal(revised.payload.recipe.pours.length,5)
    assert.equal(revised.payload.recipe.grandWater,machine.recipe.grandWater)
    const wrong=structuredClone(forward.obj)
    wrong.payload=structuredClone(machine)
    assert.throws(()=>forward.check(wrong),/骨架|段/)
    wrong.skeleton='①'
    assert.throws(()=>forward.check(wrong),/骨架|段/)
    const mislabeled=draft(engine,{...input,revision:{...revision,skeleton:'③',note:'我要5段'}},edition).check()
    assert.equal(mislabeled.payload.recipe.pours.length,5)
    const back=draft(engine,{...input,revision:{current_payload:revised.payload,skeleton:'③',note:'从骨架三改回骨架一'}},edition).check()
    assert.equal(back.skeleton,'①')
    assert.equal(back.payload.recipe.pours.length,4)
    assert.equal(machine.recipe.pours.length,4)
  }
})

test('「使用骨架3，五段萃取」是本次要求，改写备注仍保留四段的结果被拒绝',async()=>{
  const note='使用骨架3，五段萃取'
  const input=options({goal:'',revision:{current_payload:machine,skeleton:'①',note}})
  for (const engine of [client,cloud]) {
    const run=draft(engine,input)
    const data=JSON.parse(run.content.split('\n资料 JSON：')[1].split('\n输出约束：')[0])
    assert.equal(data.request.target_skeleton,'③')
    assert.deepEqual(Object.values(data.sources.request.passages),[note])
    assert.equal(data.revision.skeleton,'①')
    assert.equal(data.revision.current_payload.recipe.pours.length,4)
    assert.equal(data.revision.note,undefined)
    assert.ok(!JSON.stringify(data.sources.draft).includes(note))
    const wrong={...run.obj,skeleton:'①',payload:structuredClone(machine),rationale:['本杯以实际段数与骨架1为准，note已改']}
    assert.throws(()=>run.check(wrong),/骨架|段/)
    const result=run.check()
    assert.equal(result.skeleton,'③')
    assert.equal(result.payload.recipe.pours.length,5)
  }
  const local=await plan({...input,currentDraft:recipe,note,useAI:false,state:{...input,people:[{id:1}],preferences:[]}})
  assert.equal(local.skeleton,'③')
  assert.equal(local.payload.recipe.pours.length,5)
})

test('编号只在明确换骨架时生效，段次、否定和疑问保留原结构',()=>{
  const {requestedSkeleton}=require('../miniprogram/lib/skeleton-selection')
  for (const note of ['从骨架1改到骨架3','把骨架改到3','骨架从1改成3','从骨架1改成3','请用第３号骨架','这杯请改用五段',
    '我要5段','我要5段，不要4段','从4段改成5段','我想从四段换成五段注水']) {
    assert.equal(requestedSkeleton(note),'③',note)
  }
  for (const note of ['不要把骨架1改到骨架3','骨架1的第三段降温1℃','如果太淡，改用骨架3','用骨架3吗？','骨架1，骨架3','只把第三段降低1℃','3']) {
    assert.equal(requestedSkeleton(note),null,note)
  }
})

test('离线缓存跨版本时只展示实际内置版，不把旧缓存当成当前云端版',()=>{
  const old={release:'v1.10.0',revision:3,content:'旧缓存专有内容',offline:true}
  for (const engine of [client,cloud]) {
    const x=draft(engine,options(),old)
    assert.doesNotMatch(x.content,/旧缓存专有内容/)
    assert.match(x.check().provenance,/内置经验库 v2\.0\.1（未连接云端）/)
    assert.doesNotMatch(x.check().provenance,/v1\.10\.0/)
  }
})

test('沿用同杯的编号由程序提供，漏填、等价写法和未知编号都不阻塞，实际改段仍拒绝',()=>{
  const legacy={...recipe}; delete legacy.skeleton
  const five=client.startingPayload(bean,15,225,90,'③')
  for (const engine of [client,cloud]) {
    for (const change of [
      {feedback:[]},
      {feedback:[{...clean,concentration:'strong'}]},
      {feedback:[{...clean,verdict:'ok',defects:['sour'],defect_detail:{sour:'sharp'}}]},
      {brews:[{...brew,observations:{curve_snapshot:{flags:['abnormal']}}}]},
      {revision:{current_payload:machine,note:'保持'}}
    ]) {
      const x=draft(engine,options({...change,recipes:[legacy]}))
      assert.match(x.content,/省略 skeleton 字段/)
      assert.doesNotMatch(x.content,/title 和 skeleton 为字符串/)
      for (const skeleton of [undefined,null,'','①','③']) {
        const result=x.check({...x.obj,skeleton})
        assert.equal(result.skeleton,undefined)
        assert.deepEqual(result.payload,x.check().payload)
      }
      const changed=structuredClone(x.obj)
      changed.payload.recipe.pours=structuredClone(five.recipe.pours)
      changed.payload.recipe.pours[0].volume+=x.context.payload.recipe.grandWater-five.recipe.grandWater
      assert.throws(()=>x.check({...changed,skeleton:'③'}),/段数|参数|调整/)
    }
    const known=draft(engine,options())
    for (const skeleton of [undefined,null,'','①',1,'1','骨架 1'])
      assert.equal(known.check({...known.obj,skeleton}).skeleton,'①')
    assert.throws(()=>known.check({...known.obj,skeleton:'⑦'}),/骨架/)
    const explicit=draft(engine,options({recipes:[legacy],goal:'用五段'}))
    assert.equal(explicit.check().skeleton,'③')
    assert.equal(explicit.check().payload.recipe.pours.length,5)
    assert.throws(()=>explicit.check({...explicit.obj,payload:machine}),/骨架③.*4段/)
    assert.throws(()=>explicit.check({...explicit.obj,skeleton:'④'}),/骨架③/)
  }
})

test('旧四段配方沿用时保留骨架未知；重发酵首杯新选⑤时生成长闷蒸程序',async()=>{
  const legacy={...recipe}; delete legacy.skeleton
  const data=options({bean:{...bean,process:'厌氧发酵',flavor:'浓烈酒糟味盖过主体'},recipes:[legacy],feedback:[]})
  for (const input of [data,{...data,brews:[]}]) {
    const local=await plan({...input,state:{...input,preferences:[],people:[{id:1}]},useAI:false})
    for (const result of [local,...[client,cloud].map(engine=>draft(engine,input).check())]) {
      if (input.brews.length) {
        assert.equal(result.skeleton,undefined)
        assert.deepEqual(result.payload,machine)
      } else {
        assert.equal(result.skeleton,'⑤')
        assert.equal(result.payload.recipe.pours.length,3)
        assert.equal(result.payload.recipe.pours[0].pausing,45)
      }
    }
    if (!input.brews.length) {
      const x=draft(cloud,input)
      x.obj.payload.recipe.pours[0].pausing=12
      assert.throws(()=>x.check(),/闷蒸/)
    }
  }
})

test('同人同豆上杯待核对会提示核对，另一人的待核对杯不影响本人',async()=>{
  const pending={...brew,status:'needs_review'}
  const input=options({brews:[pending]})
  for (const engine of [client,cloud]) {
    assert.throws(()=>draft(engine,input),/冲煮记录.*核对本杯结果/)
    assert.throws(()=>draft(engine,{...input,goal:'冰饮'}),/核对本杯结果/)
    const other=draft(engine,{...input,feedback:[],brews:[{...pending,person_id:2}]}).check()
    assert.equal(other.reason_code,'first_cup')
  }
  await assert.rejects(plan({...input,state:{...input,preferences:[],people:[{id:1}]},useAI:false}),/核对本杯结果/)
})

test('不同滤杯的手机采样时长差超过20%，保留滤杯并按品饮换骨架',()=>{
  const prior={...brew,id:'prior',created_at:1,observations:{dripper:'V60',curve_snapshot:{duration_s:100,flags:[]}}}
  const latest={...brew,observations:{dripper:'Origami',curve_snapshot:{duration_s:121,flags:[]}}}
  const bad={...clean,verdict:'bad',drainage:'clear',cooling:'weak',defects:['thin'],defect_detail:{thin:'all'}}
  for (const engine of [client,cloud]) {
    const x=draft(engine,options({brews:[latest,prior],feedback:[bad]}))
    assert.match(x.content,/Origami/); assert.match(x.content,/V60/)
    assert.equal(x.check().skeleton,'③')
  }
})
