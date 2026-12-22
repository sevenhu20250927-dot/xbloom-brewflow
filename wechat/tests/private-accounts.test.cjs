// All accounts, storage and orders in this suite are fictional and in memory.
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {tables} = require('../miniprogram/lib/local-store')
const {menuSelection} = require('../miniprogram/lib/menu-orders')
const a = 'a'.repeat(64), b = 'b'.repeat(64)

function fixture() {
  const storage = new Map(), files = new Map(), calls = []
  const env = {account:a,offline:false,listOwner:null}
  global.getApp = () => ({globalData:{cloudEnv:''}})
  global.wx = {
    env:{USER_DATA_PATH:'/mock'}, getStorageSync:k=>storage.get(k), setStorageSync:(k,v)=>storage.set(k,v),
    getFileSystemManager:()=>({readFileSync:k=>files.get(k),writeFileSync:(k,v)=>files.set(k,v)}),
    cloud:{async callFunction({data}) {
      calls.push(data)
      if (env.offline) throw Error('network unavailable')
      if (data.action === 'identity') return {result:{account:env.account,privateVersion:2,legacyApproved:env.account===a}}
      if (data.expectedAccount !== env.account) throw Error('账号不符')
      if (data.action === 'list') return {result:{account:env.listOwner || env.account,rows:[],after:''}}
      if (data.action === 'save') return {result:{revision:1}}
      throw Error('unexpected action')
    }}
  }
  function launch() {
    for (const name of ['store','private-inventory']) delete require.cache[require.resolve('../miniprogram/lib/'+name)]
    return require('../miniprogram/lib/store')
  }
  function oldLedger(owner) {
    const records = Object.fromEntries(tables.map(k=>[k,[]]))
    if (owner) records.inventorySync = {account:owner,versions:{},conflicts:[]}
    records.preferences.push({id:'1',person_id:1,name:'甲',preference_text:'花香'})
    records.beans.push({id:'old-bean',name:'虚构豆',remaining_grams:30})
    records.orders.push({id:'old-order',bean_id:'old-bean',person_id:1,status:'ordered'})
    storage.set('coffee-workbench-local-bank-v1','a')
    files.set('/mock/coffee-workbench-a.json',JSON.stringify(records))
  }
  return {env,storage,files,calls,launch,oldLedger}
}

test('only the matching account resumes a bound ledger, even with both accounts on the same mock disk',async()=>{
  const f = fixture()
  f.oldLedger(a)
  const first = f.launch()
  const own = await first.state()
  assert.equal(own.people[0].name,'甲')
  const order = await first.createOrder({request_id:'cup-a',person_id:1,bean_id:'old-bean',mode:'xbloom'})
  f.env.account = b
  const second = f.launch()
  const other = await second.state()
  assert.deepEqual(other.people.map(p=>p.name),['xbloomUser'])
  assert.deepEqual(other.beans,[])
  assert.deepEqual(other.orders,[])
  assert.notEqual(menuSelection(own).key,menuSelection(other).key)
  await assert.rejects(second.savePreference({person_id:1,name:'乙',preference_text:'坚果'}),/更新小程序/)
  await second.savePreference({person_id:1,name:'乙',target_ratio:15})
  await assert.rejects(second.cancelOrder({id:order.id}),/不存在/)
  await second.syncInventory()
  assert.equal(f.calls.filter(c=>c.action==='save').length,0)
  f.env.account = a
  const back = await f.launch().state()
  assert.equal(back.preferences[0].preference_text,'花香')
  assert.equal(back.orders.find(o=>o.id===order.id).status,'ordered')
})

test('新添加的磨保存在当前微信账本，重试只添加一次，切换账号各自独立', async()=>{
  const f=fixture()
  const first=f.launch()
  const input={request_id:'mill-a',name:'办公室手磨'}
  const saved=await first.addGrinder(input)
  assert.deepEqual(await first.addGrinder(input),saved)
  assert.deepEqual((await first.state()).grinders,[saved])
  f.env.account=b
  const second=f.launch()
  assert.deepEqual((await second.state()).grinders,[])
  await assert.rejects(second.addGrinder({request_id:'mill-b',name:'   '}),/名称/)
  const other=await second.addGrinder({request_id:'mill-b',name:'我的备用磨',c40:true})
  assert.equal(other.model,'c40')
  assert.deepEqual((await second.state()).grinders,[other])
  f.env.account=a
  assert.deepEqual((await f.launch().state()).grinders,[saved])
})

