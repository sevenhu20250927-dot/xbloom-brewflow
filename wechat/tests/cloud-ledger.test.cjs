const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const vm = require('node:vm')
const fs = require('node:fs')
const {beanChange} = require('../miniprogram/lib/private-inventory')

test('fictional desktop and phone deduct against one balance, and retry only once',async()=>{
  const rows=new Map()
  const collection={where:q=>({limit:()=>({get:async()=>({data:rows.has(q._id)?[rows.get(q._id)]:[]})})}),
    doc:id=>({set:async({data})=>rows.set(id,data)})}
  const db={collection:()=>collection,runTransaction:f=>f(db)}
  let owner='fictional-owner'
  const sdk={init(){},database:()=>db,getWXContext:()=>({OPENID:owner,APPID:'wx2b0d55cc369fb944'})}
  const api={}
  vm.runInNewContext(fs.readFileSync(require.resolve('../cloudfunctions/privateInventory'),'utf8'),
    {exports:api,Buffer,require:n=>n==='crypto'?crypto:sdk})
  const apply=async change=>api.main({action:'commit',expectedAccount:(await api.main({action:'identity'})).account,change})
  const bean={id:'bag',name:'模拟豆',remaining_grams:50,total_grams:50}
  assert.equal((await apply(beanChange(null,bean,'saveBean','create'))).revision,1)
  const phone=beanChange(bean,{...bean,remaining_grams:35},'finishBrew','wx-brew-A')
  assert.equal((await apply(phone)).revision,2)
  assert.equal((await apply({id:'bag',op:'mac-B',delta:-10})).revision,3)
  assert.equal((await apply(phone)).revision,2)
  assert.equal([...rows.values()].find(r=>r.bean).bean.remaining_grams,25)
  assert.equal((await apply({id:'bag',op:'stale',before:{remaining_grams:50},set:{remaining_grams:1}})).conflict,true)
  assert.equal((await apply({id:'bag',op:'large',delta:-30})).conflict,true)
  const changeAG=(op,set,before={})=>apply({id:'bag',op,set,before})
  const cloudBean=()=>[...rows.values()].find(row=>row.bean).bean
  await changeAG('phone-ag',{ag_color:90,ag_estimated:true,ag_source:'missing'})
  await changeAG('old-roaster-edit',{roaster:'虚构烘焙商'})
  assert.equal(cloudBean().ag_source,'missing')
  await changeAG('old-ag-edit',{ag_color:95,ag_estimated:false},{ag_color:90,ag_estimated:true})
  assert.deepEqual([cloudBean().ag_color,cloudBean().ag_source],[95,'measured'])
  await assert.rejects(changeAG('invalid-source',{ag_source:'guess'},{ag_source:'measured'}),/AG 来源无效/)
  const label={...cloudBean(),ag_source:'label',ag_basis:'袋标粉色',brew_notes:'本批滞流'}
  await apply(beanChange(cloudBean(),label,'saveBean','read-label'))
  await apply(beanChange(label,{...label,ag_color:94},'saveBean','edit-label'))
  assert.deepEqual([cloudBean().ag_color,cloudBean().ag_source,cloudBean().ag_estimated],[94,'label',false])
  const oldEdit=await changeAG('legacy',{ag_estimated:true,origin:'模拟产地'},{ag_estimated:false})
  assert.deepEqual([cloudBean().ag_source,cloudBean().ag_estimated],['label',false])
  const expectedAccount=(await api.main({action:'identity'})).account
  const legacyCard={...bean,name:'改名',remaining_grams:25,ag_color:94,ag_estimated:false}
  const updated=await api.main({action:'save',expectedAccount,expected:oldEdit.revision,bean:legacyCard})
  assert.deepEqual([cloudBean().ag_source,cloudBean().ag_basis,cloudBean().brew_notes],['label','袋标粉色','本批滞流'])
  await api.main({action:'save',expectedAccount,expected:updated.revision,bean:{...legacyCard,ag_basis:'',brew_notes:''}})
  assert.deepEqual([cloudBean().ag_basis,cloudBean().brew_notes],['',''])
  await apply(phone)
  assert.equal(cloudBean().remaining_grams,25)
  owner='other'
  assert.equal((await apply({id:'bag',op:'borrow',delta:-5})).conflict,true)
})

test('phone keeps an interrupted cup operation pending and reloads current cloud stock',async()=>{
  const {syncLedger}=require('../miniprogram/lib/private-inventory')
  const account='a'.repeat(64)
  const bean={id:'fixture',name:'虚构豆',remaining_grams:35}
  const pending=[{op:'wx-cup-a',id:'fixture',delta:-15}]
  const data={beans:[bean],inventorySync:{account,pending}}
  let grams=50, committed=false,offline=true
  global.wx={cloud:{async callFunction({data:r}){
    assert.equal(r.expectedAccount,account)
    if(r.action==='commit'){
      if(!committed){grams+=r.change.delta; committed=true}
      if(offline)throw Error('network')
      return {result:{revision:2}}
    }
    return {result:{account,rows:[{bean:{...bean,remaining_grams:grams},revision:3}],after:''}}
  }}}
  await assert.rejects(syncLedger(data,account),/network/)
  assert.equal(data.inventorySync.pending.length,1)
  grams-=10
  offline=false
  await syncLedger(data,account)
  assert.deepEqual(data.inventorySync.pending,[])
  assert.equal(data.beans[0].remaining_grams,25)
})
