// Fictional accounts only. Both the WeChat file system and CloudBase database
// are in memory. The production client and privateArchive handler run unmodified.
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {archive,hash} = require('./archive-fixture.cjs')
const {tables} = require('../miniprogram/lib/local-store')
const {archiveValue} = require('../miniprogram/lib/archive-safe')
const {startingPayload,planningHistory} = require('../miniprogram/lib/plan-contract')
const {feedbackDecision} = require('../miniprogram/lib/feedback-decision')

const bean={id:'bean-a',name:'虚构水洗豆',remaining_grams:45,total_grams:90}
const payload=startingPayload(bean,15,240)
const account=hash('alice')
const legacy=()=>{
  const v=Object.fromEntries(tables.map(t=>[t,[]]))
  v.inventorySync={account,versions:{},conflicts:[]}
  v.beans=[bean]
  v.preferences=[{id:'1',person_id:1,name:'甲',target_ratio:15,bypass_ml:10,recipe_prompt:'原始口味'}]
  v.drippers=[{id:'flat',name:'滤杯',recipe_prompt:'模拟滤杯提示'}]
  v.grinders=[{id:'mill',model:'zp6',name:'自用磨',recipe_prompt:'水洗五段'}]
  for (const mode of ['xbloom','c40','external']) {
    const cup='cup-'+mode
    const group=mode==='xbloom'?v:(v[mode+'Records']={})
    const gear=mode==='xbloom'?{}:mode==='c40'?{c40:{grinder_id:'primary-c40',axle:'standard',clicks:23}}:
      {grinder:{grinder_id:'mill',name:'自用磨',model:'zp6',setting:'5.0'}}
    v.orders.push({id:mode,bean_id:bean.id,mode:'xbloom',person_id:1,status:'completed',brew_id:cup})
    group.recipes=[{id:'r-'+mode,bean_id:bean.id,mode,title:'旧配方',payload,...gear,
      evidence:[{source:'brew:'+cup,excerpt:'{"curve_snapshot":{"flags":["private"]}}'}]}]
    group.brews=[{id:cup,bean_id:bean.id,person_id:1,order_id:mode,recipe_id:'r-'+mode,mode,
      status:'completed',consumption_g:15,brewer_id:'private-device',observations:{machine_completion:'program_ended',
        curve_snapshot:{flags:['private']},samples:[1],events:['private-event'],dripper:'滤杯'}}]
    group.feedback=[{id:cup+'-p1',bean_id:bean.id,brew_id:cup,person_id:1,score:6.5,text:'旧原文'}]
    group.experiences=[{id:'x-'+mode,bean_id:bean.id,brew_id:cup,text:'下次复核'}]
  }
  return v
}

function phone(t,cloud,records,user='alice') {
  const disk=new Map(),storage=new Map(),calls=[]
  const prefix='coffee-private-v3-'+hash(user)
  if (records) {
    disk.set('/mock/'+prefix+'-a.json',JSON.stringify(records))
    storage.set(prefix+'-bank','a')
  }
  const env={user,calls,storage,disk}
  const wxMock={env:{USER_DATA_PATH:'/mock'},getStorageSync:k=>storage.get(k),setStorageSync:(k,v)=>storage.set(k,v),
    getFileSystemManager:()=>({readFileSync:k=>disk.get(k),writeFileSync:(k,v)=>disk.set(k,v)}),
    cloud:{async callFunction({name,data}) {
      calls.push({name,data})
      if (name==='privateInventory') {
        assert.equal(data.action,'identity','archive must never commit inventory')
        return {result:{account:hash(env.user),legacyApproved:!!env.legacyApproved,privateVersion:2}}
      }
      assert.equal(name,'privateArchive')
      if (env.offline) throw Error('offline')
      const result=await cloud.call(env.user,data.action,JSON.parse(JSON.stringify(data)))
      if (env.intercept) await env.intercept(data,result)
      return {result:structuredClone(result)}
    }}}
  function launch() {
    global.wx=wxMock
    global.getApp=()=>({globalData:{cloudEnv:''}})
    for (const name of ['store','private-inventory']) delete require.cache[require.resolve('../miniprogram/lib/'+name)]
    const store=require('../miniprogram/lib/store')
    env.store=store
    return store
  }
  env.launch=launch
  env.bank=()=>JSON.parse(disk.get('/mock/'+prefix+'-'+storage.get(prefix+'-bank')+'.json'))
  launch()
  t.after(()=>{delete global.wx;delete global.getApp})
  return env
}