test('unbound old data is preserved and never auto-uploaded, and first offline access fails closed',async()=>{
  const f = fixture()
  f.oldLedger(null)
  const original = f.files.get('/mock/coffee-workbench-a.json')
  f.env.offline = true
  await assert.rejects(f.launch().state(),/确认当前微信账号/)
  f.env.offline = false
  const store = f.launch()
  assert.equal((await store.state()).people[0].name,'xbloomUser')
  await store.syncInventory()
  assert.equal(f.calls.filter(c=>c.action==='save').length,0)
  assert.equal(f.files.get('/mock/coffee-workbench-a.json'),original)
  f.env.offline = true
  assert.equal((await f.launch().state()).viewer.account,a)
})

test('even a legacy ledger already stamped with the friend’s account stays archived',async()=>{
  const f = fixture()
  f.env.account = b
  f.oldLedger(b)
  const old = f.files.get('/mock/coffee-workbench-a.json')
  const store = f.launch()
  assert.deepEqual((await store.state()).beans,[])
  await store.syncInventory()
  assert.deepEqual((await store.state()).orders,[])
  assert.equal(f.calls.filter(c=>c.action==='save').length,0)
  await store.importBean({id:'old-bean',name:'朋友自己录入的豆',total_grams:20,remaining_grams:20})
  await store.syncInventory()
  assert.deepEqual((await store.state()).beans.map(row=>row.name),['朋友自己录入的豆'])
  assert.equal(f.files.get('/mock/coffee-workbench-a.json'),old)
})

test('a mismatched cloud response prevents both upload and local merge',async()=>{
  const f = fixture()
  f.oldLedger(a)
  const store = f.launch()
  f.env.listOwner = b
  await assert.rejects(store.syncInventory(),/未确认/)
  assert.equal(f.calls.find(c=>c.action==='list').expectedAccount,a)
  assert.equal(f.calls.filter(c=>c.action==='save').length,0)
  assert.equal(f.files.size,1)
  f.env.listOwner = a
  await store.syncInventory()
  assert.deepEqual(f.calls.filter(c=>c.action==='save').map(c=>c.expectedAccount),[a])
})

test('旧豆卡导入和只改名称都保留 AG，只有核实来源后才按实测处理',async()=>{
  const f = fixture()
  const store = f.launch()
  const importCard = (id,source) => store.importBean({id,name:'虚构水洗豆',ag_color:94,...source,
    remaining_grams:20,total_grams:20})
  const legacy = await importCard('legacy',{})
  assert.equal(legacy.ag_estimated,true)
  const estimated = await importCard('estimate',{ag_estimated:true})
  const measured = await importCard('measured',{ag_estimated:false})
  for (const original of [legacy,estimated,measured]) {
    const edited = await store.saveBean({id:original.id,name:'改名'})
    assert.equal(edited.ag_color,94)
    assert.equal(edited.ag_estimated,original.ag_estimated)
  }
  const confirmed = await store.saveBean({id:legacy.id,ag_estimated:false})
  assert.equal(confirmed.ag_estimated,false)
  assert.equal(confirmed.ag_color,94)
})

test('修改未标来源的旧豆卡时，AG 选项先显示待核实并允许确认',async()=>{
  const f = fixture()
  f.oldLedger(a)
  const path = '/mock/coffee-workbench-a.json'
  const records = JSON.parse(f.files.get(path))
  Object.assign(records.beans[0],{ag_color:94,total_grams:30})
  f.files.set(path,JSON.stringify(records))
  const store = f.launch()
  const previousPage = global.Page
  let page
  global.Page = definition=>{page=definition}
  try {
    delete require.cache[require.resolve('../miniprogram/pages/inventory/index')]
    require('../miniprogram/pages/inventory/index')
  } finally {global.Page = previousPage}
  page.data = {...page.data,operator:true}
  page.setData = value=>Object.assign(page.data,value)
  page.refresh = async()=>{page.beans=(await store.state()).beans}
  page.syncBeans = async()=>{}
  global.wx.pageScrollTo = ()=>{}
  await page.refresh()
  const edit = ()=>page.edit({currentTarget:{dataset:{id:'old-bean'}}})
  edit()
  assert.equal(page.data.form.ag_estimated,true)
  page.data.form.name='改名'
  await page.save()
  assert.equal(page.data.error,'')
  assert.equal(page.beans[0].ag_estimated,true)
  edit()
  page.data.form.ag_estimated=false
  await page.save()
  assert.equal(page.data.error,'')
  assert.equal(page.beans[0].ag_estimated,false)
  assert.equal(page.beans[0].ag_color,94)
})

