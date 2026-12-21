// 离线模拟。账号、订单、品评与曲线标志均为虚构，未使用真实设备或云环境。
const {test,beforeEach,afterEach} = require('node:test')
const assert = require('node:assert/strict')
const store = require('../miniprogram/lib/store')
const {archive,hash} = require('./archive-fixture.cjs')

const tap = dataset => ({currentTarget:{dataset}})
const row = (table,id,fields={}) => ({table,id,value:{id,...fields},expected:0})
function page(name,query={}) {
  let definition
  global.Page = p => {definition=p}
  const path = require.resolve('../miniprogram/pages/'+name+'/index')
  delete require.cache[path]
  require(path)
  const view = {...definition,data:{...definition.data},setData(update){Object.assign(this.data,update)}}
  if (name !== 'records') view.onLoad(query)
  return view
}
beforeEach(()=>{
  global.getApp = ()=>({globalData:{cloudEnv:''}})
  global.wx = {pageScrollTo(){},setNavigationBarTitle(){}}
})
afterEach(()=>{delete global.Page;delete global.wx;delete global.getApp})

function connect(t,who) {
  const cloud = archive()
  for (const [name,action] of Object.entries({archiveUsers:'users',archivePage:'list',archiveDetail:'detail'})) {
    t.mock.method(store,name,async args=>{
      const result = await cloud.call(who,action,args)
      if (!result.ok) throw Error(result.message)
      return result
    })
  }
  return cloud
}

test('同步重试、查看授权和冲突选择相互独立，授权及覆盖都需确认',async t=>{
  const conflict = {table:'preferences',id:'1',revision:9,local:{name:'甲'},cloud:{name:'乙'}}
  const status = {enabled:true,sharing:false,canReview:false,pending:1,conflicts:1,conflictRows:[conflict]}
  let confirm = false
  wx.showModal = options => options.success({confirm})
  t.mock.method(store,'archiveStatus',async ()=>status)
  const sync = t.mock.method(store,'syncArchive',async ()=>{throw Error('模拟离线')})
  const share = t.mock.method(store,'setArchiveSharing',async enabled=>{status.sharing=enabled})
  const resolve = t.mock.method(store,'resolveArchive',async ()=>{})
  const view = page('settings',{section:'archive'})
  await view.onShow()
  assert.match(view.data.scope,/冲煮曲线与判读摘要、设备事件、蓝牙接收报文/)
  await view.retryArchive()
  assert.equal(sync.mock.callCount(),1)
  assert.equal(view.data.archive.pending,1)
  assert.equal(view.data.error,'模拟离线')
  await view.changeSharing()
  assert.equal(share.mock.callCount(),0)
  view.compare(tap({index:0}))
  assert.match(view.data.comparison.local,/甲/)
  assert.match(view.data.comparison.cloud,/乙/)
  await view.resolve(tap({choice:'local'}))
  assert.equal(resolve.mock.callCount(),0)
  confirm=true
  await view.changeSharing()
  assert.equal(view.data.archive.sharing,true)
  await view.changeSharing()
  assert.equal(view.data.archive.sharing,false)
  view.compare(tap({index:0}))
  await view.resolve(tap({choice:'cloud'}))
  assert.deepEqual(resolve.mock.calls[0].arguments,[{table:'preferences',id:'1',choice:'cloud',revision:9}])
})

test('按订单查看跨表历史，原文按需读取，失败、采用与实际开杯分开',async t=>{
  const {save} = connect(t,'alice')
  const draft = {order_id:'o',order_revision:0,bean_id:'b',origin:'ai',status:'succeeded'}
  const rating = (id,score) => row('feedback_versions',id,{feedback_id:'f',brew_id:'c',snapshot:{id:'f',person_id:1,score}})
  await save(row('orders','o',{bean_id:'b',person_id:1}),row('bean_versions','bean',{bean_id:'b',source:'legacy',snapshot:{id:'b',name:'模拟豆'}}),
    row('plan_versions','v1',draft),row('plan_versions','v2',{...draft,status:'failed',failure_stage:'校验',error:'仍是四段',raw_reply:'四段原文'}),
    row('plan_versions','v3',draft),row('plan_selections','s',{order_id:'o',version_id:'v3',recipe_id:'r'}),
    row('c40_recipes','r',{title:'原方'}),row('c40_brews','c',{order_id:'o',selection_id:'s',recipe_id:'r',status:'needs_review'}),
    rating('f1',8),rating('f2',9))
  await save(row('orders','other',{bean_id:'b'}),row('external_brews','old',{order_id:'other'}))
  const view = page('archive',{target:'ignored'})
  await view.onShow()
  assert.deepEqual(view.data.items.map(i=>i.id),['other','o'])
  await view.open(tap({key:'orders:o'}))
  const items = view.data.group.items
  const find = id=>items.find(i=>i.id===id)
  assert.equal(find('old'),undefined)
  assert.match(find('bean').meta,/最早可恢复版本/)
  assert.match(find('v1').meta,/未采用/)
  assert.match(find('v2').note,/仍是四段/)
  assert.match(find('v3').meta,/已采用并开杯/)
  assert.match(find('c').meta,/待现场核对/)
  assert.match(find('f1').meta,/原评分 8/)
  assert.match(find('f2').meta,/原评分 9/)
  assert.equal(store.archiveDetail.mock.callCount(),0)
  await view.open(tap({key:'plan_versions:v2'}))
  assert.equal(view.data.raw.parts.at(-1).text,'四段原文')
  await view.open(tap({key:'recipes:r'}))
  assert.match(view.data.raw.parts[0].text,/原方/)
  view.back()
  await view.open(tap({key:'orders:other'}))
  assert.match(view.data.group.items.find(i=>i.id==='old').meta,/早期草稿未留存/)
})

