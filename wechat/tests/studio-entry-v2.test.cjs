const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const store = require('../miniprogram/lib/store')
const protocol = require('../miniprogram/lib/protocol')

let template
global.Page = page => { template = page }
require('../miniprogram/pages/studio/index')
const studio = template
require('../miniprogram/pages/menu/index')
const menu = template
delete global.Page
const page = (spec, data) => ({...spec,data:{...spec.data,...data},setData(values){ Object.assign(this.data,values) }})
const tap = (id,mode) => ({currentTarget:{dataset:{id,mode}}})
const fictional = {id:'test-order',bean_id:'b',person_id:1,mode:'xbloom',status:'ordered',revision:4,note:'花香'}

function queue(){
  const p = page(studio,{isOperator:true,orders:[{id:fictional.id,mode:'xbloom'}]})
  p.snapshot = {orders:[{...fictional}],beans:[{id:'b',name:'模拟豆',remaining_grams:40}],
    recipes:[{id:'r',bean_id:'b',mode:'xbloom',payload:{doseGrams:15}}]}
  return p
}

test('队列可直接选自磨，保存订单再筛选配方，接单仅进入设置',async t=>{
  const p=queue()
  const change=t.mock.method(store,'updateOrder',async fields=>{
    assert.deepEqual(fields,{id:fictional.id,expected_revision:4,person_id:1,bean_id:'b',mode:'grind_own',note:'花香'})
    return {...fictional,mode:fields.mode,revision:5}
  })
  assert.match(fs.readFileSync(require.resolve('../miniprogram/pages/studio/index.wxml'),'utf8'),/data-mode="grind_own" bindtap="setOrderMode"/)
  await p.setOrderMode(tap(fictional.id,'grind_own'))
  assert.equal(change.mock.callCount(),1)
  assert.equal(p.data.modeIndex,1)
  assert.equal(p.data.phase,'pick')
  assert.equal(p.data.orderId,fictional.id)
  assert.equal(p.orderRevision,5)
  assert.deepEqual(p.data.savedRecipes,[])
  p.leaveOrder()
  assert.equal(p.data.orders[0].mode,'grind_own')
  p.selectOrder(tap(fictional.id))
  assert.equal(p.data.modeIndex,1)
  const payload={cupType:'xdripper',doseGrams:15,recipe:{grinderSize:50,rpm:90,grandWater:225,
    pours:[{volume:100,temperature:92,flowRate:3,pattern:1,pausing:0,vibBefore:false,vibAfter:false},
      {volume:125,temperature:90,flowRate:3,pattern:1,pausing:0,vibBefore:false,vibAfter:false}]}}
  assert.equal(new DataView(protocol.frames(payload,p.data.modes[p.data.modeIndex].id)[2]).getUint16(3,true),8004)
})

test('模式切换遇到订单冲突时刷新队列并留在原入口',async t=>{
  const p=queue()
  t.mock.method(store,'updateOrder',async ()=>{throw Error('订单已变更')})
  const reload=t.mock.method(p,'reload',async ()=>{})
  await p.setOrderMode(tap(fictional.id,'grind_own'))
  assert.equal(reload.mock.callCount(),1)
  assert.equal(p.data.orderId,null)
  assert.equal(p.data.modeIndex,0)
  assert.match(p.data.error,/订单已变更/)
})

test('口味页显示默认值，保存只传明确确认的比例、旁通与昵称',async t=>{
  const p=page(menu,{people:[{id:1,name:'虚构用户'}],personIndex:0,personName:'虚构用户',
    targetRatio:16,bypassMl:0,preference:'旧原话 1:14'})
  p.recs={}
  p.selectionKey='fixture'
  global.wx={setStorageSync(){}}
  t.after(()=>{delete global.wx})
  t.mock.method(p,'reload',async ()=>{})
  const save=t.mock.method(store,'savePreference',async data=>({...data}))
  p.editProfile(tap())
  assert.equal(p.data.editRatio,16)
  p.chooseRatio({detail:{value:15}})
  p.chooseBypass({detail:{value:'2'}})
  await p.savePref()
  assert.deepEqual(save.mock.calls[0].arguments[0],{person_id:1,target_ratio:15,bypass_ml:10})
  p.editProfile(tap())
  await p.savePref()
  assert.equal(save.mock.callCount(),1)
  p.editProfile(tap())
  p.typeName({detail:{value:'新昵称'}})
  await p.savePref()
  assert.deepEqual(save.mock.calls[1].arguments[0],{person_id:1,name:'新昵称'})
})

