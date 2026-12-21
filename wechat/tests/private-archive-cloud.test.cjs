// Offline simulation only. All accounts and records in this file are fictional.
const test = require('node:test')
const assert = require('node:assert/strict')
const {archive,hash} = require('./archive-fixture.cjs')

const change = (table,value,expected=0) => ({table,id:value.id,value,expected})
const draft = {id:'v1',order_id:'o1',order_revision:0,bean_id:'b1',person_id:1,parent_version_id:null,
  origin:'ai',status:'pending',created_at:'2026-11-01T00:00:00Z',input:{bean:{id:'b1',name:'虚构豆'},goal:'花香'}}

test('runtime identity is mandatory and an editor cannot access even shared archives',async()=>{
  const {call,context} = archive()
  assert.equal((await call('alice','status')).sharing,false)
  assert.equal((await call('alice','status',{expectedAccount:hash('bob')})).ok,false)
  assert.equal((await call('alice','share',{enabled:true})).sharing,true)
  assert.equal((await call('editor','users',{canReview:true})).ok,false)
  assert.equal((await call('editor','list',{target:hash('alice')})).ok,false)
  assert.equal((await call('seven','share',{target:hash('alice'),enabled:false})).ok,false)
  assert.equal((await call('seven','commit',{target:hash('alice'),changes:[change('orders',{id:'o'})]})).ok,false)
  context.SOURCE='http'
  assert.equal((await call('alice','list')).ok,false)
  context.SOURCE='wx_devtools'
  context.APPID='another-app'
  assert.equal((await call('alice','status')).ok,false)
})

test('authorized access is logged by scope and withdrawal blocks the next page and detail',async()=>{
  const {call,save,audits} = archive()
  await save(change('plan_versions',draft))
  const target = hash('alice'), query = {target,table:'plan_versions',id:'v1'}
  assert.deepEqual((await call('seven','users')).users,[])
  assert.equal((await call('seven','detail',query)).ok,false)
  await call('alice','share',{enabled:true})
  assert.deepEqual((await call('seven','users')).users.map(u=>u.account),[target])
  const page = await call('seven','list',{target})
  assert.equal(page.rows[0].value.input.bean.name,'虚构豆')
  assert.equal(page.rows[0].value.input.goal,undefined)
  assert.deepEqual((await call('seven','detail',query)).value,draft)
  assert.deepEqual(audits.map(a=>a.action),['users','users','list','detail'])
  assert.ok(audits.every(a=>a.actor === hash('seven') && a.accessedAt))
  assert.equal(audits[3].access.id,'v1')
  assert.ok(!JSON.stringify(audits).includes('花香'))
  await call('alice','share',{enabled:false})
  assert.equal((await call('seven','list',{target,after:page.after})).ok,false)
  assert.equal((await call('seven','detail',query)).ok,false)
  assert.deepEqual((await call('seven','users')).users,[])
  assert.deepEqual((await call('alice','list')).rows,page.rows)
})

test('a submitted plan can finish once, preserving its links and full text only in detail',async()=>{
  const {call,save} = archive()
  const plan = (data,expected) => change('plan_versions',{...draft,...data},expected)
  const failure = {status:'failed',failure_stage:'validation',raw_reply:'{"stages":4}'}
  assert.equal((await save(plan({}))).results[0].revision,1)
  assert.equal((await save(plan({...failure,order_id:'other'},1))).results[0].conflict,true)
  assert.equal((await save(plan(failure,1))).results[0].revision,2)
  assert.equal((await save(plan(failure,1))).results[0].revision,2)
  const conflict = (await save(plan({status:'succeeded'},2))).results[0]
  assert.equal(conflict.conflict,true)
  assert.equal(conflict.cloudOnly,true)
  assert.equal(conflict.value.raw_reply,failure.raw_reply)
  const page = await call('alice','list',{after:1})
  assert.equal(page.rows[0].value.raw_reply,undefined)
  assert.equal(page.rows[0].value.failure_stage,'validation')
  assert.equal((await call('alice','detail',{table:'plan_versions',id:'v1'})).value.raw_reply,failure.raw_reply)
  assert.equal((await call('bob','detail',{table:'plan_versions',id:'v1'})).ok,false)
})