test('已有三种模式静默补传，克隆机重复补传不增杯，剔除设备标识和无法识别的过程数据',async t=>{
  const cloud=archive(),a=phone(t,cloud,legacy())
  a.store.resumeArchive()
  await a.store.initialRestore()
  assert.equal((await a.store.syncArchive()).pending,0)
  assert.equal(a.bank().beans[0].remaining_grams,45)
  assert.deepEqual(a.bank().externalRecords.brews,legacy().externalRecords.brews)
  const wire=JSON.stringify(a.calls)
  assert.doesNotMatch(wire,/private-device|private-event|curve_snapshot|samples|trace_refs|brewer_id/)
  const rows=async()=>{let after=0,all=[]
    for (;;) {
      const p=await cloud.call('alice','list',{after})
      all=all.concat(p.rows)
      if (!p.more) return all
      after=p.after
    }
  }
  const first=await rows()
  assert.equal(first.filter(r=>r.table==='feedback_versions').length,3)
  assert.equal(first.filter(r=>r.table==='bean_versions')[0].value.source,'legacy')
  const cloned=phone(t,cloud,legacy())
  assert.equal((await cloned.store.syncArchive()).conflicts,0)
  assert.deepEqual(await rows(),first)
  const fresh=phone(t,cloud)
  fresh.store.resumeArchive()
  const result=await fresh.store.state()
  assert.equal(result.brews.length,3)
  assert.ok(result.brews.every(b=>b.observations.curve_local_only && !b.selection_id))
  assert.equal(result.feedback[0].score,6.5)
  assert.equal(result.experiences.length,3)
  assert.equal(result.grinders[0].recipe_prompt,'水洗五段')
  assert.equal(result.preferences[0].bypass_ml,10)
  assert.equal(result.drippers[0].name,'滤杯')
  assert.equal(result.recipes.find(r=>r.mode==='external').grinder.setting,'5.0')
  assert.equal(result.beans.length,0)
  assert.ok(!fresh.calls.some(c=>c.data.action==='commit'))
  assert.deepEqual(await rows(),first)
  const bob=phone(t,cloud,null,'bob')
  await bob.store.syncArchive()
  assert.deepEqual((await bob.store.state()).brews,[])
  await assert.rejects(bob.store.savePlanVersion({id:'wrong'},account),/账号/)
  await assert.rejects(phone(t,cloud,legacy(),'bob').store.syncArchive(),/归属/)
})

test('离线改评后重启，回执丢失再传，保留旧评分和新原文，只结算一次',async t=>{
  const cloud=archive(),a=phone(t,cloud,legacy())
  const update={person_id:1,brew_id:'cup-c40',expected_revision:0,concentration:'just',verdict:'good',defects:[],defect_detail:{},note:'回甘'}
  await a.store.saveFeedback({...update,drainage:'clear',cooling:'better'})
  a.offline=true
  await assert.rejects(a.store.syncArchive(),/连不上/)
  assert.ok((await a.store.archiveStatus()).pending>0)
  a.offline=false
  a.intercept=async data=>{
    if (data.action==='commit') {a.intercept=null;throw Error('network')}
  }
  await assert.rejects(a.launch().syncArchive(),/连不上/)
  const done=await a.launch().syncArchive()
  assert.deepEqual([done.pending,done.conflicts],[0,0])
  await a.store.saveFeedback({...update,expected_revision:1,note:'花香'})
  await a.store.syncArchive()
  const clear={...update,expected_revision:2,note:'复核',drainage:'',cooling:''}
  await a.store.saveFeedback(clear)
  assert.equal((await a.store.saveFeedback(clear)).revision,3)
  await a.store.syncArchive()
  const rows=(await cloud.call('alice','list',{brewId:'cup-c40'})).rows
  const versions=rows.filter(r=>r.table==='feedback_versions').map(r=>r.value.snapshot)
  assert.deepEqual(versions.map(v=>v.note||v.text),['旧原文','回甘','花香','复核'])
  assert.deepEqual(versions.slice(1).map(v=>[v.drainage,v.cooling]),[['clear','better'],['clear','better'],['','']])
  assert.equal(versions[0].score,6.5)
  assert.equal(a.bank().beans[0].remaining_grams,45)
})

