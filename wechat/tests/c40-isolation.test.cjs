const {test} = require('node:test')
const assert = require('node:assert/strict')
const store = require('../miniprogram/lib/store')
const ble = require('../miniprogram/lib/ble')
const protocol = require('../miniprogram/lib/protocol')
const {tables} = require('../miniprogram/lib/local-store')

let studio
global.Page = definition => {studio = definition}
require('../miniprogram/pages/studio/index')
delete global.Page

const beanId = 'fictional-bean'
const orderId = 'pending-xbloom'
const gear = {grinder_id:'mill-a',name:'模拟红轴磨',axle:'red_clix',clicks:42}
const payload = {cupType:'xdripper',doseGrams:15,recipe:{grinderSize:50,rpm:90,grandWater:240,
  pours:[{volume:240,temperature:92,flowRate:3,pattern:1,pausing:0,vibBefore:false,vibAfter:false}]}}
const save = {request_id:'reviewed',mode:'c40',c40:gear,bean_id:beanId,title:'模拟配方',payload,
  order_id:orderId,expected_order_revision:3}
const start = {request_id:'cup-1',order_id:orderId,expected_revision:3,bean_id:beanId,recipe_id:'reviewed',
  mode:'c40',actual_clicks:43,brewer_id:'mock-device'}

// Use the real local store, including its serialized writes and bank switch.
// Only the WeChat filesystem, identity, storage and device APIs are simulated.
async function localLedger(t) {
  const account = 'c'.repeat(64)
  const prefix = 'coffee-private-v3-'+account
  const records = Object.fromEntries(tables.map(name=>[name,[]]))
  records.inventorySync = {account,versions:{},conflicts:[]}
  records.beans.push({id:beanId,name:'虚构水洗豆',process:'水洗',total_grams:120,remaining_grams:90},
    {id:'untouched-bean',name:'另一袋虚构豆',remaining_grams:27})
  records.preferences.push({id:'1',person_id:1,name:'模拟品饮人',target_ratio:15,bypass_ml:10,recipe_prompt:'保留花香'})
  for (const mode of ['xbloom','grind_own','manual']) {
    records.orders.push({id:'o-'+mode,mode,bean_id:beanId,person_id:1,status:'completed'})
    records.recipes.push({id:'r-'+mode,mode,bean_id:beanId,title:mode+' 历史配方',payload})
    records.brews.push({id:'b-'+mode,mode,bean_id:beanId,person_id:1,order_id:'o-'+mode,recipe_id:'r-'+mode,
      status:'completed',consumption_g:10,observations:{note:mode+' 历史观察'}})
    records.feedback.push({id:'b-'+mode+'-p1',brew_id:'b-'+mode,bean_id:beanId,person_id:1,score:5,text:mode+' 旧品饮'})
    records.experiences.push({id:'e-'+mode,brew_id:'b-'+mode,bean_id:beanId,text:mode+' 旧经验'})
  }
  records.orders.push({id:orderId,bean_id:beanId,mode:'xbloom',person_id:1,status:'ordered',revision:3,note:''})
  const disk = new Map([['/mock/'+prefix+'-a.json',JSON.stringify(records)]])
  const storage = new Map([[prefix+'-bank','a']])
  global.getApp = ()=>({globalData:{}})
  global.wx = {
    env:{USER_DATA_PATH:'/mock'},
    getFileSystemManager:()=>({readFileSync:path=>disk.get(path),writeFileSync:(path,bytes)=>disk.set(path,bytes)}),
    getStorageInfoSync:()=>({keys:[...storage.keys()]}),
    getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),
    cloud:{callFunction:async()=>({result:{privateVersion:2,account,legacyApproved:false}})}
  }
  t.after(()=>{delete global.wx;delete global.getApp})
  // Subsequent actions are offline and cannot schedule a live stock sync.
  await store.state()
  delete wx.cloud
  return ()=>JSON.parse(disk.get('/mock/'+prefix+'-'+storage.get(prefix+'-bank')+'.json'))
}