test('old numbered profiles without names get neutral labels in a private ledger',async()=>{
  const f = fixture()
  f.oldLedger(a)
  const path = '/mock/coffee-workbench-a.json'
  const records = JSON.parse(f.files.get(path))
  delete records.preferences[0].name
  records.orders.push({person_id:2})
  f.files.set(path,JSON.stringify(records))
  assert.deepEqual((await f.launch().state()).people.map(p=>p.name),['xbloomUser','品饮人 2'])
})

test('private inventory checks its own WeChat context before accepting a sync',async()=>{
  const crypto = require('node:crypto')
  const vm = require('node:vm')
  const fs = require('node:fs')
  const entry = require.resolve('../cloudfunctions/privateInventory/index.js')
  const server = {}
  let filter
  const query = {where(value){filter=value;return this},field(){return this},orderBy(){return this},
    limit(){return this},async get(){return {data:[]}}}
  const sdk = {init(){},database:()=>({collection:()=>query}),
    getWXContext:()=>({OPENID:'fictional-account',APPID:require('../project.config.json').appid})}
  vm.runInNewContext(fs.readFileSync(entry,'utf8'),{exports:server,require:name=>name==='crypto'?crypto:sdk})
  const {account} = await server.main({action:'identity'})
  const page = await server.main({action:'list',expectedAccount:account})
  assert.equal(page.account,account)
  assert.equal(filter._openid,'fictional-account')
  assert.equal(filter.privateVersion,2)
  await assert.rejects(server.main({action:'save',expectedAccount:b}),/账号已改变/)
  await assert.rejects(server.main({action:'save'}),/更新小程序/)
})

test('豆卡合并实测和袋标，兼容旧来源、估值和未提供',t=>{
  const fs=require('node:fs')
  const file=require.resolve('../miniprogram/pages/inventory/index')
  const ui=fs.readFileSync(file.replace(/\.js$/,'.wxml'),'utf8')
  const group=ui.match(/<radio-group[^>]*chooseAgSource[^>]*>([\s\S]*?)<\/radio-group>/)[1]
  assert.equal(group.match(/<radio /g).length,2)
  assert.ok(group.includes('实测/袋标'))
  const prev=global.Page
  let page
  global.Page=def=>{page=def}
  try {delete require.cache[file];require(file)} finally {global.Page=prev}
  page.setData=patch=>{
    for (const [k,v] of Object.entries(patch)) {
      if (k.startsWith('form.')) page.data.form[k.slice(5)]=v
      else page.data[k]=v
    }
  }
  page.data.operator=true
  const wxBefore=global.wx
  t.after(()=>{global.wx=wxBefore})
  global.wx={pageScrollTo(){}}
  for (const ag_source of ['measured','label','estimated','missing']) {
    page.beans=[{id:'b',name:'豆',remaining_grams:30,ag_source,ag_color:95}]
    page.filter('')
    const expected=ag_source==='missing'?'未提供':ag_source==='estimated'?'95（估值或待核实）':'95（实测/袋标）'
    assert.equal(page.data.beanList[0].agLabel,expected)
    page.edit({currentTarget:{dataset:{id:'b'}}})
    assert.equal(page.data.form.ag_estimated,['estimated','missing'].includes(ag_source))
    if (ag_source==='missing') assert.equal(page.data.form.ag_color,'')
  }
  page.chooseAgSource({detail:{value:'measured'}})
  assert.equal(page.data.form.ag_estimated,false)
  page.update({currentTarget:{dataset:{field:'ag_color'}},detail:{value:''}})
  assert.equal(page.data.form.ag_estimated,true)
  const {parseLabel}=require('../miniprogram/lib/bean-photo')
  assert.equal(parseLabel('{"ag_color":95}').ag_source,'measured')
})