test('上传期间写入新偏好不会被旧回执清除，双端改同一偏好需核对',async t=>{
  const cloud=archive(),a=phone(t,cloud,legacy())
  a.intercept=async data=>{
    if (data.action==='commit') {
      a.intercept=null
      await a.store.savePreference({person_id:1,name:'新名字'})
    }
  }
  await a.store.syncArchive()
  const b=phone(t,cloud)
  await b.store.syncArchive()
  assert.equal((await b.store.state()).people[0].name,'新名字')
  await b.store.savePreference({person_id:1,name:'乙'})
  await a.launch().savePreference({person_id:1,name:'丙'})
  await a.store.syncArchive()
  const {conflictRows}=await b.launch().syncArchive()
  const c=conflictRows[0]
  assert.deepEqual([c.local.name,c.cloud.name],['乙','丙'])
  await b.store.resolveArchive({...c,choice:'cloud'})
  assert.equal((await b.store.state()).people[0].name,'丙')
  assert.equal(b.bank().archiveBackups[0].value.name,'乙')
})

test('更早的 v1 账本只迁移已核实的同账号，保留原文件，无需人工导入',async t=>{
  const raw=JSON.stringify(legacy())
  for (const [user,approved,count] of [['alice',true,3],['alice',false,0],['bob',true,0]]) {
    const cloud=archive(),old=phone(t,cloud,null,user)
    old.legacyApproved=approved
    old.storage.set('coffee-workbench-local-bank-v1','a')
    old.disk.set('/mock/coffee-workbench-a.json',raw)
    old.store.resumeArchive()
    await old.store.initialRestore()
    // No manual sync button. Let the automatic in-memory upload finish.
    await new Promise(resolve=>setImmediate(resolve))
    const result=await old.store.archiveStatus()
    assert.ok(result.syncedAt)
    assert.equal(result.pending,0)
    assert.equal(old.disk.get('/mock/coffee-workbench-a.json'),raw)
    const fresh=phone(t,cloud,null,user)
    await fresh.store.syncArchive()
    assert.equal((await fresh.store.state()).brews.length,count)
    if (!count) assert.ok(!old.calls.some(c=>c.data.action==='commit'))
  }
})