test('新端连着旧共享云端时保留原口味，提醒升级',async t=>{
  let writes=0
  global.getApp=()=>({globalData:{cloudEnv:'offline-fixture'}})
  global.wx={cloud:{callFunction:async ({data})=>{
    if (data.action==='savePreference') writes++
    return {result:{ok:false,message:'未知操作'}}
  }}}
  t.after(()=>{delete global.wx;delete global.getApp})
  await assert.rejects(store.savePreference({person_id:1,target_ratio:16,bypass_ml:0}),/需要更新 coffee 云函数/)
  assert.equal(writes,0)
})
test('口味表单可从旧固定量切换到百分比，分别保存或清除提示词',async t=>{
  const p=page(menu,{people:[{id:1}],personIndex:0,personName:'甲',targetRatio:15,bypassMl:10,recipePrompt:'原提示'})
  p.recs={}; p.selectionKey='fixture'
  global.wx={setStorageSync(){}}
  t.after(()=>{delete global.wx})
  t.mock.method(p,'reload',async()=>{})
  const save=t.mock.method(store,'savePreference',async data=>data)
  p.editProfile(tap())
  assert.equal(p.data.editBypassMode,2)
  assert.equal(p.data.editBypassValue,10)
  p.chooseBypass({detail:{value:'1'}})
  assert.match(p.data.bypassHint,/225 ml \+ 旁通 25 ml，共 250 ml/)
  p.typeBypass({detail:{value:''}})
  await p.savePref()
  assert.equal(save.mock.callCount(),0)
  p.typeBypass({detail:{value:'7.5'}})
  p.typePrompt({detail:{value:'保留白茶香'}})
  await p.savePref()
  assert.deepEqual(save.mock.calls[0].arguments[0],{person_id:1,bypass_percent:7.5,recipe_prompt:'保留白茶香'})
  p.editProfile(tap())
  p.typePrompt({detail:{value:''}})
  await p.savePref()
  assert.deepEqual(save.mock.calls[1].arguments[0],{person_id:1,recipe_prompt:''})
})

test('切换两位品饮人编辑各自提示词，实际拟方、修方与清空分别生效',async t=>{
  const {plan}=require('../miniprogram/lib/planning')
  const domain=require('../miniprogram/lib/local-store')
  const personal=require('../miniprogram/lib/personal-deepseek')
  const {baseline}=require('../miniprogram/lib/knowledge-edition')
  const bean={id:'sim',name:'虚构豆',remaining_grams:60}
  const people=[{id:1,name:'甲'},{id:2,name:'乙'}]
  const viewer={role:'operator',person_id:1,account:'offline-user'}
  const profiles=new Map()
  const db={get:(_,id)=>profiles.get(id),put:(_,row)=>{profiles.set(row.id,row);return row}}
  const snapshot=()=>({beans:[bean],viewer,people,preferences:[...profiles.values()],orders:[],recipes:[],brews:[],feedback:[],experiences:[]})
  const storage=new Map()
  global.wx={setStorageSync:(k,v)=>storage.set(k,v),getStorageSync:k=>storage.get(k)}
  t.after(()=>{delete global.wx})
  t.mock.method(store,'state',async()=>snapshot())
  t.mock.method(store,'savePreference',fields=>domain.apply(db,'savePreference',fields,viewer))
  t.mock.method(personal,'configured',()=>true)
  t.mock.method(require('../miniprogram/lib/published-knowledge'),'forPlanning',async()=>baseline)
  let sent=''
  t.mock.method(personal,'complete',async messages=>{
    sent=messages[0].content
    return {content:sent.split('\n输出 JSON，字段示例：')[1],model:'离线模拟'}
  })
  const p=page(menu,{})
  p.recs={}
  await p.reload()
  assert.equal(p.data.error,'')
  async function edit(text) {
    p.editProfile(tap())
    p.typePrompt({detail:{value:text}})
    await p.savePref()
  }
  await edit('甲想保留白茶香')
  p.choosePerson({detail:{value:'1'}})
  assert.equal(p.data.recipePrompt,'')
  await edit('乙喜欢圆润甜感')
  const options={bean,mode:'xbloom',dose:15,goal:'',useAI:true}
  const draft=await plan({...options,person_id:2,state:snapshot()})
  assert.match(sent,/乙喜欢圆润甜感/);assert.doesNotMatch(sent,/甲想保留白茶香/)
  await plan({...options,person_id:2,state:snapshot(),currentDraft:draft,note:'保持'})
  assert.match(sent,/乙喜欢圆润甜感/);assert.doesNotMatch(sent,/甲想保留白茶香/)
  p.choosePerson({detail:{value:'0'}})
  p.editProfile(tap())
  assert.equal(p.data.editPrompt,'甲想保留白茶香')
  await plan({...options,person_id:1,state:snapshot()})
  assert.match(sent,/甲想保留白茶香/);assert.doesNotMatch(sent,/乙喜欢圆润甜感/)
  await edit('')
  await plan({...options,person_id:1,state:snapshot()})
  assert.doesNotMatch(sent,/甲想保留白茶香|乙喜欢圆润甜感|personal_recipe_prompt/)
  assert.equal(profiles.get('2').recipe_prompt,'乙喜欢圆润甜感')
})

