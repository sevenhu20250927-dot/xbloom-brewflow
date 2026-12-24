const {test} = require('node:test')
const assert = require('node:assert/strict')
const store = require('../miniprogram/lib/store')
const {feedbackVersionId} = require('../miniprogram/lib/archive-ledger')
const {startingPayload} = require('../miniprogram/lib/plan-contract')
const published = require('../miniprogram/lib/published-knowledge')

let studio
global.Page = page => {studio=page}
require('../miniprogram/pages/studio/index')
delete global.Page

// 本文件只用虚构订单、内存存档和模拟网络回包，既不连接模型也不操作机器。
function fixture(t) {
  const bean = {id:'b',name:'模拟水洗豆',process:'水洗',ag_color:90,ag_estimated:true,remaining_grams:60}
  const order = {id:'o',bean_id:bean.id,person_id:1,mode:'xbloom',status:'ordered',revision:2,note:''}
  const state = {viewer:{scope:'local',account:'offline-a',role:'operator'},orders:[order],beans:[bean],
    drippers:[{id:'flat',name:'平底',recipe_prompt:'留意尾段'}],people:[{id:1,name:'甲'}],
    preferences:[{person_id:1,target_ratio:16,recipe_prompt:'保留花香'}],recipes:[],brews:[],feedback:[]}
  const page = {...studio,data:structuredClone(studio.data),snapshot:state,setData(values){Object.assign(this.data,values)}}
  const versions = [], selections = []
  t.mock.method(store,'state',async()=>state)
  t.mock.method(store,'savePlanVersion',async (record,account)=>{
    assert.equal(account,'offline-a')
    versions.push(structuredClone(record))
  })
  t.mock.method(store,'savePlanSelection',async (record,account)=>{
    assert.equal(account,'offline-a')
    selections.push(structuredClone(record))
  })
  t.mock.method(page,'autoConnect',async()=>{})
  t.mock.method(published,'forPlanning',async()=>({release:'v1.9.9',revision:8,content:'离线模拟经验'}))
  global.wx = {
    getStorageInfoSync:()=>({keys:['brewflow-personal-deepseek-v1']}),
    getStorage:opts=>opts.success({data:'offline-key-placeholder'}),
  }
  t.after(()=>{delete global.wx})
  page.selectOrderId(order.id)
  return {page,state,bean,versions,selections}
}
const example = opts=>JSON.parse(require('./model-fixture.cjs')(opts.data.messages[0].content))
function reply(opts,content,finish_reason='stop') {
  opts.success({statusCode:200,header:{test:'response-header'},data:{model:'offline',choices:[
    {finish_reason,message:{content,reasoning_content:'private-reasoning'}}
  ]}})
}

test('首稿四段，要求五段后拒收四段，重拟五段，原文与审核参数可逐版核对',async t=>{
  const {page,versions} = fixture(t)
  page.setGoal({detail:{value:'  保持  '}})
  await page.generate()
  assert.equal(page.data.phase,'review',page.data.error)
  const first = versions.at(-1)
  assert.equal(first.origin,'rule')
  assert.equal(first.draft.payload.recipe.pours.length,4)
  assert.equal(first.input.goal,'  保持  ')
  assert.equal(first.input.bean.ag_estimated,true)
  assert.equal(first.input.dripper.recipe_prompt,'留意尾段')
  page.setNote({detail:{value:' 我要5段 '}})
  page.setData({useAI:true})
  wx.request = opts=>{
    const body=example(opts)
    body.payload=first.draft.payload
    reply(opts,JSON.stringify(body))
  }
  await page.generate()
  const rejected = versions.at(-1)
  assert.equal(rejected.status,'failed')
  assert.equal(rejected.failure_stage,'validation')
  assert.match(rejected.error,/4段/)
  assert.equal(JSON.parse(rejected.raw_reply).payload.recipe.pours.length,4)
  assert.equal(rejected.input.note,' 我要5段 ')
  assert.equal(rejected.draft,undefined)
  assert.deepEqual(page.data.draft,first.draft)
  wx.request = opts=>reply(opts,JSON.stringify(example(opts)))
  await Promise.all([page.generate(),page.generate()])
  assert.equal(page.data.error,'')
  assert.deepEqual(versions.map(r=>r.status),['pending','succeeded','pending','failed','pending','succeeded'])
  const last = versions.at(-1)
  assert.deepEqual([first,rejected,last].map(r=>r.parent_version_id),[null,first.id,first.id])
  assert.equal(new Set(versions.map(r=>r.id)).size,3)
  for (let i=0;i<versions.length;i+=2) assert.equal(versions[i].id,versions[i+1].id)
  assert.deepEqual(last.knowledge,{release:'v2.0.1',revision:0})
  assert.match(last.draft.provenance,/内置经验库 v2\.0\.1（云端为 v1\.9\.9 · 修订 8）/)
  assert.equal(last.input.preference.recipe_prompt,'保留花香')
  assert.equal(last.draft.payload.recipe.pours.length,5)
  assert.equal(JSON.parse(last.raw_reply).payload.recipe.grandWater,undefined)
  assert.equal(last.draft.payload.recipe.grandWater,240)
  assert.doesNotMatch(JSON.stringify(versions),/offline-key-placeholder|response-header|private-reasoning|Authorization/)
})