function assertOriginalRows(before,after,changed={}) {
  for (const table of tables) {
    for (const row of before[table]) {
      const expected = {...row,...changed[table]?.[row.id]}
      assert.deepEqual(after[table].find(r=>r.id===row.id),expected,table+'/'+row.id)
    }
  }
}

function ledgerTables({plan_versions,plan_selections,archiveSync,bean_versions,feedback_versions,...tables}) {
  return tables
}

for (const [label,action,status,grams,source] of [
  ['完成沿用审核粉量','completed','completed',12,'reviewed_recipe_dose'],
  ['失败未用豆','制作失败 · 未耗豆（0 g）','failed',0,'operator_report'],
  ['失败用掉整杯','制作失败 · 已用 12 g','failed',12,'operator_report'],
  ['失败用掉部分','制作失败 · 填实际用量','failed',4.5,'operator_report'],
  ['失败未知用量','制作失败 · 用量未知','failed',null,'unknown'],
  ['完成但更正用量','确认完成 · 填实际用量','completed',11.5,'operator_report'],
]) {
  test('重新打开待核对杯次：'+label,async t=>{
    const read=await localLedger(t)
    const reviewed=require('../miniprogram/lib/plan-contract').startingPayload({name:'虚构豆'},12,192)
    await store.saveRecipe({...save,payload:reviewed})
    await store.beginBrew(start)
    await store.finishBrew({id:start.request_id,status:'needs_review',observations:{machine_completion:'unconfirmed'}})
    const pg={...studio,data:structuredClone(studio.data),setData(p){Object.assign(this.data,p)}}
    pg.snapshot=await store.state()
    await pg.recoverBrew(start.request_id)
    assert.equal(pg.data.reviewedDose,12)
    const before=read()
    const event={currentTarget:{dataset:{status:action==='completed' ? 'completed' : 'other'}}}
    if (action!=='completed') {
      wx.showActionSheet=async()=>{throw {errMsg:'showActionSheet:fail cancel'}}
      await pg.reconcile(event)
      assert.equal(pg.data.error,'')
      assert.deepEqual(read(),before)
      wx.showActionSheet=async({itemList})=>{
        const tapIndex=itemList.indexOf(action)
        assert.notEqual(tapIndex,-1)
        return {tapIndex}
      }
    }
    if (action.includes('填实际用量')) wx.showModal=async()=>({confirm:true,content:String(grams)})
    await pg.reconcile(event)
    assert.equal(pg.data.result,status,pg.data.error)
    const row=await store.brewDetail({id:start.request_id})
    assert.equal(row.consumption_g,grams)
    assert.equal(row.observations.consumption_source,source)
    assert.equal(row.observations.machine_completion,'unconfirmed')
    await pg.reconcile(event)
    assert.equal(read().beans.find(b=>b.id===beanId).remaining_grams,90-(grams ?? 0))
  })
}

test('恢复时缺少旧配方，取消或填错用量都保留待核对杯次',async t=>{
  const read=await localLedger(t)
  await store.saveRecipe(save)
  await store.beginBrew(start)
  await store.finishBrew({id:start.request_id,status:'needs_review',consumption_g:null})
  const pg={...studio,data:structuredClone(studio.data),setData(p){Object.assign(this.data,p)}}
  pg.snapshot={...await store.state(),recipes:[]}
  await pg.recoverBrew(start.request_id)
  assert.equal(pg.data.reviewedDose,null)
  const before=read()
  const complete={currentTarget:{dataset:{status:'completed'}}}
  for (const answer of [{confirm:false},{confirm:true,content:''},{confirm:true,content:'-2'}]) {
    wx.showModal=async()=>answer
    await pg.reconcile(complete)
    assert.equal(pg.data.result,'needs_review')
    assert.deepEqual(read(),before)
  }
  wx.showModal=async()=>({confirm:true,content:'10.5'})
  await pg.reconcile(complete)
  assert.equal(pg.data.result,'completed',pg.data.error)
  assert.equal(read().beans.find(b=>b.id===beanId).remaining_grams,79.5)
})