test('旧档只改昵称不确认口味，两台设备先后保存不同字段均保留',async t=>{
  const domain=require('../miniprogram/lib/local-store')
  let profile={id:'1',person_id:1,name:'旧昵称',preference_text:'旧口味原话'}
  const db={get:()=>profile,put:(_kind,row)=>{profile=row;return row}}
  t.mock.method(store,'savePreference',fields=>domain.apply(db,'savePreference',fields,{role:'operator',person_id:1}))
  global.wx={setStorageSync(){}}
  t.after(()=>{delete global.wx})
  function open() {
    const p=page(menu,{personName:profile.name,people:[{id:1}],personIndex:0,targetRatio:16,bypassMl:0})
    p.recs={}; t.mock.method(p,'reload',async()=>{})
    p.editProfile(tap())
    return p
  }
  const rename=open()
  rename.typeName({detail:{value:'第一次改名'}}); await rename.savePref()
  assert.equal(profile.target_ratio,undefined); assert.equal(profile.bypass_ml,undefined)
  const phone=open(), other=open()
  phone.chooseRatio({detail:{value:15}}); phone.chooseBypass({detail:{value:'2'}})
  other.typeName({detail:{value:'第二次改名'}})
  await phone.savePref(); await other.savePref()
  assert.deepEqual([profile.name,profile.target_ratio,profile.bypass_ml,profile.preference_text],['第二次改名',15,10,'旧口味原话'])
})

test('虚构订单从制作台自磨、结算、两人品饮，到下一杯按各自反馈拟方',async t=>{
  const domain=require('../miniprogram/lib/local-store')
  const {plan}=require('../miniprogram/lib/planning')
  const operator={scope:'cloud',role:'operator',person_id:1}
  const data=new Map()
  const db={
    get:(kind,id)=>data.get(kind)?.get(id),
    all:kind=>Array.from(data.get(kind)?.values()||[]),
    put(kind,row){if(!data.has(kind)) data.set(kind,new Map());data.get(kind).set(row.id,row);return row}
  }
  const write=(action,p)=>domain.apply(db,action,p,operator)
  const state=()=>domain.state(db,operator)
  const bean=db.put('beans',{id:'fictional-wash',name:'虚构水洗豆',process:'水洗',ag_color:90,
    ag_estimated:true,flavor:'花香、白茶',total_grams:100,remaining_grams:100})
  await write('savePreference',{person_id:1,name:'虚构甲',target_ratio:15,bypass_ml:10})
  const order=await write('createOrder',{person_id:1,bean_id:bean.id,mode:'xbloom',request_id:'fictional-order'})
  const p=queue()
  p.snapshot=await state()
  const update=t.mock.method(store,'updateOrder',fields=>write('updateOrder',fields))
  await p.setOrderMode(tap(order.id,'grind_own'))
  assert.equal(update.mock.callCount(),1)
  const common={mode:'grind_own',bean,goal:'',note:'',dose:15,useAI:false}
  const first=await plan({...common,person_id:1,state:await state()})
  assert.equal(first.payload.recipe.grandWater,225)
  assert.equal(first.payload.bypassMl,10)
  const recipe=await write('saveRecipe',{...first,bean_id:bean.id,request_id:'r1'})
  const brew=await write('beginBrew',{...common,bean_id:bean.id,request_id:'c1',order_id:order.id,
    expected_revision:p.orderRevision,recipe_id:recipe.id})
  await write('finishBrew',{id:brew.id,status:'completed',consumption_g:15,observations:{}})
  for (const [person_id,verdict] of [[1,'bad'],[2,'good']]) {
    await write('saveFeedback',{brew_id:brew.id,person_id,expected_revision:0,concentration:'just',verdict,
      defects:verdict==='bad'?['sour','thin']:[],defect_detail:verdict==='bad'?{sour:'sharp',thin:'all'}:{}})
  }
  const after=await state()
  const forA=await plan({...common,person_id:1,state:after})
  const forB=await plan({...common,person_id:2,state:after})
  assert.equal(forA.skeleton,'③')
  assert.equal(forA.payload.recipe.pours.length,5)
  assert.deepEqual(forB.payload,recipe.payload)
  assert.equal(after.beans[0].remaining_grams,85)
  assert.equal(after.preferences[0].target_ratio,15)
})