test('制作台三次拟方、一次采用和两次品评经临时账本恢复，失败原文可回查',async t=>{
  const cloud=archive(),v=legacy()
  v.beans=[{...bean,process:'水洗',ag_color:90,ag_estimated:true}]
  v.orders=[]; v.recipes=[]; v.brews=[]; v.feedback=[]; v.experiences=[]
  delete v.c40Records
  delete v.externalRecords
  v.preferences[0].target_ratio=16
  v.preferences[0].bypass_ml=0
  const a=phone(t,cloud,v)
  const s=a.store
  await s.saveBean({id:bean.id,ag_source:'label',ag_color:94,ag_basis:'袋标粉色',brew_notes:'本批首冲'})
  const order=await s.createOrder({request_id:'make',bean_id:bean.id,mode:'xbloom',person_id:1})
  let studio
  global.Page=def=>{studio=def}
  for (const name of ['lib/planning','pages/studio/index']) delete require.cache[require.resolve('../miniprogram/'+name)]
  require('../miniprogram/pages/studio/index')
  delete global.Page
  const page={...studio,data:structuredClone(studio.data),snapshot:await s.state(),
    setData(data){Object.assign(this.data,data)},async autoConnect(){}}
  t.mock.method(require('../miniprogram/lib/published-knowledge'),'forPlanning',async()=>({release:'v1.9.9',revision:8,content:'离线模拟'}))
  page.selectOrderId(order.id)
  page.setFilter({detail:{value:'漂白滤纸'}})
  await page.generate()
  assert.equal(page.data.phase,'review',page.data.error)
  const first=page.data.draft
  assert.equal(first.payload.recipe.pours.length,4)
  page.setNote({detail:{value:'我要5段'}})
  page.setData({useAI:true})
  wx.getStorageInfoSync=()=>({keys:['brewflow-personal-deepseek-v1']})
  wx.getStorage=opts=>opts.success({data:'fictional-key'})
  let invalid=true
  wx.request=opts=>{
    const response=JSON.parse(require('./model-fixture.cjs')(opts.data.messages[0].content))
    if (invalid) response.payload=first.payload
    opts.success({statusCode:200,data:{model:'offline',choices:[{finish_reason:'stop',message:{content:JSON.stringify(response)}}]}})
  }
  await page.generate()
  assert.match(page.data.error,/4段/)
  invalid=false
  await page.generate()
  assert.equal(page.data.error,'')
  await page.accept()
  assert.equal(page.data.phase,'prepare',page.data.error)
  const cup=await s.beginBrew({request_id:'cup',selection_id:page.selection.id,order_id:order.id,
    recipe_id:page.recipe.id,bean_id:bean.id,mode:'xbloom'})
  await s.finishBrew({id:cup.id,status:'completed',consumption_g:15,observations:{filter:page.data.filter}})
  const taste={verdict:'bad',defects:['thin','bitter'],defect_detail:{thin:'finish',bitter:'cool'},drainage:'slow',cooling:'worse'}
  for (const [index,note] of ['初评','复评'].entries()) {
    await s.saveFeedback({person_id:1,brew_id:cup.id,expected_revision:index,concentration:'just',...taste,note})
  }
  assert.equal((await s.syncArchive()).pending,0)
  assert.equal(a.bank().beans[0].remaining_grams,30)
  assert.doesNotMatch(JSON.stringify(a.calls),/fictional-key/)
  const b=phone(t,cloud).store
  await b.syncArchive()
  const state=await b.state()
  assert.deepEqual([state.brews.length,state.recipes.length,state.feedback[0].note],[1,1,'复评'])
  assert.equal(state.brews[0].observations.filter,'漂白滤纸')
  for (const [key,value] of Object.entries(taste)) assert.deepEqual(state.feedback[0][key],value)
  const rows=(await b.archivePage({orderId:order.id})).rows
  const versions=rows.filter(r=>r.table==='plan_versions')
  assert.deepEqual(versions.map(r=>r.value.status),['succeeded','failed','succeeded'])
  const selected=rows.find(r=>r.id===state.brews[0].selection_id)
  assert.equal(selected.value.version_id,versions[2].id)
  const failed=(await b.archiveDetail({table:'plan_versions',id:versions[1].id})).value
  assert.deepEqual([failed.knowledge.release,failed.knowledge.revision],['v2.0.1',0])
  assert.equal(failed.input.filter,'漂白滤纸')
  const snapshot=(await b.archiveDetail({table:'bean_versions',id:failed.input.bean_version_id})).value.snapshot
  assert.deepEqual(failed.input.bean,snapshot)
  assert.deepEqual([snapshot.ag_source,snapshot.ag_estimated,snapshot.ag_basis,snapshot.brew_notes],['label',false,'袋标粉色','本批首冲'])
  assert.equal(JSON.parse(failed.raw_reply).payload.recipe.pours.length,4)
  assert.equal(state.recipes[0].payload.recipe.pours.length,5)
  const reviews=(await b.archivePage({brewId:cup.id})).rows.filter(r=>r.table==='feedback_versions')
  assert.deepEqual(reviews.map(r=>r.value.snapshot.note),['初评','复评'])
  assert.ok(reviews.every(r=>r.value.snapshot.drainage==='slow' && r.value.snapshot.cooling==='worse'))
  assert.equal((await cloud.call('bob','detail',{table:'bean_versions',id:failed.input.bean_version_id})).ok,false)
  assert.equal((await cloud.call('bob','detail',{table:'feedback',id:state.feedback[0].id})).ok,false)
})