test('one cursor covers all tables, with per-row conflicts and independent accounts',async()=>{
  const {call,save} = archive()
  const entries = Array.from({length:21},(_,i)=>change(i%2?'orders':'preferences',{id:String(i)}))
  assert.equal((await save(...entries)).ok,false)
  for (let i=0;i<21;i+=10) await save(...entries.slice(i,i+10))
  const first = await call('alice','list')
  assert.equal(first.after,20)
  assert.equal(first.more,true)
  const newest = await call('alice','list',{newest:true})
  assert.equal(newest.after,2)
  assert.equal((await call('alice','list',{newest:true,after:newest.after})).after,1)
  const next = change('preferences',{id:'0',name:'甲'},1)
  const result = await save(next,change('orders',{id:'1',status:'cancelled'}))
  assert.equal(result.results[0].revision,22)
  assert.equal(result.results[1].conflict,true)
  assert.equal(result.results[1].cloudOnly,false)
  assert.deepEqual(result.results[1].value,{id:'1'})
  const last = await call('alice','list',{after:first.after})
  assert.deepEqual(last.rows.map(row=>row.revision),[21,22])
  assert.equal(last.more,false)
  assert.equal((await call('bob','commit',{changes:[entries[0]]})).results[0].revision,1)
  assert.equal((await call('bob','list')).rows.length,1)
})

test('one order, bean or cup can be opened independently and restore skips large historical bodies',async()=>{
  const {save,call} = archive()
  await save(change('orders',{id:'o1',bean_id:'b1',brew_id:'c1'}),change('orders',{id:'o2'}),
    change('plan_selections',{id:'s',order_id:'o1',version_id:'v1',recipe_id:'r'}),
    change('external_brews',{id:'c1',order_id:'o1'}),change('external_feedback',{id:'f1',brew_id:'c1'}),
    change('feedback_versions',{id:'f-1',feedback_id:'f1',brew_id:'c1',snapshot:{id:'f1',score:8}}),
    change('bean_versions',{id:'b-1',bean_id:'b1',snapshot:{id:'b1'}}),change('plan_versions',draft))
  const ids = async args => (await call('alice','list',args)).rows.map(row=>row.id)
  assert.deepEqual(await ids({kind:'orders',newest:true}),['o2','o1'])
  assert.deepEqual(await ids({kind:'orders',beanId:'b1'}),['o1'])
  assert.deepEqual(await ids({kind:'beans'}),['b-1'])
  assert.deepEqual(await ids({orderId:'o1'}),['o1','s','c1','v1'])
  assert.deepEqual(await ids({beanId:'b1'}),['b-1'])
  assert.deepEqual(await ids({brewId:'c1'}),['f1','f-1'])
  assert.deepEqual(await ids({restore:true}),['o1','o2','s','c1','f1'])
  assert.equal((await call('alice','list',{restore:true,after:5})).after,8)
  assert.equal((await call('alice','list',{orderId:'o1',beanId:'b1'})).ok,false)
  await call('alice','share',{enabled:true})
  assert.equal((await call('seven','list',{target:hash('alice'),restore:true})).ok,false)
  await save(change('external_recipes',{id:'r',bean_id:'b1'}))
  const recipe = await call('seven','detail',{table:'recipes',id:'r',target:hash('alice')})
  assert.equal(recipe.table,'external_recipes')
})

test('snapshots and settled cups resist replacement, duplicate migration does not alter provenance',async()=>{
  const {save,call} = archive()
  const bean = {id:'b-1',bean_id:'b',source:'original',snapshot:{id:'b',name:'模拟豆'}}
  const feedback = {id:'f-1',feedback_id:'f',snapshot:{id:'f',score:8}}
  const cup = {id:'c',status:'completed',consumption_g:null}
  await save(change('bean_versions',bean),change('feedback_versions',feedback),change('c40_brews',cup))
  const {results} = await save(change('bean_versions',{...bean,source:'migration'}),
    change('feedback_versions',{...feedback,snapshot:{id:'f',score:9}},2),
    change('c40_brews',{...cup,consumption_g:15},3))
  assert.deepEqual(results.map(r=>r.revision),[1,2,4])
  assert.equal(results[0].conflict,undefined)
  assert.equal(results[1].conflict,true)
  assert.equal(results[1].cloudOnly,true)
  assert.equal((await call('alice','list')).rows[0].value.source,'original')
  assert.equal((await save(change('c40_brews',{...cup,consumption_g:30},4))).results[0].cloudOnly,true)
})