test('混合旧账本从 C40 制作台预览、审核、取消确认、开始到结算，逐条核对原记录',async t=>{
  const read = await localLedger(t)
  const before = read()
  const studioPage = {...studio,data:structuredClone(studio.data),setData(patch){Object.assign(this.data,patch)}}
  // onLoad starts reload asynchronously; await that exact refresh.
  let loaded
  studioPage.reload = function(){return loaded=studio.reload.call(this)}
  const begin = t.mock.method(store,'beginBrew',store.beginBrew)
  const load = t.mock.method(ble,'load',async()=>{})
  const machineStart = t.mock.method(ble,'start',async()=>{})
  studioPage.onLoad({entry:'c40',order_id:orderId,revision:'3',gear:encodeURIComponent(JSON.stringify(gear))})
  await loaded
  assert.equal(studioPage.data.orderId,orderId)
  assert.deepEqual(studioPage.data.gear,gear)
  assert.deepEqual(studioPage.data.savedRecipes,[])
  await studioPage.generate()
  assert.equal(studioPage.data.phase,'review',studioPage.data.error)
  const preview = read()
  assert.deepEqual(ledgerTables(preview),ledgerTables(before))
  assert.equal(preview.plan_versions.length,1)
  const [version] = preview.plan_versions
  assert.equal(version.status,'succeeded')
  assert.deepEqual(version.input.grinder,gear)
  assert.deepEqual(version.input.feedback_refs,[])
  assert.deepEqual(version.draft.payload,studioPage.data.draft.payload)
  await studioPage.accept()
  assert.equal(studioPage.data.phase,'prepare',studioPage.data.error)
  const reviewed = studioPage.recipe
  assert.equal(reviewed.mode,'c40')
  assert.deepEqual(reviewed.c40,gear)
  const afterReview = read()
  const {c40Records,...oldTables} = ledgerTables(afterReview)
  assert.deepEqual(oldTables,ledgerTables(before))
  assert.deepEqual(c40Records,{recipes:[reviewed]})
  assert.equal(afterReview.plan_selections.length,1)
  const [selection] = afterReview.plan_selections
  assert.equal(selection.version_id,version.id)
  assert.equal(selection.recipe_id,reviewed.id)

  let confirmed = false
  wx.showModal = opts=>{
    assert.match(opts.content,/研磨度 42 格/)
    opts.success({confirm:confirmed})
  }
  studioPage.setData({connected:true})
  studioPage.attachedDeviceId = 'mock-device'
  await studioPage.startCup()
  assert.equal(begin.mock.callCount(),0)
  assert.equal(load.mock.callCount(),0)
  assert.equal(machineStart.mock.callCount(),0)
  assert.deepEqual(read(),afterReview)
  confirmed = true
  await studioPage.startCup()
  assert.equal(studioPage.data.phase,'running',studioPage.data.error)
  const brew = studioPage.active
  assert.equal(brew.selection_id,selection.id)
  assert.deepEqual([brew.mode,brew.order_id,brew.recipe_id,brew.actual_clicks,brew.brewer_id],['c40',orderId,reviewed.id,gear.clicks,'mock-device'])
  assert.equal(begin.mock.callCount(),1)
  assert.equal(load.mock.callCount(),1)
  assert.deepEqual(load.mock.calls[0].arguments,[reviewed.payload,'grind_own'])
  assert.equal(machineStart.mock.callCount(),1)
  assert.equal(new DataView(protocol.frames(...load.mock.calls[0].arguments)[2]).getUint16(3,true),8004)
  assertOriginalRows(before,read(),{orders:{[orderId]:{status:'brewing',brew_id:brew.id}}})

  const settle = {id:brew.id,status:'completed',consumption_g:15,observations:{note:'模拟人工核对'}}
  await store.finishBrew(settle)
  const finished = read()
  assertOriginalRows(before,finished,{orders:{[orderId]:{status:'completed',brew_id:brew.id}},
    beans:{[beanId]:{remaining_grams:75,updated_at:finished.beans.find(b=>b.id===beanId).updated_at}}})
  await store.finishBrew(settle)
  await assert.rejects(store.finishBrew({...settle,consumption_g:16}),/已结算/)
  assert.deepEqual(read(),finished)
  await store.saveFeedback({brew_id:brew.id,person_id:1,expected_revision:0,concentration:'just',verdict:'good',
    defects:[],defect_detail:{},note:'C40 模拟品饮'})
  await store.saveExperience({brew_id:brew.id,text:'C40 模拟经验'})
  const raw = read()
  const view = await store.state()
  assert.equal(view.c40_supported,true)
  for (const kind of ['recipes','brews','feedback','experiences']) {
    assert.deepEqual(raw[kind],before[kind],kind+' 旧版可见数组')
    assert.equal(raw.c40Records[kind].length,1)
    assert.ok(view[kind].some(row=>row.id===raw.c40Records[kind][0].id))
  }
})