test('拟方等待回执丢失后重启仍能封存实际结果，选版与新杯关联，补传历史不再扣豆',async t=>{
  const cloud=archive(),a=phone(t,cloud,legacy())
  let s=a.store
  await s.syncArchive()
  const order=await s.createOrder({request_id:'o-new',bean_id:bean.id,mode:'xbloom',person_id:1})
  const plan={id:'v',order_id:order.id,order_revision:0,bean_id:bean.id,person_id:1,origin:'ai',created_at:'2026-12-20',status:'pending',input:{bean}}
  await s.savePlanVersion(plan,account)
  a.intercept=async data=>{
    if (data.action==='commit') {a.intercept=null;throw Error('network')}
  }
  await assert.rejects(s.syncArchive(),/连不上/)
  s=a.launch()
  await s.savePlanVersion({...plan,status:'succeeded',raw_reply:'{"water":240}',draft:{payload}},account)
  const recipe=await s.saveRecipe({request_id:'r-new',mode:'xbloom',title:'模拟',bean_id:bean.id,payload})
  await s.savePlanSelection({id:'select',order_id:order.id,order_revision:0,version_id:'v',recipe_id:recipe.id,bean_id:bean.id},account)
  const cup=await s.beginBrew({request_id:'c-new',selection_id:'select',order_id:order.id,recipe_id:recipe.id,bean_id:bean.id,mode:'xbloom'})
  await s.finishBrew({id:cup.id,status:'completed',consumption_g:15})
  const synced=await s.syncArchive()
  assert.deepEqual([synced.pending,synced.conflicts],[0,0])
  assert.deepEqual(a.bank().plan_versions,[])
  const saved=(await s.archiveDetail({table:'plan_versions',id:'v'})).value
  assert.equal(saved.raw_reply,'{"water":240}')
  assert.ok(saved.input.bean_version_id)
  const fresh=phone(t,cloud)
  await fresh.store.syncArchive()
  const restored=await fresh.store.brewDetail({id:cup.id})
  assert.equal(restored.selection_id,'select')
  assert.equal(restored.consumption_g,15)
  assert.equal((await fresh.store.state()).orders.find(o=>o.id===order.id).status,'completed')
  assert.equal(a.bank().beans[0].remaining_grams,30)
  assert.ok(!fresh.calls.some(c=>c.data.action==='commit'))
})

test('恢复后缺少原机曲线，负面反馈不能直接触发自动换骨架',()=>{
  const history=planningHistory(bean.id,1,legacy())
  const brew={...history.brews[0],observations:{curve_local_only:true}}
  const cup={brew,recipe:{...history.recipes[0],skeleton:'①'},feedback:{...history.feedback[0],verdict:'bad',
    concentration:'just',defects:['thin'],defect_detail:{thin:'all'}}}
  const route=feedbackDecision({bean,person_id:1,mode:'xbloom',cups:[cup]})
  assert.equal(route.reason_code,'curve_on_original_device')
  assert.equal(route.action,'keep')
})

test('拟方原文和嵌套引用不夹带设备数据、密钥和请求头',()=>{
  const row=archiveValue('plan_versions',{id:'v',input:{bean:{id:'b',deviceId:'secret1'},api_key:'secret2'},
    draft:{evidence:[{source:'brew:c',excerpt:'secret3'},{source:'x',excerpt:JSON.stringify({text:'{"events":"secret4"}'})}],
      curve_snapshot:{flags:['secret5']},message:{authorization:'secret6'}},raw_reply:'sk-abcdefgh1234'})
  assert.doesNotMatch(JSON.stringify(row),/secret|abcdefgh/)
  assert.deepEqual(archiveValue('plan_versions',row),row)
})