test('模拟花魁 11 旧四段，三次回复都猜了编号，审核中不补号且原始回复可追溯',async t=>{
  const {page,state,bean,versions}=fixture(t)
  Object.assign(bean,{name:'模拟花魁 11',process:'日晒'})
  const payload=startingPayload(bean,15,225,90)
  state.recipes.push({id:'legacy',bean_id:bean.id,mode:'xbloom',title:'日晒四段',payload})
  state.brews.push({id:'previous',bean_id:bean.id,recipe_id:'legacy',person_id:1,mode:'xbloom',status:'completed'})
  published.forPlanning.mock.mockImplementation(async()=>({release:'v1.10.0',revision:3,content:'模拟旧经验'}))
  page.setData({useAI:true})
  wx.request=opts=>{
    const body=example(opts)
    reply(opts,JSON.stringify({...body,skeleton:'①',title:'猜测骨架①'}))
  }
  for (let i=0;i<3;i++) {
    if (i) page.backToPick()
    await page.generate()
    assert.equal(page.data.phase,'review',page.data.error)
    const saved=versions.at(-1)
    assert.equal(saved.status,'succeeded',saved.error)
    assert.equal(JSON.parse(saved.raw_reply).skeleton,'①')
    assert.equal(saved.draft.skeleton,undefined)
    assert.doesNotMatch(saved.draft.title,/①/)
    assert.deepEqual(saved.draft.payload,payload)
    assert.match(saved.draft.provenance,/内置经验库 v2\.0\.1（云端为 v1\.10\.0 · 修订 3）/)
    assert.deepEqual(saved.knowledge,{release:'v2.0.1',revision:0})
  }
  assert.equal(state.recipes[0].skeleton,undefined)
  assert.equal(bean.remaining_grams,60)
})

test('同版云端修订的拟方依据与档案版本一致',async t=>{
  const {page,versions} = fixture(t)
  published.forPlanning.mock.mockImplementation(async()=>({release:'v2.0.1',revision:9,content:'离线模拟经验'}))
  page.setData({useAI:true})
  wx.request = opts=>reply(opts,JSON.stringify(example(opts)))
  await page.generate()
  const saved=versions.at(-1)
  assert.equal(saved.status,'succeeded',saved.error)
  assert.deepEqual(saved.knowledge,{release:'v2.0.1',revision:9})
  assert.match(saved.draft.provenance,/v2\.0\.1 · 修订 9/)
})

test('截断和错误 JSON 留下实际正文，网络超时不补写回复，均不能进入审核',async t=>{
  const {page,versions} = fixture(t)
  page.setData({useAI:true})
  wx.request = opts=>reply(opts,'{"payload":','length')
  await page.generate()
  assert.equal(versions.at(-1).raw_reply,'{"payload":')
  assert.equal(versions.at(-1).finish_reason,'length')
  assert.equal(versions.at(-1).failure_stage,'response')
  wx.request = opts=>reply(opts,'{')
  await page.generate()
  assert.equal(versions.at(-1).raw_reply,'{')
  assert.match(versions.at(-1).error,/JSON/)
  wx.request = opts=>opts.fail({errMsg:'timeout'})
  await page.generate()
  assert.equal(versions.at(-1).failure_stage,'request')
  assert.equal(versions.at(-1).raw_reply,undefined)
  assert.equal(versions.filter(v=>v.status==='failed' && !v.draft).length,3)
  assert.equal(page.data.phase,'pick')
})