test('同一订单并发接单只能建立一杯，重试须匹配原配方、实际格数及设备',async t=>{
  const read = await localLedger(t)
  const recipe = await store.saveRecipe(save)
  assert.deepEqual(await store.saveRecipe({...save,c40:{...gear}}),recipe)
  for (const change of [{grinder_id:'mill-b'},{name:'另一把磨'},{axle:'standard'},{clicks:41}]) {
    await assert.rejects(store.saveRecipe({...save,c40:{...gear,...change}}),/请求编号/)
  }
  const afterSave = read()
  await assert.rejects(store.beginBrew({...start,expected_revision:2}),/订单已修改/)
  await assert.rejects(store.beginBrew({...start,order_id:null}),/关联当杯订单/)
  await assert.rejects(store.beginBrew({...start,recipe_id:'r-grind_own'}),/配方/)
  assert.deepEqual(read(),afterSave)
  const attempts = [start,{...start,request_id:'cup-2'}]
  const results = await Promise.allSettled(attempts.map(params=>store.beginBrew(params)))
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected'])
  const winner = results.find(r=>r.status==='fulfilled').value
  assert.match(results.find(r=>r.status==='rejected').reason.message,/已开始制作/)
  const afterStart = read()
  assert.equal(afterStart.c40Records.brews.filter(b=>b.order_id===orderId).length,1)
  await assert.rejects(store.beginBrew({request_id:'from-old-entry',order_id:orderId,expected_revision:3,
    bean_id:beanId,recipe_id:'r-xbloom',mode:'xbloom'}),/已开始制作/)
  const retry = attempts.find(p=>p.request_id===winner.id)
  assert.deepEqual(await store.beginBrew(retry),winner)
  for (const change of [{actual_clicks:44},{brewer_id:'different-device'}]) {
    await assert.rejects(store.beginBrew({...retry,...change}),/请求编号/)
  }
  assert.deepEqual(read(),afterStart)
})

test('审核中的 C40 订单被编辑或取消，旧草稿均不能保存磨具或配方',async t=>{
  const read = await localLedger(t)
  await store.updateOrder({id:orderId,expected_revision:3,bean_id:beanId,mode:'manual',person_id:1,note:'改为手冲'})
  const edited = read()
  await assert.rejects(store.saveRecipe(save),/订单已变化/)
  assert.deepEqual(read(),edited)
  await store.cancelOrder({id:orderId,expected_revision:4})
  const cancelled = read()
  await assert.rejects(store.saveRecipe({...save,expected_order_revision:4}),/订单已变化/)
  assert.deepEqual(read(),cancelled)
})