test('旧版保留新字段但新增杯次并原地改分，再升级仍能补到两类变动',async t=>{
  const cloud=archive(),a=phone(t,cloud,legacy())
  await a.store.syncArchive()
  const rolledBack=a.bank()
  rolledBack.feedback[0].score=8
  rolledBack.brews.push({...rolledBack.brews[0],id:'old-extra'})
  const old=phone(t,cloud,rolledBack)
  old.store.resumeArchive()
  await old.store.initialRestore()
  await old.store.syncArchive()
  const fresh=phone(t,cloud)
  await fresh.store.syncArchive()
  const state=await fresh.store.state()
  assert.equal(state.brews.length,4)
  assert.equal(state.feedback.find(f=>f.brew_id==='cup-xbloom').score,8)
  const versions=(await fresh.store.archivePage({brewId:'cup-xbloom'})).rows.filter(r=>r.table==='feedback_versions')
  assert.deepEqual(versions.map(v=>v.value.snapshot.score),[6.5,8])
})

test('恢复中断重进续收，未结算杯次只能原机核对，随后恢复真实结果',async t=>{
  const cloud=archive(),data=legacy()
  Object.assign(data.brews[0],{status:'needs_review',consumption_g:null,observations:{machine_completion:'unconfirmed'}})
  data.orders[0].status='needs_review'
  for (let i=0;i<22;i++) data.experiences.push({id:'extra-'+i,bean_id:bean.id,brew_id:'cup-xbloom',text:'模拟经验'})
  const a=phone(t,cloud,data)
  await a.store.syncArchive()
  const b=phone(t,cloud)
  b.intercept=async req=>{if(req.action==='list' && req.after>0) throw Error('network')}
  await assert.rejects(b.store.syncArchive(),/连不上/)
  assert.equal(b.bank().archiveSync.restoring,true)
  b.intercept=null
  b.launch().resumeArchive()
  const restored=await b.store.state()
  assert.equal(restored.experiences.length,25)
  assert.equal(b.bank().archiveSync.restoring,false)
  const settle={id:'cup-xbloom',status:'completed',consumption_g:15}
  await assert.rejects(b.store.finishBrew(settle),/原设备/)
  await a.launch().finishBrew(settle)
  await a.store.syncArchive()
  await b.launch().syncArchive()
  const cup=await b.store.brewDetail({id:settle.id})
  assert.equal(cup.status,'completed')
  assert.equal(cup.restored_unsettled,undefined)
  assert.equal(a.bank().beans[0].remaining_grams,30)
})

test('原评分的唯一副本可能在旧方中，仅保留能辨认归属的原文',()=>{
  const excerpt=JSON.stringify({id:'c-p1',text:'修改前',score:8,curve_snapshot:{flags:[]}})
  const value=archiveValue('recipes',{id:'recipe',evidence:[
    {source:'feedback:c-p1',excerpt},{source:'feedback:c-p2',excerpt}]})
  assert.deepEqual(JSON.parse(value.evidence[0].excerpt),{id:'c-p1',text:'修改前',score:8})
  assert.doesNotMatch(value.evidence[1].excerpt,/修改前/)
  assert.deepEqual(archiveValue('recipes',value),value)
})