test('本地规则拒绝与存档写入失败分开处理，落盘失败不发布新草稿',async t=>{
  const {page,versions} = fixture(t)
  page.setGoal({detail:{value:'自由描述'}})
  await page.generate()
  assert.equal(versions.at(-1).failure_stage,'rules')
  assert.equal(versions.at(-1).status,'failed')
  assert.equal(versions.at(-1).raw_reply,undefined)
  page.setGoal({detail:{value:''}})
  store.savePlanVersion.mock.mockImplementation(async record=>{
    if (record.status!=='pending') throw Error('模拟磁盘不可写')
    versions.push(record)
  })
  await page.generate()
  assert.match(page.data.error,/磁盘不可写/)
  assert.equal(versions.at(-1).status,'pending')
  assert.equal(page.data.draft,null)
})

test('拟方前已落待处理版，离页后仍按原账号保存结果，品评修订按品饮人隔离',async t=>{
  const {page,state,versions,bean} = fixture(t)
  state.recipes.push({id:'r',bean_id:'b',mode:'xbloom',payload:startingPayload(bean,15,240),skeleton:'①'})
  state.brews.push({id:'cup',person_id:1,recipe_id:'r',bean_id:'b',mode:'xbloom',status:'completed'})
  state.feedback.push({id:'cup-p1',person_id:1,brew_id:'cup',note:'模拟反馈',revision:2},
    {id:'cup-p2',person_id:2,brew_id:'cup',note:'另一人',revision:4})
  page.setData({useAI:true})
  wx.request = opts=>{
    assert.equal(versions[0].status,'pending')
    page.onUnload()
    state.viewer.account = 'offline-b'
    reply(opts,JSON.stringify(example(opts)))
  }
  await page.generate()
  assert.equal(versions.at(-1).status,'succeeded',versions.at(-1).error)
  const version_id = feedbackVersionId(state.feedback[0])
  assert.notEqual(version_id,feedbackVersionId({...state.feedback[0],note:'另一台设备改出的第二版'}))
  assert.deepEqual(versions.at(-1).input.feedback_refs,[{id:'cup-p1',brew_id:'cup',revision:2,version_id}])
  assert.equal(versions.at(-1).source_brew_id,'cup')
  assert.equal(page.data.draft,null)
})

test('复用后手调并改回原值都留版，选版重试沿用相同编号，不重存母方',async t=>{
  const {page,state,versions,selections,bean} = fixture(t)
  const saved = {id:'old',mode:'xbloom',title:'既有配方',bean_id:bean.id,payload:startingPayload(bean,15,240)}
  state.recipes.push(saved)
  page.listRecipes()
  await page.showSaved({currentTarget:{dataset:{id:saved.id}}})
  assert.equal(versions[0].recipe_id,saved.id)
  assert.equal(versions[0].draft,undefined)
  const tune = value=>page.tuneRecipe({currentTarget:{dataset:{field:'temperature',stage:0}},
    detail:{value:page.data.temperatures.indexOf(value)}})
  await tune(92)
  await tune(93)
  assert.deepEqual(versions.map(v=>v.origin),['reuse','manual','manual'])
  assert.equal(versions[1].parent_version_id,versions[0].id)
  assert.equal(versions[2].parent_version_id,versions[1].id)
  assert.equal(versions[1].draft.id,undefined)
  assert.deepEqual(versions.slice(1).map(v=>v.draft.payload.recipe.pours[0].temperature),[92,93])
  assert.equal(versions[1].change.stage,1)
  const save = t.mock.method(store,'saveRecipe',async()=>{throw Error('不应另存配方')})
  store.savePlanSelection.mock.mockImplementationOnce(async record=>{
    selections.push(structuredClone(record))
    throw Error('模拟保存失败')
  })
  await page.accept()
  assert.equal(page.data.phase,'review')
  await page.accept()
  assert.equal(page.data.phase,'prepare',page.data.error)
  assert.equal(save.mock.callCount(),0)
  assert.equal(selections.length,2)
  assert.deepEqual(selections[0],selections[1])
  assert.equal(selections[1].version_id,versions[2].id)
  assert.equal(selections[1].recipe_id,saved.id)
})

test('共享工作室继续沿用原流程，无私人版本或选版写入',async t=>{
  const {page,state,versions,selections} = fixture(t)
  state.viewer = {scope:'cloud',role:'operator'}
  t.mock.method(store,'saveRecipe',async draft=>({...draft,id:'shared'}))
  await page.generate()
  await page.accept()
  assert.equal(page.data.phase,'prepare',page.data.error)
  assert.deepEqual(versions,[])
  assert.deepEqual(selections,[])
})