test('C40 输入缺失或刻度无效、旧入口混入新字段时，原账本保持一致',async t=>{
  const read = await localLedger(t)
  const before = read()
  for (const invalid of [null,{...gear,grinder_id:' '},{...gear,name:''},{...gear,name:'甲'.repeat(41)},
    {...gear,axle:'guess'},{...gear,clicks:1.5},{...gear,clicks:0},{...gear,clicks:Number.MAX_SAFE_INTEGER+1}]) {
    await assert.rejects(store.saveRecipe({...save,c40:invalid}))
  }
  for (const mode of ['xbloom','grind_own','manual']) {
    await assert.rejects(store.saveRecipe({...save,mode}),/C40/)
    await assert.rejects(store.beginBrew({...start,mode,recipe_id:'r-'+mode}),/C40/)
  }
  await assert.rejects(store.createOrder({person_id:1,bean_id:beanId,mode:'c40',request_id:'invalid'}),/制作方式/)
  await assert.rejects(store.updateOrder({id:orderId,expected_revision:3,bean_id:beanId,person_id:1,mode:'c40'}),/制作方式/)
  for (const patch of [{brewer_id:''},{actual_clicks:null},{actual_clicks:'43'},{actual_clicks:0},{actual_clicks:42.5}]) {
    await assert.rejects(store.beginBrew({...start,...patch}),/格数|连接/)
  }
  assert.deepEqual(read(),before)
})

test('旧共享云拒绝 C40 审核和开始后，客户端报告升级且不重发旧操作',async t=>{
  const actions = []
  global.getApp = ()=>({globalData:{cloudEnv:'offline-fixture'}})
  global.wx = {cloud:{callFunction:async req=>{
    actions.push(req.data.action)
    return {result:{ok:false,message:'未知操作'}}
  }}}
  t.after(()=>{delete global.getApp;delete global.wx})
  await assert.rejects(store.saveRecipe(save),/更新 coffee 云函数/)
  await assert.rejects(store.beginBrew(start),/更新 coffee 云函数/)
  assert.deepEqual(actions,['v2-c40/saveRecipe','v2-c40/beginBrew'])
})

test('实际共享 coffee 云函数按客户端能力读取记录，旧来客和旧制作人都看不到 C40 杯',async t=>{
  const read = await localLedger(t)
  const documents = new Map()
  for (const [kind,rows] of Object.entries(read())) {
    if (!Array.isArray(rows)) continue
    for (const row of rows) documents.set(kind+'-'+row.id,{kind,...row})
  }
  const collection = {
    doc:id=>({get:async()=>({data:documents.get(id)}),set:async({data})=>documents.set(id,data)}),
    where:({kind})=>({orderBy:()=>({limit:()=>({get:async()=>({
      data:[...documents.values()].filter(row=>row.kind===kind)
    })})})})
  }
  const database = {collection:()=>collection,runTransaction:fn=>fn(database)}
  let owner = 'operator'
  const sdk = {init(){},database:()=>database,getWXContext:()=>({OPENID:owner})}
  const api = {}
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require.resolve('../cloudfunctions/coffee'),'utf8'),{
    exports:api,Buffer,process:{env:{COFFEE_OPERATOR_OPENID:'operator',COFFEE_GUEST_OPENID:'guest'}},
    require:name=>name==='wx-server-sdk'?sdk:name==='crypto'?require('node:crypto'):require('../cloudfunctions/coffee/domain')
  })
  const call = (action,data,modern=true)=>api.main({action,data,...(modern?{record_view:'c40',external_grinders:modern==='all'}:{})})
  async function ok(action,data,modern) {
    const reply = await call(action,data,modern)
    assert.ok(reply.ok,reply.message)
    return reply.data
  }
  const before = await ok('state',{},false)
  const registered=await ok('addGrinder',{request_id:'private-mill',name:'虚构的手磨'},'all')
  assert.equal(registered.model,'custom')
  assert.deepEqual(structuredClone((await ok('state',{},'all')).grinders),[structuredClone(registered)])
  await ok('v2-c40/saveRecipe',save)
  await ok('v2-c40/beginBrew',start)
  await ok('finishBrew',{id:start.request_id,status:'completed',consumption_g:15})
  await ok('v2/saveFeedback',{brew_id:start.request_id,person_id:1,expected_revision:0,concentration:'just',
    verdict:'good',defects:[],defect_detail:{}})
  await ok('saveExperience',{brew_id:start.request_id,text:'C40 模拟经验'})
  const old = await ok('state',{},false)
  const current = await ok('state',{})
  assert.equal(old.c40_supported,undefined)
  assert.equal(current.c40_supported,true)
  for (const kind of ['recipes','brews','feedback','experiences']) {
    assert.deepEqual(old[kind],before[kind])
    assert.equal(current[kind].length,old[kind].length+1)
    assert.equal([...documents.values()].filter(row=>row.kind==='c40_'+kind).length,1)
  }
  assert.equal(old.beans.find(b=>b.id===beanId).remaining_grams,75)
  assert.equal((await ok('brewDetail',{id:start.request_id})).actual_clicks,43)
  assert.equal((await call('brewDetail',{id:start.request_id},false)).ok,false)
  const order2=await ok('createOrder',{request_id:'guest-zp6',person_id:2,bean_id:beanId,mode:'xbloom'})
  const ext={mode:'external',grinder:{model:'zp6',grinder_id:'other-mill',name:'ZP6',setting:'4.0'},
    bean_id:beanId,order_id:order2.id,expected_order_revision:order2.revision||0,request_id:'dial-r',payload,title:'虚构配方'}
  await ok('v2-external/saveRecipe',ext,'all')
  await ok('v2-external/beginBrew',{bean_id:beanId,order_id:order2.id,expected_revision:order2.revision||0,
    mode:'external',actual_setting:'4.3',brewer_id:'demo-unit',recipe_id:'dial-r',request_id:'dial-b'},'all')
  await ok('finishBrew',{id:'dial-b',status:'completed',consumption_g:15},'all')
  assert.equal((await call('brewDetail',{id:'dial-b'},true)).ok,false)
  assert.equal((await call('brewDetail',{id:'dial-b'},false)).ok,false)
  owner = 'guest'
  assert.equal((await ok('state',{},'all')).grinders,undefined)
  assert.equal((await call('addGrinder',{request_id:'guest-add',name:'来自访客'},'all')).ok,false)
  const guestCup=await ok('brewDetail',{id:'dial-b'},'all')
  assert.equal(guestCup.tasting_grind,'ZP6 · 实际 4.3')
  assert.equal(guestCup.brewer_id,undefined)
  assert.equal((await call('brewDetail',{id:start.request_id},'all')).ok,false)
  await ok('v2/saveFeedback',{brew_id:'dial-b',person_id:2,expected_revision:0,concentration:'just',verdict:'good',
    defects:[],defect_detail:{}},'all')
  assert.equal((await ok('state',{},'all')).feedback[0].brew_id,'dial-b')
  assert.ok(!(await ok('state',{},true)).feedback.some(row=>row.brew_id==='dial-b'))
  assert.equal((await ok('state',{})).c40_supported,true)
  assert.equal((await ok('state',{},false)).c40_supported,undefined)
  assert.equal((await call('brewDetail',{id:start.request_id},false)).ok,false)
})