test('旧机可补记已知耗豆和保留滤纸，缺失新字段的改评不能抹掉排水、冷却',async()=>{
  const {save,call} = archive()
  const cup={id:'c',status:'completed',consumption_g:null}
  const feedback={id:'c-p1',brew_id:'c',person_id:1,note:'初评'}
  await save(change('external_brews',{...cup,observations:{filter:'漂白滤纸'}}),
    change('external_feedback',{...feedback,drainage:'slow',cooling:'worse'}))
  const full = change('external_brews',{...cup,consumption_g:15},1)
  const {results}=await save(full,change('external_feedback',{...feedback,note:'旧机改评'},2))
  assert.equal(results[0].revision,3)
  assert.equal(results[1].cloudOnly,true)
  assert.equal((await save(full)).results[0].revision,3)
  const detail=async(table,id)=>(await call('alice','detail',{table,id})).value
  assert.equal((await detail('external_brews','c')).observations.filter,'漂白滤纸')
  assert.equal((await detail('external_feedback','c-p1')).cooling,'worse')
})

test('invalid changes and embedded private data are rejected before the batch is written',async()=>{
  const {save,call} = archive()
  for (const invalid of [
    change('beans',{id:'b1'}),change('account',{id:'alice'}),change('orders',{id:'__proto__'}),
    change('external_brews',{id:'cup',observations:{samples:[1,2]}}),
    change('plan_versions',{...draft,raw_reply:'{"apiKey":"fictional"}'}),
    change('plan_versions',{...draft,draft:{evidence:[{device_id:'fictional'}]}}),
    change('plan_versions',{...draft,input:{bean:{id:'b',headers:{}}}})
  ]) {
    assert.equal((await save(change('orders',{id:'o'}),invalid)).ok,false)
  }
  assert.deepEqual((await call('alice','list')).rows,[])
})

test('trace chunks require the owner’s cup, are immutable and appear only when their stream is complete',async()=>{
  const {call,save,audits} = archive()
  const brewId = 'cup'
  const first = {brewId,stream:'samples',index:0,total:2,points:[{elapsedS:0,cupG:0}]}
  const last = {...first,index:1,points:[{elapsedS:1,waterMl:2}]}
  const upload = args=>call('alice','putTrace',args)
  const trace = args=>call('alice','trace',{brewId,...args})
  assert.equal((await upload(first)).ok,false)
  await save(change('brews',{id:brewId,status:'completed'}))
  assert.equal((await trace()).pending,false)
  assert.equal((await call('bob','putTrace',first)).ok,false)
  assert.deepEqual((await trace()).streams,{})
  assert.equal((await upload(last)).ok,false)
  assert.equal((await upload(first)).index,0)
  assert.equal((await upload(first)).index,0)
  assert.equal((await upload({...first,total:1})).ok,false)
  assert.equal((await upload({...first,points:last.points})).ok,false)
  assert.equal((await trace({stream:'samples',index:0})).ok,false)
  const event = {at:100,type:'status',status:'ended',reason:'program_end',message:'模拟结束',code:null}
  assert.equal((await upload({brewId,stream:'events',total:1,index:0,points:[event]})).index,0)
  const partial = await trace()
  assert.equal(partial.pending,true)
  assert.deepEqual(partial.streams,{events:1})
  assert.deepEqual((await trace({stream:'events',index:0})).points,[event])
  assert.equal((await upload(last)).index,1)
  assert.equal((await upload(first)).index,0)
  const complete = await trace()
  assert.equal(complete.pending,false)
  assert.deepEqual(complete.streams,{events:1,samples:2})
  assert.deepEqual((await trace({stream:'samples',index:0})).points,first.points)
  assert.equal((await trace({stream:'samples',index:2})).ok,false)
  assert.equal((await call('bob','trace',{brewId,stream:'samples',index:0})).ok,false)
  await call('bob','commit',{changes:[change('brews',{id:brewId,status:'completed'})]})
  assert.deepEqual((await call('bob','trace',{brewId})).streams,{})
  assert.deepEqual(audits,[])
  for (const args of [{},{newest:true,after:2},{restore:true}]) {
    const page = await call('alice','list',args)
    assert.deepEqual(page.rows.map(r=>r.table),['brews'])
    assert.equal(page.after,1)
  }
  assert.equal((await save(change('orders',{id:'next'}))).results[0].revision,2)
})

