const {test} = require('node:test')
const assert = require('node:assert/strict')
const {tables,apply,state} = require('../miniprogram/lib/local-store')

const operator = {scope:'cloud',role:'operator',person_id:1}
const guest = {scope:'cloud',role:'guest',person_id:2}
function fixture() {
  const data = Object.fromEntries(tables.map(key=>[key,new Map()]))
  const db = {get:(key,id)=>data[key].get(id),put:(key,row)=>{data[key].set(row.id,row);return row},
    all:key=>Array.from(data[key].values())}
  for (const owner of [1,2]) {
    db.put('orders',{id:'o'+owner,person_id:owner})
    db.put('brews',{id:'b'+owner,bean_id:'bean',order_id:'o'+owner,person_id:owner,status:'completed'})
  }
  return db
}
const first = {brew_id:'b2',person_id:2,expected_revision:0,concentration:'just',verdict:'ok',defects:['bitter','sour'],
  defect_detail:{bitter:'late',sour:'sharp'},direction:'less',note:'后段苦'}
test('一杯一人一条，可重试；并发修改拒绝，品饮人看不到别人的记录',async()=>{
  const db = fixture()
  const save = p=>apply(db,'saveFeedback',p,guest)
  const row = await save(first)
  assert.deepEqual(row.defects,['sour','bitter'])
  assert.equal(row.bean_id,'bean')
  assert.equal(row.revision,1)
  assert.deepEqual(await save(first),row)
  await assert.rejects(save({...first,note:'过时的修改'}),/已变更/)
  const updated=await save({...first,expected_revision:1,verdict:'good',defects:[],defect_detail:{},direction:'',positive:'clean'})
  assert.equal(updated.positive,'clean')
  assert.equal(updated.revision,2)
  assert.equal(updated.direction,undefined)
  assert.equal(updated.score,undefined)
  await assert.rejects(save({...first,brew_id:'b1'}),/自己/)
  await assert.rejects(save({...first,person_id:1}),/本人/)
  await apply(db,'saveFeedback',{...first,person_id:1,note:'制作人的独立记录'},operator)
  assert.deepEqual((await state(db,guest)).feedback.map(f=>f.id),['b2-p2'])
})
test('浓度、总评、毛病及场景校验在数据层执行',async()=>{
  for(const changes of [{concentration:''},{verdict:'meh'},{defects:[]},{verdict:'good'},
    {defect_detail:{sour:'woody',bitter:'late'}},{defect_detail:{sour:'sharp'}},{defect_detail:{...first.defect_detail,thin:'all'}},
    {defects:['sour','sour']},{note:'a'.repeat(2001)},{verdict:'bad',positive:'sweet'}]) {
    await assert.rejects(apply(fixture(),'saveFeedback',{...first,...changes},guest))
  }
  await assert.rejects(apply(fixture(),'saveFeedback',{...first,defects:['thin'],defect_detail:{thin:'other'},note:''},guest),/备注/)
})
test('旧评分和原话原样保留，旧客户端不能覆盖新版品饮',async()=>{
  const db=fixture()
  const legacy={id:'b2-p2',brew_id:'b2',person_id:2,bean_id:'bean',score:0,text:'保留原话',next_idea:'下一杯',created_at:'2026-01-01'}
  db.put('feedback',legacy)
  assert.deepEqual((await state(db,guest)).feedback,[legacy])
  const updated=await apply(db,'saveFeedback',first,guest)
  for(const key of ['score','text','next_idea','created_at']) assert.equal(updated[key],legacy[key])
  await assert.rejects(apply(db,'saveFeedback',{brew_id:'b2',person_id:2,text:'旧客户端写入'},guest),/更新小程序/)
})
test('个人过粉比需显式确认，单杯反馈不改偏好；历史文字保留',async()=>{
  const db=fixture()
  db.put('preferences',{id:'2',person_id:2,name:'甲',preference_text:'一段旧口味'})
  const save = p=>apply(db,'savePreference',{person_id:2,...p},guest)
  await assert.rejects(save({target_ratio:18}),/14/)
  for (const target_ratio of [14,15,16,17]) {
    const row = await save({target_ratio})
    assert.equal(row.target_ratio,target_ratio)
    assert.equal(row.preference_text,'一段旧口味')
  }
  await apply(db,'saveFeedback',first,guest)
  assert.equal(db.get('preferences','2').target_ratio,17)
})
test('记录页按人切换草稿，追问跟随总评，已填反馈可以正常回读',async()=>{
  const db = fixture()
  db.put('brews',{...db.get('brews','b2'),mode:'xbloom',finished_at:'2026-12-09T01:00:00Z'})
  db.put('brews',{...db.get('brews','b2'),id:'before',finished_at:'2026-12-08T01:00:00Z'})
  await apply(db,'saveFeedback',{...first,brew_id:'before'},operator)
  const store = require('../miniprogram/lib/store')
  const original = store.saveFeedback
  const savedPage = global.Page
  let page
  try {
    global.Page = p=>{page={...p,data:{...p.data},setData(update){Object.assign(this.data,update)}}}
    store.saveFeedback = p=>apply(db,'saveFeedback',p,operator)
    delete require.cache[require.resolve('../miniprogram/pages/records/index')]
    require('../miniprogram/pages/records/index')
    page.snapshot=await state(db,operator)
    Object.assign(page.data,{people:page.snapshot.people,detail:{id:'b2'},canTaste:true})
    const personIndex=page.data.people.findIndex(p=>p.id===2)
    page.loadFeedback(personIndex)
    const pick=(field,value,defect)=>page.chooseTaste({currentTarget:{dataset:{field,value,defect}}})
    page.openTaste()
    pick('concentration','just')
    pick('verdict','ok')
    pick('defects','sour')
    assert.equal(page.data.comparable,true)
    pick('detail','sharp','sour')
    pick('improvement','same')
    pick('detail','warm_sweet','sour')
    await page.saveFeedback()
    assert.equal(page.data.error,'')
    assert.equal(page.data.revision,1)
    assert.equal(page.data.tasteOpen,false)
    assert.ok(page.data.tasteWords.includes('差不多'))
    assert.equal(db.get('feedback','b2-p2').direction,undefined)
    assert.equal(db.get('feedback','b2-p2').defect_detail.sour,'warm_sweet')
    assert.equal(db.get('feedback','b2-p2').cooling,undefined)
    page.openTaste()
    pick('verdict','good')
    assert.deepEqual(page.data.tasteForm.defect_detail,{})
    assert.equal(page.data.tasteForm.improvement,'')
    assert.equal(page.data.comparable,false)
    pick('positive','sweet')
    page.editNote({detail:{value:'干净的甜'}})
    await page.saveFeedback()
    assert.equal(page.data.revision,2)
    assert.equal(page.data.tasteForm.note,'干净的甜')
    page.loadFeedback(page.data.people.findIndex(p=>p.id===1))
    assert.equal(page.data.tasteForm.note,'')
    assert.deepEqual(page.data.tasteWords,[])
  } finally {
    store.saveFeedback=original
    global.Page=savedPage
  }
})
test('AG 无来源及实测/估值变更可跨旧客户端保存，未确认旁通不取自旧文本',async()=>{
  const db=fixture()
  db.newId=()=> 'bean'
  const bean=await apply(db,'saveBean',{name:'豆',remaining_grams:30,total_grams:30},operator)
  assert.equal(bean.ag_color,90)
  assert.equal(bean.ag_source,'missing')
  const save = p=>apply(db,'saveBean',{id:'bean',...p},operator)
  assert.equal((await save({ag_color:90,ag_estimated:true})).ag_source,'missing')
  assert.equal((await save({ag_color:93,ag_estimated:true})).ag_source,'estimated')
  assert.equal((await save({ag_estimated:false})).ag_source,'measured')
  assert.equal((await save({ag_source:'missing'})).ag_estimated,true)
  const pref=p=>apply(db,'savePreference',{person_id:2,...p},guest)
  db.put('preferences',{id:'2',person_id:2,preference_text:'旁通10',name:'乙'})
  assert.equal((await pref({target_ratio:15})).bypass_ml,undefined)
  assert.equal((await pref({target_ratio:15,bypass_ml:10})).bypass_ml,10)
  await assert.rejects(pref({bypass_ml:1000}),/0 ml/)
})
test('品饮人的比例、固定量和提示词可分别更新，其他品饮人不能读写',async()=>{
  const db=fixture()
  const pref=p=>apply(db,'savePreference',{person_id:1,...p},operator)
  await pref({bypass_ml:10,recipe_prompt:'  偏好白茶感  '})
  const pct=await pref({bypass_percent:7.5})
  assert.equal(pct.bypass_ml,undefined)
  assert.equal(pct.recipe_prompt,'偏好白茶感')
  assert.equal((await pref({name:'甲'})).bypass_percent,7.5)
  await assert.rejects(pref({bypass_percent:100}),/比例/)
  await assert.rejects(pref({bypass_percent:10,bypass_ml:20}),/选择/)
  await assert.rejects(pref({recipe_prompt:'长'.repeat(501)}),/太长/)
  await assert.rejects(apply(db,'savePreference',{person_id:1,recipe_prompt:'替换'},guest),/本人/)
  assert.ok(!(await state(db,guest)).preferences.some(p=>p.person_id===1))
  const fixed=await pref({bypass_ml:24})
  assert.equal(fixed.bypass_percent,undefined)
  assert.equal((await pref({recipe_prompt:''})).bypass_ml,24)
  assert.equal((await pref({bypass_ml:0})).recipe_prompt,'')
})
test('新配方保存真实骨架与理由码，同编号的其他骨架不能覆盖，旧配方仍可无骨架',async()=>{
  const db=fixture()
  db.put('beans',{id:'bean',name:'测试豆'})
  const base={bean_id:'bean',mode:'xbloom',request_id:'v2',title:'测试配方',payload:{doseGrams:15}}
  const create=p=>apply(db,'saveRecipe',p,operator)
  const recipe={...base,skeleton:'③',reason_code:'SWITCH_SOUR_THIN'}
  const result=await create(recipe)
  assert.equal(result.skeleton,'③')
  assert.equal(result.reason_code,'SWITCH_SOUR_THIN')
  assert.deepEqual(await create(recipe),result)
  await assert.rejects(create({...recipe,skeleton:'②'}),/请求编号/)
  assert.equal((await create({...base,request_id:'legacy'})).skeleton,undefined)
})
