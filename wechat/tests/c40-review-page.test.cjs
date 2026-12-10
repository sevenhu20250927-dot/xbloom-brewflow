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
  picker.chooseModel({currentTarget:{dataset:{model:'c40'}}})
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