test('旧机补传时首块前断网，换机可辨认待传内容，空副本不遮住后来传齐的曲线',async t=>{
  const data=legacy(),cloud=archive(),cup=data.externalRecords.brews[0]
  const samples=[{elapsedS:0,cupG:1}]
  cup.observations={events:[{type:'status',at:1}],packets:[{at:1,code:40521,rawHex:'580207499e10000000c1deadbeefca80'}]}
  const a=phone(t,cloud,data)
  const key='coffee-trace-'+cup.id+'-samples'
  a.storage.set(key,'a')
  a.disk.set('/mock/'+key+'-a.json',JSON.stringify(samples))
  const call=cloud.call
  cloud.call=(user,action,args)=>{
    if (action==='putTrace') throw Error('offline')
    return call(user,action,args)
  }
  await assert.rejects(a.store.syncArchive(),/连不上/)
  cloud.call=call
  const b=phone(t,cloud)
  await b.store.syncArchive()
  const query={brewId:cup.id}
  assert.deepEqual(await b.store.archiveTrace(query),{samples:[],events:[],packets:[],pending:true})
  assert.match((await b.store.brewDetail({id:cup.id})).observations.trace_error,/仍在同步/)
  assert.equal((await b.store.archiveTrace({brewId:'cup-c40'})).pending,false)
  const empty=legacy()
  empty.externalRecords.brews[0].observations={samples:[],events:[]}
  const c=phone(t,cloud,empty)
  assert.equal((await c.store.syncArchive()).conflicts,0)
  assert.equal((await c.store.archiveTrace(query)).pending,true)
  assert.equal((await a.launch().syncArchive()).pending,0)
  const trace=await c.launch().archiveTrace(query)
  assert.deepEqual(trace,{samples,events:cup.observations.events,packets:[],pending:false})
  assert.deepEqual((await c.store.brewDetail({id:cup.id})).observations.samples,samples)
})

test('旧机分文件曲线和内嵌事件按杯补传，换机按需读取，不把序列号或 Key 带出设备',async t=>{
  const data=legacy(),cloud=archive()
  const cup=data.externalRecords.brews[0]
  const infoFrame='580207499e10000000c1deadbeefca80'
  const snapshot={duration_s:3,peak_flow_g_s:1,tail_flow_g_s:null,missing_intervals:0,stage_splits:0,flags:['device_event']}
  cup.observations={
    curve_snapshot:{...snapshot,apiKey:'old-secret'},
    events:[{at:1,type:'diagnostic',code:40521,status:'water_low',rawHex:infoFrame,deviceId:'private-device'},
      {at:2,type:'error',message:'Bearer old-secret',headers:{apiKey:'old-secret'}}]
  }
  const a=phone(t,cloud,data)
  a.storage.set('brewflow-personal-deepseek-v1','old-secret')
  const samples=[{elapsedS:0,cupG:0,stage:1},{elapsedS:1,cupG:1,stage:1}]
  const key='coffee-trace-'+cup.id+'-samples'
  a.storage.set(key,'b')
  a.disk.set('/mock/'+key+'-b.json',JSON.stringify(samples.map(s=>({...s,token:'old-secret'}))))
  a.store.resumeArchive()
  await a.store.initialRestore()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal((await a.store.archiveStatus()).pending,0)
  assert.equal(a.calls.filter(c=>c.data.action==='putTrace').length,2)
  assert.doesNotMatch(JSON.stringify(a.calls),/deadbeef|old-secret|private-device|apiKey/)
  assert.equal(a.storage.get('brewflow-personal-deepseek-v1'),'old-secret')
  assert.equal(a.bank().externalRecords.brews[0].observations.events[0].rawHex,infoFrame)
  const b=phone(t,cloud)
  await b.store.syncArchive()
  const state=await b.store.state()
  const obs=state.brews.find(row=>row.id===cup.id).observations
  assert.deepEqual(obs.curve_snapshot,snapshot)
  assert.equal(obs.curve_local_only,undefined)
  assert.ok(!b.calls.some(c=>c.data.action==='trace' || c.data.action==='putTrace'))
  const detail=await b.store.brewDetail({id:cup.id})
  assert.deepEqual(detail.observations.samples,samples)
  assert.equal(detail.observations.events[0].status,'water_low')
  assert.equal(detail.observations.events[0].rawHex,undefined)
  assert.deepEqual((await b.store.archiveTrace({brewId:cup.id})).packets,[])
  b.offline=true
  const offline=await b.store.brewDetail({id:cup.id})
  assert.match(offline.observations.trace_error,/联网/)
  assert.equal(offline.consumption_g,15)
})

