const {test} = require('node:test')
const assert = require('node:assert/strict')
const store = require('../miniprogram/lib/store')

let definition
global.Page = page => {definition = page}
require('../miniprogram/pages/c40/index')
const c40 = definition
require('../miniprogram/pages/studio/index')
const studio = definition
delete global.Page
const page = spec => ({...spec,data:structuredClone(spec.data),setData(values){Object.assign(this.data,values)}})

test('旧 ZP6 与 DF64 从历史配方按实体编号列出，打开选磨页保持旧记录原样',async t=>{
  const old=[
    {model:'zp6',grinder_id:'primary-zp6',name:'ZP6',setting:'4.5'},
    {model:'df64_lsv3',grinder_id:'primary-df64_lsv3',name:'DF64 + LSV3',setting:'52'}
  ]
  const recipes=[...old,old[0]].map((grinder,i)=>({id:'r'+i,mode:'external',grinder}))
  const state={viewer:{role:'operator',account:'sim-a'},people:[],beans:[],orders:[{id:'o',status:'ordered'}],recipes}
  const before=structuredClone(state)
  t.mock.method(store,'state',async()=>state)
  const p=page(c40)
  p.onLoad({order_id:'o'})
  await p.onShow()
  assert.deepEqual(p.data.grinders.map(g=>g.id),['primary-c40',...old.map(g=>g.grinder_id)])
  p.chooseGrinder({currentTarget:{dataset:{id:old[0].grinder_id}}})
  assert.equal(p.data.model,'zp6')
  assert.equal(p.data.setting,'')
  assert.deepEqual(state,before)
})

test('虚构乙同豆同格可选甲用过的实体磨，保留乙订单目标并排除甲的配方',async t => {
  const gear = {grinder_id:'mill-a',name:'虚构磨',axle:'standard',clicks:20}
  const bean = {id:'bean',name:'虚构豆',remaining_grams:90}
  const order = {id:'order-b',bean_id:bean.id,person_id:2,status:'ordered',mode:'grind_own',note:'乙本杯的目标'}
  const own = {id:'other-grind',bean_id:bean.id,mode:'grind_own',title:'普通自磨配方',payload:{doseGrams:15}}
  const saved = {...own,id:'c40-a',mode:'c40',c40:gear,title:'甲接受的配方',goal:'甲的目标'}
  const state = {viewer:{role:'operator'},people:[{id:1,name:'甲'},{id:2,name:'乙'}],beans:[bean],
    orders:[order],recipes:[saved,own]}
  t.mock.method(store,'state',async () => state)
  const picker = page(c40)
  picker.onLoad({order_id:order.id})
  await picker.onShow()
  assert.deepEqual(picker.data.grinders.map(row=>row.id),['primary-c40',gear.grinder_id])
  picker.chooseGrinder({currentTarget:{dataset:{id:gear.grinder_id}}})
  assert.equal(picker.data.grinderId,gear.grinder_id)
  assert.equal(picker.data.setting,'')

  const p = page(studio)
  p.snapshot = state
  p.setData({gear})
  p.selectOrderId(order.id)
  assert.deepEqual(p.data.savedRecipes,[])
  await p.showSaved({currentTarget:{dataset:{id:saved.id}}})
  assert.equal(p.data.phase,'pick')
  assert.equal(p.data.goal,order.note)

  const ordinary = page(studio)
  ordinary.snapshot = state
  ordinary.selectOrderId(order.id)
  assert.equal(ordinary.data.orderId,null)
})