for (const [model,name,setting] of [['zp6','ZP6','4.5'],['df64_lsv3','DF64 + LSV3','52'],['custom','我的 K6','1圈+15']]) {
  test(name+' 从选磨、拟方到两人品饮，实际刻度归同一杯并与旧账隔离',async t=>{
    const read=await localLedger(t)
    const before=read()
    let picker
    global.Page=d=>{picker=d}
    delete require.cache[require.resolve('../miniprogram/pages/c40/index')]
    require('../miniprogram/pages/c40/index')
    delete global.Page
    const page=spec=>({...spec,data:structuredClone(spec.data),setData(p){Object.assign(this.data,p)}})
    const select=page(picker)
    select.onLoad({order_id:orderId,revision:'3'})
    await select.onShow()
    assert.deepEqual(select.data.grinders.map(m=>m.model),['c40'])
    select.openAdd()
    select.typeName({detail:{value:name}})
    await select.saveGrinder()
    assert.equal(select.data.error,'')
    const grinderId=select.data.grinderId
    const reopened=page(picker)
    reopened.onLoad({order_id:orderId,revision:'3'})
    await reopened.onShow()
    assert.deepEqual(reopened.data.grinders.map(m=>m.name),['C40',name])
    select.chooseGrinder({currentTarget:{dataset:{id:grinderId}}})
    select.typeSetting({detail:{value:setting}})
    let url
    wx.navigateTo=opts=>{url=opts.url}
    await select.continueToStudio()
    const query=Object.fromEntries(new URL('https://fixture.test'+url).searchParams)
    const pg=page(studio)
    let reload
    pg.reload=function(){return reload=studio.reload.call(this)}
    pg.onLoad(query)
    await reload
    assert.equal(pg.data.orderId,orderId)
    assert.equal(pg.data.gear.model,model)
    assert.deepEqual(ledgerTables(read()),{...ledgerTables(before),grinders:[{id:grinderId,model,name}]})
    await pg.generate()
    const contract=require('../miniprogram/lib/plan-contract')
    const request=contract.prepare({bean:pg.snapshot.beans[0],mode:'grind_own',dose:15,goal:'',person_id:1,
      grinder:{model,setting,grinder_id:'private-id',name:'private-name'}}).context.request
    assert.deepEqual(request.grinder,{model,setting})
    assert.equal(pg.data.phase,'review',pg.data.error)
    await pg.accept()
    assert.equal(pg.data.phase,'prepare',pg.data.error)
    const recipe=pg.recipe
    assert.deepEqual(recipe.grinder,{model,grinder_id:grinderId,name,setting})
    wx.showModal=opts=>{assert.ok(opts.content.includes(name+' · 研磨度 '+setting));opts.success({confirm:true})}
    const load=t.mock.method(ble,'load',async()=>{})
    t.mock.method(ble,'start',async()=>{})
    pg.attachedDeviceId='fake-brewer'
    pg.setData({connected:true})
    await pg.startCup()
    assert.equal(pg.data.phase,'running',pg.data.error)
    assert.equal(load.mock.calls[0].arguments[1],'grind_own')
    const id=pg.active.id
    await store.finishBrew({id,status:'completed',consumption_g:15,observations:{}})
    for (const person_id of [1,2]) await store.saveFeedback({brew_id:id,person_id,expected_revision:0,
      concentration:'just',verdict:'good',note:'模拟品饮'+person_id,defects:[],defect_detail:{}})
    const after=read()
    assert.deepEqual(after.recipes,before.recipes)
    assert.deepEqual(after.brews,before.brews)
    assert.deepEqual(after.feedback,before.feedback)
    assert.equal(after.externalRecords.feedback.length,2)
    assert.ok(after.externalRecords.feedback.every(row=>row.brew_id===id))
    const brew=await store.brewDetail({id})
    assert.equal(brew.actual_setting,setting)
    assert.equal(brew.recipe_id,recipe.id)
    assert.equal(require('../miniprogram/lib/local-store').tastingGrind(brew,recipe),name+' · 实际 '+setting)
    const rows=await store.state()
    const earlier=require('../miniprogram/lib/plan-contract').planningHistory(beanId,1,rows)
    assert.ok(!earlier.brews.some(b=>b.id===id))
    const next=await store.createOrder({request_id:'second-order',bean_id:beanId,person_id:2,mode:'xbloom'})
    select.onLoad({order_id:next.id,revision:String(next.revision || 0)})
    await select.reload()
    assert.deepEqual(select.data.grinders.map(m=>m.id),['primary-c40',recipe.grinder.grinder_id])
    assert.equal(after.beans.find(b=>b.id===beanId).remaining_grams,75)
  })
}