test('正式开杯写入三种过程文件，报文回执丢失后按块续传，旧库存不重扣',async t=>{
  const cloud=archive(),a=phone(t,cloud,legacy())
  const s=a.store
  await s.syncArchive()
  const order=await s.createOrder({request_id:'with-trace',bean_id:bean.id,mode:'xbloom',person_id:1})
  const cup=await s.beginBrew({request_id:'traced',order_id:order.id,recipe_id:'r-xbloom',bean_id:bean.id,mode:'xbloom'})
  const packets=Array.from({length:453},(_,i)=>({at:10000+i*20,code:40523,rawHex:'5802074b9e10000000c100401c45131d'}))
  const samples=[{elapsedS:0,cupG:0},{elapsedS:1,cupG:1}]
  const events=[{at:1,type:'diagnostic',status:'water_low',code:40522,rawHex:'5802074a9e10000000c1000000000000'}]
  const observations={samples,events,packets,curve_snapshot:{flags:[],duration_s:1}}
  await s.finishBrew({id:cup.id,status:'completed',consumption_g:15,observations})
  assert.ok(!JSON.stringify(a.bank()).includes(packets[0].rawHex))
  assert.deepEqual((await s.brewDetail({id:cup.id})).observations.packets,packets)
  let afterSamples
  a.intercept=async data=>{
    if (data.action==='putTrace' && data.stream==='samples') {
      afterSamples=await cloud.call('alice','trace',{brewId:cup.id})
    }
    if (data.action==='putTrace' && data.stream==='packets' && data.index===1) {
      a.intercept=null
      throw Error('lost ack')
    }
  }
  await assert.rejects(s.syncArchive(),/连不上/)
  assert.equal(afterSamples.pending,true)
  assert.deepEqual(afterSamples.streams,{samples:1})
  assert.equal((await s.archiveStatus()).pending,1)
  const part=await s.archiveTrace({brewId:cup.id})
  assert.ok(part.pending)
  assert.deepEqual(part.samples,samples)
  assert.deepEqual(part.packets,[])
  assert.equal((await a.launch().syncArchive()).pending,0)
  assert.deepEqual(a.calls.filter(c=>c.data.action==='putTrace' && c.data.stream==='packets').map(c=>c.data.index),[0,1,1,2])
  assert.equal(a.bank().beans[0].remaining_grams,30)
  const b=phone(t,cloud)
  await b.store.syncArchive()
  const detail=await b.store.brewDetail({id:cup.id})
  assert.deepEqual(detail.observations.events,events)
  assert.deepEqual(detail.observations.samples,samples)
  assert.equal(detail.observations.packets,undefined)
  assert.ok(!b.calls.some(c=>c.data.stream==='packets'))
  assert.deepEqual(await b.store.archiveTrace({brewId:cup.id}),{packets,samples,events,pending:false})
  await b.store.syncArchive()
  assert.ok(!b.calls.some(c=>['commit','putTrace'].includes(c.data.action)))
})

test('单条档案超限只留在本机，恰好 256 KiB 的配方和其他杯曲线仍能同步',async t=>{
  const data=legacy(),cloud=archive()
  const recipe={...data.recipes[0],id:'limit',evidence:[{excerpt:'豆🌱a'.repeat(32000)}]}
  const padding=256*1024-Buffer.byteLength(JSON.stringify(recipe))
  recipe.evidence[0].excerpt+='x'.repeat(padding)
  const large={...recipe,id:'limit1'}
  data.recipes.unshift(large,recipe)
  const cup=data.externalRecords.brews[0]
  const samples=[{elapsedS:1,cupG:2}]
  cup.observations.samples=samples
  const a=phone(t,cloud,data)
  await assert.rejects(a.store.syncArchive(),/256/)
  const status=await a.store.archiveStatus()
  assert.equal(status.pending,1)
  assert.match(status.error,/256 KiB/)
  assert.deepEqual(a.bank().recipes[0],large)
  assert.ok(!a.calls.some(c=>c.data.changes?.some(change=>change.id===large.id)))
  const detail=await a.store.archiveDetail({table:'recipes',id:recipe.id})
  assert.deepEqual(detail.value,recipe)
  assert.deepEqual((await a.store.archiveTrace({brewId:cup.id})).samples,samples)
})