test('Seven 仅从授权列表选账号，豆卡、订单、版本原文共用该账号，撤回后清屏',async t=>{
  const {call,save} = connect(t,'seven')
  await save(row('orders','o',{bean_id:'b'}),row('orders','other',{bean_id:'x'}),
    row('bean_versions','v',{bean_id:'b',snapshot:{id:'b',name:'模拟豆'}}))
  await call('alice','share',{enabled:true})
  const view = page('archive',{review:'1',target:hash('other')})
  await view.onShow()
  assert.deepEqual(view.data.users.map(u=>u.account),[hash('alice')])
  await view.chooseAccount(tap({index:0}))
  await view.chooseTab(tap({index:1}))
  await view.open(tap({key:'bean_versions:v'}))
  await view.beanOrders()
  assert.deepEqual(view.data.items.map(i=>i.id),['o'])
  await view.open(tap({key:'orders:o'}))
  await call('alice','share',{enabled:false})
  await view.open(tap({key:'bean_versions:v'}))
  assert.equal(store.archiveDetail.mock.calls[0].arguments[0].target,hash('alice'))
  assert.match(view.data.error,/撤回/)
  assert.equal(view.data.group,null)
  assert.equal(view.data.target,'')
  assert.deepEqual(view.data.items,[])
})

test('云端订单按最新变更分页，后退不会重复追加',async t=>{
  const {save} = connect(t,'alice')
  const orders = Array.from({length:21},(_,i)=>row('orders',String(i),{person_id:1}))
  for (let i=0;i<21;i+=10) await save(...orders.slice(i,i+10))
  const view = page('archive')
  await view.onShow()
  assert.equal(view.data.items[0].id,'20')
  await view.next()
  assert.deepEqual(view.data.items.map(i=>i.id),['0'])
  await view.previous()
  assert.equal(view.data.items.length,20)
})

test('仅原机可核对未结算杯次，已结算的失败杯仍可处理',async t=>{
  const cup = {id:'c',order_id:'o',status:'needs_review',mode:'xbloom',observations:{curve_local_only:true}}
  t.mock.method(store,'brewDetail',async ()=>cup)
  const records = page('records')
  records.data.isOperator = true
  records.snapshot = {beans:[],recipes:[],orders:[{id:'o',brew_id:'c'}],people:[{id:1}],viewer:{scope:'local',person_id:1},experiences:[],feedback:[],brews:[cup]}
  await records.open('c')
  assert.equal(records.data.detail.curveLocalOnly,true)
  assert.equal(records.data.detail.legacyDraft,true)
  assert.equal(records.data.detail.canReconcile,true)
  assert.deepEqual(records.data.samples,[])
  cup.restored_unsettled = true
  await records.open('c')
  assert.equal(records.data.detail.canReconcile,false)
  assert.equal(records.data.detail.originalDeviceOnly,true)
  records.reconcileCup()
  cup.status = records.snapshot.orders[0].status = 'failed'
  await records.open('c')
  assert.equal(records.data.detail.failedOrder,true)
  assert.equal(records.data.detail.originalDeviceOnly,false)
})

test('记录页保留部分读取错误，事件分页与曲线显示互不影响',async t=>{
  const observations = {trace_error:'事件分片暂时不可读',samples:[{elapsedS:2,cupG:7}],
    events:Array.from({length:21},(_,i)=>({message:'事件'+i}))}
  const cup = {id:'cup',status:'completed',mode:'xbloom',observations}
  t.mock.method(store,'brewDetail',async ()=>cup)
  const view = page('records')
  view.snapshot = {beans:[],recipes:[],orders:[],people:[{id:1}],viewer:{scope:'local',person_id:1},experiences:[],feedback:[],brews:[cup]}
  await view.open(cup.id)
  assert.match(view.data.detail.traceError,/暂时不可读/)
  assert.equal(view.data.detail.curveLocalOnly,false)
  assert.deepEqual(view.data.samples,observations.samples)
  assert.equal(view.data.events.items.length,20)
  view.tracePage(tap({kind:'events',offset:view.data.events.last}))
  assert.deepEqual(view.data.events.items,[{message:'事件20'}])
})