test('从器材设置到 DeepSeek 请求：首拟和修方仅带当杯磨与滤杯的提示词',async t=>{
  await localLedger(t)
  function page(spec) {
    return {...spec,data:structuredClone(spec.data),setData(patch){Object.assign(this.data,patch)}}
  }
  function definition(path) {
    let spec
    global.Page = value=>{spec=value}
    try {
      delete require.cache[require.resolve(path)]
      require(path)
      return spec
    } finally { delete global.Page }
  }
  const equipment=definition('../miniprogram/pages/equipment/index')
  const picker=definition('../miniprogram/pages/c40/index')
  const event=id=>({currentTarget:{dataset:{id}}})
  const input=value=>({detail:{value}})
  const c40Note='这台 C40 细粉偏多，留意尾段流速。'
  const v60Note='这只 V60 下水较快，关注中段甜感。'
  const ownMillNote='另一台同名 C40 的专属提示。'
  const flatNote='平底滤杯的专属提示。'
  const xbNote='内置磨的专属提示。'
  async function saveNote(kind,id,note) {
    const pg=page(equipment)
    pg.setData({kind})
    await pg.reload()
    pg.edit(event(id))
    pg.typePrompt(input(note))
    await pg.change(event())
    assert.equal(pg.data.error,'')
    assert.equal(pg.data.rows.find(row=>row.id===id).recipe_prompt || '',note)
  }
  const second=await store.addGrinder({request_id:'second-mill',name:'C40',c40:true})
  await saveNote('grinders','primary-c40',c40Note)
  await saveNote('grinders',second.id,ownMillNote)
  await saveNote('grinders','xbloom-internal',xbNote)
  await saveNote('drippers','v60',v60Note)
  await saveNote('drippers','flat',flatNote)
  wx.setStorageSync('brewflow-personal-deepseek-v1','offline-simulation')
  wx.getStorage=opts=>opts.success({data:wx.getStorageSync(opts.key)})
  const prompts=[]
  wx.request=opts=>{
    assert.equal(opts.url,'https://api.deepseek.com/chat/completions')
    assert.equal(opts.method,'POST')
    const msg=opts.data.messages[0].content
    prompts.push(msg)
    const content=require('./model-fixture.cjs')(msg)
    opts.success({statusCode:200,data:{choices:[{finish_reason:'stop',message:{content}}]}})
  }
  async function prepare(millId,dripperId) {
    let query={}
    if (millId) {
      const select=page(picker)
      select.onLoad({order_id:orderId,revision:'3'})
      await select.onShow()
      select.chooseGrinder(event(millId))
      select.chooseAxle(input('standard'))
      select.typeSetting(input('24'))
      wx.navigateTo=opts=>{query=Object.fromEntries(new URL('https://fixture.test'+opts.url).searchParams)}
      await select.continueToStudio()
      assert.equal(select.data.error,'')
      assert.equal(query.entry,'grinder')
    }
    const pg=page(studio)
    let loaded
    pg.reload=function(){return loaded=studio.reload.call(this)}
    pg.onLoad(query)
    await loaded
    if (!millId) await pg.startXBloom(event(orderId))
    const index=pg.data.drippers.findIndex(row=>row.id===dripperId)
    assert.notEqual(index,-1)
    pg.chooseDripper(input(index))
    assert.equal(pg.data.useAI,true)
    return pg
  }
  async function capture(pg,expected,revision=false) {
    const count=prompts.length
    await pg.generate()
    assert.equal(prompts.length,count+1,pg.data.error)
    assert.equal(pg.data.error,'')
    assert.equal(pg.data.phase,'review')
    const message=prompts.at(-1)
    const data=JSON.parse(message.split('资料 JSON：')[1].split('\n输出约束：')[0])
    assert.equal(!!data.revision,revision)
    assert.deepEqual(data.request.equipment_notes,expected)
    assert.equal(data.request.personal_recipe_prompt,'保留花香')
    for (const note of [c40Note,ownMillNote,v60Note,flatNote,xbNote]) {
      assert.equal(message.includes(note),Object.values(expected).some(item=>item.note===note))
    }
    return data.request
  }
  const pg=await prepare('primary-c40','v60')
  const both={grinder:{name:'C40',note:c40Note},dripper:{name:'V60',note:v60Note}}
  const request=await capture(pg,both)
  assert.deepEqual(request.c40,{axle:'standard',clicks:24})
  pg.setNote(input('保持当前参数'))
  await capture(pg,both,true)
  await capture(await prepare(second.id,'flat'),{grinder:{name:'C40',note:ownMillNote},dripper:{name:'默认平底滤杯',note:flatNote}})
  await capture(await prepare(null,'v60'),{grinder:{name:'xBloom 内置磨',note:xbNote},dripper:both.dripper})
  await saveNote('grinders','primary-c40','')
  await capture(await prepare('primary-c40','v60'),{dripper:both.dripper})
})