test('declared streams stay pending from commit, including across retries with an empty older cup',async()=>{
  const {call,save} = archive()
  const brewId='cup'
  const cup=change('c40_brews',{id:brewId,status:'completed'})
  const initial={...cup,traces:['samples','events']}
  const info=()=>call('alice','trace',{brewId})
  assert.equal((await save({...cup,traces:['device_id']})).ok,false)
  assert.equal((await save({...change('orders',{id:brewId}),traces:['events']})).ok,false)
  assert.equal((await save(initial)).results[0].revision,1)
  assert.equal((await info()).pending,true)
  assert.deepEqual((await info()).streams,{})
  const sample={brewId,stream:'samples',index:0,total:1,points:[{elapsedS:1,cupG:2}]}
  assert.equal((await call('alice','putTrace',sample)).ok,true)
  for (const retry of [cup,{...cup,traces:[]},initial]) {
    assert.equal((await save(retry)).results[0].revision,1)
    assert.equal((await info()).pending,true)
    assert.deepEqual((await info()).streams,{samples:1})
  }
  const event={brewId,stream:'events',index:0,total:1,points:[{at:1,type:'status'}]}
  assert.equal((await call('alice','putTrace',event)).ok,true)
  assert.equal((await info()).pending,false)
  assert.deepEqual((await info()).streams,{samples:1,events:1})
})

test('Seven must retain permission through packet reads, and the audit excludes raw bytes',async()=>{
  const {call,save,audits} = archive()
  const brewId = 'cup', target = hash('alice')
  const packet = {at:100,code:40522,rawHex:'5802074a9e10000000c1000000000000'}
  const part = {brewId,stream:'packets',index:0}
  const upload = {...part,total:1,points:[packet]}
  await save(change('external_brews',{id:brewId,status:'failed'}))
  assert.equal((await call('alice','putTrace',upload)).index,0)
  assert.equal((await call('seven','trace',{target,brewId})).ok,false)
  await call('alice','share',{enabled:true})
  assert.equal((await call('seven','putTrace',{target,...upload})).ok,false)
  assert.equal((await call('editor','trace',{target,...part})).ok,false)
  assert.deepEqual((await call('seven','trace',{target,brewId})).streams,{packets:1})
  assert.deepEqual((await call('seven','trace',{target,...part})).points,[packet])
  assert.deepEqual(audits.map(a=>a.access),[{target,brewId},{target,...part}])
  assert.ok(audits.every(a=>a.action === 'trace' && a.actor === hash('seven') && a.accessedAt))
  assert.ok(!JSON.stringify(audits).includes(packet.rawHex))
  await call('alice','share',{enabled:false})
  assert.equal((await call('seven','trace',{target,...part})).ok,false)
  assert.equal((await call('alice','detail',{table:'trace_part',id:brewId})).ok,false)
})

test('trace upload rejects secret fields, invalid frames and oversized batches before saving a part',async()=>{
  const {call,save} = archive()
  const brewId = 'cup'
  const sample = {elapsedS:1,cupG:1}
  const upload = {brewId,stream:'samples',index:0,total:1,points:[sample]}
  await save(change('c40_brews',{id:brewId}))
  for (const invalid of [
    {stream:'headers'},{total:0},{index:-1},{index:1},{points:[]},{points:Array(201).fill(sample)},
    {points:[{...sample,apiKey:'fictional'}]},
    {stream:'events',points:[{type:'error',message:'API_KEY=fictional'}]},
    {stream:'events',points:Array(200).fill({at:0,type:'status',message:'水'.repeat(250)})},
    {stream:'packets',points:[{at:100,code:40521,rawHex:'580207499e10000000c1000000000000'}]},
    {stream:'packets',points:[{at:100,code:40523,rawHex:'5802074a9e10000000c1000000000000'}]}
  ]) assert.equal((await call('alice','putTrace',{...upload,...invalid})).ok,false)
  assert.deepEqual((await call('alice','trace',{brewId})).streams,{})
  assert.equal((await call('alice','putTrace',{...upload,points:Array(200).fill(sample)})).index,0)
})