test('云档案点开杯次后才取过程，长曲线、原始事件和蓝牙帧分段送到视图',async t=>{
  const {save} = connect(t,'alice')
  const curve_snapshot = {flags:['sampling_gap'],missing_intervals:4,peak_flow_g_s:2.8}
  await save(row('orders','order'),row('c40_brews','c',{order_id:'order',status:'completed',observations:{curve_snapshot}}))
  const samples = Array.from({length:2001},(_,i)=>({elapsedS:i,stage:1,cupG:i,waterMl:i,extra:'非绘图字段'}))
  const events = [{at:100,type:'diagnostic',status:'warning',code:0,message:'测试事件'}]
  const packets = Array.from({length:140},(_,i)=>({at:i,code:0,rawHex:'1A'.repeat(4096)}))
  const trace = t.mock.method(store,'archiveTrace',async ()=>({samples,events,packets,pending:true}))
  const view = page('archive')
  const sizes = []
  view.setData = patch=>{sizes.push(Buffer.byteLength(JSON.stringify(patch)));Object.assign(view.data,patch)}
  await view.onShow()
  await view.open(tap({key:'orders:order'}))
  await view.open(tap({key:'c40_brews:c'}))
  assert.equal(trace.mock.callCount(),0)
  assert.deepEqual(JSON.parse(view.data.raw.parts[0].text),curve_snapshot)
  await view.showTrace()
  assert.deepEqual(trace.mock.calls[0].arguments,[{brewId:'c'}])
  assert.equal(view.data.trace.pending,true)
  assert.equal(view.data.samples.length,2000)
  assert.equal(view.data.samples[0].extra,undefined)
  await view.tracePage(tap({kind:'chart',offset:view.data.sampleRange.last}))
  assert.equal(view.data.samples[0].elapsedS,2000)
  await view.tracePage(tap({kind:'events'}))
  assert.deepEqual(JSON.parse(view.data.log.text),events)
  await view.tracePage(tap({kind:'packets'}))
  assert.equal(view.data.log.total,140)
  assert.deepEqual(JSON.parse(view.data.log.text),packets.slice(0,20))
  await view.tracePage(tap({kind:'packets',offset:view.data.log.last}))
  assert.deepEqual(JSON.parse(view.data.log.text),packets.slice(20,40))
  assert.ok(Math.max(...sizes)<1024*1024)
  view.hideTrace()
  assert.equal(view.data.log,null)
  assert.equal(view.session.trace,null)
})

test('Seven 查阅原始帧按账号与杯次读取，翻页前撤回授权会清掉本地视图',async t=>{
  const {save,call} = connect(t,'seven')
  await save(row('external_brews','cup',{status:'completed'}))
  await call('alice','share',{enabled:true})
  const view = page('archive',{review:'1'})
  const packets = Array.from({length:21},(_,i)=>({at:i,code:0,rawHex:'AA'}))
  const trace = t.mock.method(store,'archiveTrace',async ()=>({samples:[],events:[],packets}))
  await view.onShow()
  await view.chooseAccount(tap({index:0}))
  await view.chooseTab(tap({index:2}))
  await view.open(tap({key:'external_brews:cup'}))
  await view.showTrace()
  assert.deepEqual(trace.mock.calls[0].arguments,[{brewId:'cup',target:hash('alice')}])
  await view.tracePage(tap({kind:'packets'}))
  assert.equal(view.data.log.last,20)
  await call('alice','share',{enabled:false})
  await view.tracePage(tap({kind:'packets',offset:20}))
  assert.match(view.data.error,/撤回/)
  assert.equal(view.session,null)
  assert.equal(view.data.trace,null)
  assert.equal(view.data.log,null)
  assert.equal(view.data.raw,null)
})

test('旧杯空记录与未同步齐全分开，离页后到达的数据不再显示',async t=>{
  const {save} = connect(t,'alice')
  await save(row('brews','cup'))
  const view = page('archive')
  let late
  const empty = {samples:[],events:[],packets:[]}
  const trace = t.mock.method(store,'archiveTrace',async ()=>empty)
  await view.onShow()
  await view.chooseTab(tap({index:2}))
  await view.open(tap({key:'brews:cup'}))
  await view.showTrace()
  assert.equal(view.data.trace.pending,false)
  assert.equal(view.data.trace.hasPackets,false)
  trace.mock.mockImplementation(()=>new Promise(resolve=>{late=resolve}))
  const request = view.showTrace()
  view.onHide()
  late({...empty,samples:[{elapsedS:1,cupG:1}]})
  await request
  assert.equal(view.data.raw,null)
  assert.deepEqual(view.data.samples,[])
})
