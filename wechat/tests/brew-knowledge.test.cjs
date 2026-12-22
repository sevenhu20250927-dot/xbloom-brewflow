const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const {createRequire} = require('node:module')
const appId = require('../project.config.json').appid
const {baseline} = require('../miniprogram/lib/knowledge-edition')
const cloudContract = require('../cloudfunctions/plan/contract')

test('手机和云端使用相同的旁通与过粉水规则，坏 JSON 和不确定的参数不能成为草稿',()=>{
  const input={bean:{id:'fixture'},mode:'xbloom',dose:15,goal:'',person_id:1,recipes:[],brews:[],experiences:[],feedback:[]}
  for (const contract of [require('../miniprogram/lib/plan-contract'),cloudContract]) {
    const {messages,context}=contract.prepare(input)
    const example=JSON.parse(require('./model-fixture.cjs')(messages[0].content))
    const parse=(patch,recipe)=>contract.validate(JSON.stringify({...example,payload:{...example.payload,...patch,
      recipe:{...example.payload.recipe,...recipe}}}),context).payload
    const raw=JSON.stringify(example)
    const fence=String.fromCharCode(96).repeat(3)
    assert.deepEqual(contract.validate(fence+'json\n'+raw+'\n'+fence,context),contract.validate(raw,context))
    for (const bad of [raw.slice(0,-1),raw+'\n'+raw,'前言'+raw]) assert.throws(()=>contract.validate(bad,context),/JSON/)
    assert.equal(parse().recipe.grandWater,240)
    assert.equal(parse({bypassMl:0,bypassTempC:99}).bypassTempC,undefined)
    assert.throws(()=>parse({bypassMl:20}),/旁通水量/)
    const configured=contract.prepare({...input,preference:{person_id:1,target_ratio:16,bypass_ml:10}})
    const selected=JSON.parse(require('./model-fixture.cjs')(configured.messages[0].content))
    assert.equal(selected.payload.bypassMl,10)
    assert.equal(contract.validate(JSON.stringify(selected),configured.context).payload.bypassTempC,92)
    selected.payload.bypassTempC=98
    assert.equal(contract.validate(JSON.stringify(selected),configured.context).payload.bypassTempC,92)
    assert.throws(()=>parse({bypassTempC:92}),/水量/)
    assert.throws(()=>parse({bypassMl:-1}),/旁通水/)
    assert.throws(()=>parse({bypassMl:300}),/500/)
    assert.throws(()=>parse({}, {grandWater:200}),/240 ml/)
    assert.throws(()=>parse({}, {rpm:null}),/转速/)
    const stages=example.payload.recipe.pours
    assert.throws(()=>parse({}, {pours:[{...stages[0],temperature:96},...stages.slice(1)]}),/段水温/)
    assert.throws(()=>parse({}, {pours:[{...stages[0],volume:stages[0].volume+1},...stages.slice(1)]}),/粉水比|固件/)
  }
})

test('本人同豆反馈配对到实际采用配方；旧资料、草稿优先级和隐私隔离',()=>{
  const client = require('../miniprogram/lib/plan-contract')
  const bean = {id:'sim-pair',name:'虚构对照豆'}
  const payload = {...client.startingPayload(bean,15,225,80),bypassMl:10,bypassTempC:92}
  const brew = {id:'cup-a',bean_id:bean.id,recipe_id:'used',mode:'xbloom',status:'completed',
    person_id:2,created_at:'2026-01-02T09:00:00Z',observations:{note:'非拟方设备记录'}}
  const tasted = {id:'cup-a-p1',brew_id:brew.id,person_id:'1',score:8,text:'收尾很干净'}
  const input = {bean,mode:'xbloom',dose:15,goal:'',person_id:1,experiences:[],
    preference:{person_id:1,preference_text:'过粉 1:15 加旁通 10 ml'},
    brews:[{...brew,id:'old',created_at:1700000000000},brew],
    // Older clients projected away recipe.bean_id. The verified brew still identifies the recipe.
    recipes:[{id:'unused',bean_id:bean.id,mode:'xbloom',payload:client.startingPayload(bean,15,240,100)},
      {id:'used',mode:'xbloom',payload,rationale:['旧草稿中的私评']}],
    feedback:[{...tasted,id:'old-p1',brew_id:'old',updated_at:'2026-02-01T00:00:00Z'},tasted,
      {...tasted,id:'cup-a-p2',person_id:2,text:'另一位品饮人的私评'},
      {...tasted,id:'cup-a-p2',person_id:1,text:'归属冲突的私评'},
      {...tasted,id:'orphan',person_id:undefined,text:'归属不详的私评'},
      {...tasted,id:'wrong-bean',bean_id:'elsewhere',text:'别的豆的私评'}]}
  const original = JSON.stringify(input)
  for (const contract of [client,cloudContract]) {
    function draft(changes={}) {
      const {messages,context} = contract.prepare({...input,...changes})
      const prompt = messages[0].content
      const example = JSON.parse(require('./model-fixture.cjs')(prompt))
      return {example,context,prompt,previous:context.request.previous_tasted_cup}
    }
    const current = draft()
    assert.deepEqual(current.previous,{brew_id:'cup-a',status:'completed',feedback_source:'feedback:cup-a-p1',recipe_source:'recipe:used'})
    assert.equal(current.example.payload.bypassMl,10)
    assert.equal(current.example.payload.recipe.rpm,80)
    assert.equal(contract.validate(JSON.stringify(current.example),current.context).payload.recipe.grandWater,225)
    assert.doesNotMatch(current.prompt,/另一位品饮人的私评|别的豆的私评|归属不详的私评|归属冲突的私评|旧草稿中的私评|非拟方设备记录/)
    for (const id of ['feedback:cup-a-p1','recipe:used']) {
      const citations = current.example.citations.filter(i=>current.context.catalog[i].source !== id)
      assert.throws(()=>contract.validate(JSON.stringify({...current.example,citations}),current.context),/配方缺少引用/)
    }
    const revision = {current_payload:client.startingPayload(bean,15,240,100),note:'在当前草稿上调整'}
    assert.equal(draft({revision}).example.payload.recipe.rpm,100)
    assert.equal(draft({dose:12}).previous.recipe_source,'recipe:used')
    assert.equal(draft({dose:12}).example.payload.doseGrams,12)
    assert.equal(draft({mode:'manual'}).example.payload.recipe.rpm,90)
    assert.equal(draft({feedback:[]}).previous,undefined)
    assert.equal(draft({recipes:[{id:'used',bean_id:'another',payload}]}).previous.recipe_source,null)
    assert.equal(draft({recipes:[{id:'used',payload:{}}]}).previous.recipe_source,null)
    assert.equal(draft({brews:[{...brew,recipe_id:'missing'}]}).previous.recipe_source,null)
    assert.equal(draft({feedback:[{...tasted,person_id:undefined}]}).previous.brew_id,brew.id)
    assert.throws(()=>draft({brews:[{...brew,status:'needs_review'}]}),/核对本杯结果/)
    assert.equal(draft({brews:[{...brew,status:'cancelled'}]}).previous,undefined)
    assert.equal(draft({brews:input.brews.map(b=>({...b,created_at:null}))}).previous,undefined)
    assert.equal(JSON.stringify(input),original)
  }
})

test('制作台个人和共享拟方在发送前隔离品饮人的原话，配对依据随草案返回',async t=>{
  const personal = require('../miniprogram/lib/personal-deepseek')
  const published = require('../miniprogram/lib/published-knowledge')
  const {plan} = require('../miniprogram/lib/planning')
  const {startingPayload} = require('../miniprogram/lib/plan-contract')
  const bean = {id:'test',name:'虚构豆'}
  const payload = {...startingPayload(bean,15,225,80),bypassMl:10,bypassTempC:92}
  const state = {people:[{id:1,name:'甲'}],preferences:[],experiences:[],
    brews:[{id:'cup',bean_id:'test',recipe_id:'r',mode:'xbloom',status:'completed'}],
    recipes:[{id:'r',bean_id:'test',mode:'xbloom',payload}],
    feedback:[{id:'cup-p1',person_id:1,brew_id:'cup',text:'甜度刚好'},
      {id:'cup-p2',person_id:2,brew_id:'cup',text:'乙的私密品饮原话'}]}
  function reply(messages) {
    const prompt = messages[0].content
    assert.match(prompt,/甜度刚好/)
    assert.doesNotMatch(prompt,/乙的私密/)
    return require('./model-fixture.cjs')(prompt)
  }
  let usePersonal=true
  t.mock.method(personal,'configured',()=>usePersonal)
  t.mock.method(published,'forPlanning',async ()=>baseline)
  t.mock.method(personal,'complete',async messages=>({content:reply(messages),model:'模拟'}))
  const oldWx=global.wx, oldApp=global.getApp
  t.after(()=>{global.wx=oldWx; global.getApp=oldApp})
  global.getApp=()=>({globalData:{cloudEnv:'offline'}})
  global.wx={cloud:{callFunction:async ({data})=>{
    assert.equal(data.action,'v2/submit')
    assert.deepEqual(data.input.feedback.map(f=>f.id),['cup-p1'])
    const {messages,context}=cloudContract.prepare(data.input,baseline)
    return {result:{ok:true,data:{status:'succeeded',result:cloudContract.validate(reply(messages),context)}}}
  }}}
  for (usePersonal of [true,false]) {
    const draft = await plan({useAI:true,bean,dose:15,mode:'xbloom',goal:'',person_id:1,state})
    assert.equal(draft.payload.recipe.grandWater,225)
    assert.equal(draft.payload.bypassMl,10)
    assert.ok(draft.evidence.some(e=>e.source==='recipe:r'))
    assert.ok(draft.evidence.some(e=>e.source==='feedback:cup-p1'))
  }
})

test('新版拟方遇到旧共享云函数，提示升级，不提交旧式任务',async t=>{
  const personal=require('../miniprogram/lib/personal-deepseek')
  const {plan}=require('../miniprogram/lib/planning')
  t.mock.method(personal,'configured',()=>false)
  const actions=[]
  global.getApp=()=>({globalData:{cloudEnv:'offline'}})
  global.wx={cloud:{callFunction:async ({data})=>{
    actions.push(data.action)
    return {result:{ok:false,message:'拟方请求或编号无效'}}
  }}}
  t.after(()=>{delete global.wx; delete global.getApp})
  await assert.rejects(plan({bean:{id:'sim'},dose:15,mode:'xbloom',goal:'',person_id:1,useAI:true,
    state:{people:[],preferences:[],recipes:[],brews:[],feedback:[],experiences:[]}}),/需要更新 plan 云函数/)
  assert.deepEqual(actions,['v2/submit'])
})

function fixture() {
  const rows = new Map()
  let viewer = 'guest'
  const env = {}
  const db = {
    command:{lt:n=>n},
    collection(name) {
      assert.equal(name,'brew_knowledge')
      let before = Infinity, fields, limit
      return {where(filter){ before=filter.revision; return this },
        orderBy(){return this},field(projection){fields=projection;return this},limit(n){limit=n;return this},
        async get(){
          const data = [...rows.values()].filter(r=>r.revision<before).sort((a,b)=>b.revision-a.revision).slice(0,limit)
          return {data:data.map(row=>Object.fromEntries(Object.entries(row).filter(([name])=>fields[name])))}
        },doc:id => ({
        get:async () => ({data:rows.get(id) || null}),
        set:async ({data}) => rows.set(id,data)
      })}
    },
    runTransaction:work => work(db)
  }
  const sdk = {init(){},database:()=>db,getWXContext:()=>({OPENID:viewer,APPID:appId,SOURCE:'wx_client'})}
  const path = require.resolve('../cloudfunctions/brewKnowledge')
  const fromEntry = createRequire(path)
  const server = {}
  vm.runInNewContext(fs.readFileSync(path,'utf8'),{
    exports:server,process:{env},Buffer,require:name=>name==='wx-server-sdk' ? sdk : fromEntry(name)
  })
  return {db,env,call:(who,data)=>{viewer=who;return server.main(data)}}
}

test('two bound WeChat accounts can publish and restore, other accounts can only read',async()=>{
  const f = fixture()
  f.env.KNOWLEDGE_SEVEN_CODE = (await f.call('admin-a',{action:'identity'})).code
  f.env.KNOWLEDGE_YIYI_CODE = (await f.call('admin-b',{action:'identity'})).code
  for (const who of ['admin-a','admin-b']) assert.equal((await f.call(who,{action:'identity'})).canEdit,true)
  assert.equal((await f.call('guest',{action:'identity'})).canEdit,false)
  assert.equal((await f.call('guest',{action:'read'})).edition.content,baseline.content)
  for (const action of ['publish','restore']) {
    assert.match((await f.call('guest',{action,code:f.env.KNOWLEDGE_SEVEN_CODE,canEdit:true,editor:'Seven',
      expected:1,content:'test'})).error,/只有经验库管理员/)
  }
  const v1 = await f.call('admin-a',{action:'publish',expected:1,content:'## 离线资料 A'})
  assert.equal(v1.edition.editor,'Seven')
  assert.equal((await f.call('admin-b',{action:'publish',expected:1,content:'过期草稿'})).conflict,true)
  const v2 = await f.call('admin-b',{action:'publish',expected:2,content:'## 离线资料 B'})
  assert.equal(v2.edition.editor,'尹壹壹')
  const restored = await f.call('admin-a',{action:'restore',expected:3})
  assert.equal(restored.edition.revision,4)
  assert.equal(restored.edition.content,v1.edition.content)
  assert.equal((await f.call('guest',{action:'read'})).edition.content,v1.edition.content)
})

test('personal draft and revision use published text, then cached text offline; cloud reads same edition',async t=>{
  const f = fixture()
  f.env.KNOWLEDGE_SEVEN_CODE = (await f.call('a',{action:'identity'})).code
  const cache = new Map()
  const prompts = []
  let offline = false
  const prior = global.wx
  t.after(()=>{global.wx=prior})
  global.wx = {
    getStorageInfoSync:()=>({keys:['brewflow-personal-deepseek-v1']}),
    getStorage:r=>r.success({data:'offline-placeholder'}),
    getStorageSync:k=>cache.get(k),setStorageSync:(k,v)=>cache.set(k,v),
    cloud:{callFunction:async ({name,data})=>{
      assert.equal(name,'brewKnowledge')
      if (offline) throw Error('offline')
      return {result:await f.call('guest',data)}
    }},
    request:r=>{
      const content=r.data.messages[0].content
      prompts.push(content)
      const example=JSON.parse(require('./model-fixture.cjs')(content))
      const {revision}=JSON.parse(content.split('\n资料 JSON：')[1].split('\n输出约束：')[0])
      assert.equal(example.payload.recipe.rpm,revision ? revision.current_payload.recipe.rpm : 90)
      assert.equal(r.data.max_tokens,8192)
      example.payload.recipe.rpm=80
      r.success({statusCode:200,data:{choices:[{finish_reason:'stop',message:{content:JSON.stringify(example)}}]}})
    }
  }
  const {plan} = require('../miniprogram/lib/planning')
  const options = {useAI:true,bean:{id:'fixture',name:'虚构豆卡'},mode:'xbloom',dose:15,goal:'保持',
    person_id:1,state:{brews:[],feedback:[],recipes:[],people:[],preferences:[],experiences:[]}}
  await f.call('a',{action:'publish',expected:1,content:'## 离线资料 A'})
  const first = await plan(options)
  assert.match(first.provenance,/修订 2/)
  await f.call('a',{action:'publish',expected:2,content:'## 离线资料 B'})
  const revised = await plan({...options,currentDraft:first,note:'更甜'})
  assert.match(revised.provenance,/修订 3/)
  assert.match(prompts[0],/离线资料 A/)
  assert.match(prompts[1],/离线资料 B/)
  assert.doesNotMatch(prompts[1],/离线资料 A/)
  const published = await require('../cloudfunctions/plan/generated/knowledge-edition').current(f.db)
  const input = {...options,brews:[],recipes:[],feedback:[],experiences:[]}
  const cloudPrompt = cloudContract.prepare(input,published)
  assert.match(cloudPrompt.messages[0].content,/离线资料 B/)
  assert.match(cloudPrompt.context.knowledgeVersion,/修订 3/)
  offline = true
  assert.match((await plan(options)).provenance,/修订 3（未连接云端）/)
  cache.clear()
  assert.match((await plan(options)).provenance,/v2.0.1 原版（未连接云端）/)
})

test('admin history pages keep immutable snapshots and record a restore from any older edition',async()=>{
  const f = fixture()
  f.env.KNOWLEDGE_SEVEN_CODE = (await f.call('a',{action:'identity'})).code
  const admin = data=>f.call('a',data)
  assert.equal((await admin({action:'history'})).items[0].revision,1)
  assert.equal((await admin({action:'version',revision:1})).edition.content,baseline.content)
  for (let i=2;i<=17;i++) {
    await admin({action:'publish',expected:i-1,content:'段落 '+i,summary:'更改 '+i})
  }
  const first=await admin({action:'history'})
  assert.equal(first.items.length,15)
  assert.equal(first.items[0].revision,17)
  assert.equal(first.items[14].revision,3)
  assert.equal(first.more,true)
  assert.ok(!('content' in first.items[0]))
  const last=await admin({action:'history',before:3})
  assert.deepEqual(Array.from(last.items,r=>r.revision),[2,1,0])
  assert.equal(last.more,false)
  const old=(await admin({action:'version',revision:2})).edition
  assert.equal(old.summary,'更改 2')
  assert.ok(Number.isFinite(Date.parse(old.publishedAt)))
  assert.match((await f.call('guest',{action:'version',revision:2})).error,/管理员/)
  assert.match((await f.call('guest',{action:'history'})).error,/管理员/)
  assert.ok((await admin({action:'restore',target:2,expected:16})).conflict)
  assert.ok((await admin({action:'restore',target:-2,expected:17})).error)
  const next=(await admin({action:'restore',target:2,expected:17})).edition
  assert.equal(next.restoredFrom,2)
  assert.equal(next.revision,18)
  assert.equal(next.content,old.content)
  assert.equal((await admin({action:'version',revision:17})).edition.content,'段落 17')
  assert.equal((await admin({action:'version',revision:2})).edition.publishedAt,old.publishedAt)
  const base=(await admin({action:'restore',target:0,expected:18})).edition
  assert.equal(base.release,'v1.9.4')
  assert.equal(base.content,require('../cloudfunctions/brewKnowledge/archive-v1.9.4'))
  assert.equal((await admin({action:'read'})).edition.revision,base.revision)
  assert.equal(base.restoredFrom,0)
  assert.ok((await admin({action:'version',revision:23})).error)
})

test('history page compares the selected text with its predecessor and the latest snapshot',async t=>{
  const history=require('../miniprogram/pages/knowledge/history')
  const f=fixture()
  f.env.KNOWLEDGE_SEVEN_CODE=(await f.call('a',{action:'identity'})).code
  const prior=global.wx
  t.after(()=>{global.wx=prior})
  global.wx={cloud:{callFunction:async ({data})=>({result:await f.call('a',data)})}}
  const page={...history,data:{busy:false},setData(patch){Object.assign(this.data,patch)}}
  const call=(action,fields)=>page[action]({currentTarget:{dataset:fields}})
  await f.call('a',{action:'publish',expected:1,content:'首段\n旧参数\n保留段'})
  await f.call('a',{action:'publish',expected:2,content:'首段\n新参数\n保留段'})
  await f.call('a',{action:'publish',expected:3,content:'首段\n新参数\n保留段\n新增段'})
  await call('historyPage',{})
  await call('showVersion',{revision:3})
  assert.equal(page.data.selected.title,'v2.0.1 · 修订 3')
  assert.equal(page.data.canRestore,true)
  await call('compareVersion',{with:'previous'})
  assert.deepEqual(page.data.blocks.map(b=>[b.removed,b.added]),[['旧参数','新参数']])
  await call('compareVersion',{with:'current'})
  assert.deepEqual(page.data.blocks.map(b=>[b.removed,b.added]),[['','新增段']])
})

test('install preserves an edited legacy head and repeated reads keep one release',async()=>{
  const f=fixture()
  await f.db.collection('brew_knowledge').doc('current').set({data:{revision:7,content:'旧版管理员修改',editor:'Seven'}})
  const get=async()=> (await f.call('guest',{action:'read'})).edition
  const head=await get()
  assert.equal(head.release,'v2.0.1')
  assert.equal(head.revision,8)
  assert.equal(head.content,baseline.content)
  assert.equal((await get()).revision,8)
  const {data:old}=await f.db.collection('brew_knowledge').doc('r7').get()
  assert.equal(old.release,'v1.9.4')
  assert.equal(old.content,'旧版管理员修改')
})

test('admin upgrades an edited v1.9.7 head, archives it and can restore its text',async()=>{
  const f=fixture()
  const old={revision:6,release:'v1.9.7',content:'管理员的原文',editor:'Seven'}
  await f.db.collection('brew_knowledge').doc('current').set({data:old})
  f.env.KNOWLEDGE_SEVEN_CODE=(await f.call('admin',{action:'identity'})).code
  assert.match((await f.call('guest',{action:'upgrade',expected:6})).error,/管理员/)
  for (const targetRelease of [undefined,'v1.9.9']) {
    const stale=await f.call('admin',{action:'upgrade',expected:6,targetRelease})
    assert.match(stale.error,/更新小程序/)
    assert.deepEqual((await f.call('guest',{action:'read'})).edition,old)
  }
  const next=await f.call('admin',{action:'upgrade',expected:6,targetRelease:baseline.release})
  assert.equal(next.edition.release,'v2.0.1')
  assert.equal((await f.call('admin',{action:'version',revision:6})).edition.content,old.content)
  assert.equal((await f.call('admin',{action:'upgrade',expected:6,targetRelease:baseline.release})).conflict,true)
  await f.call('admin',{action:'restore',expected:7,target:6})
  const head=(await f.call('guest',{action:'read'})).edition
  assert.equal(head.release,'v1.9.7')
  assert.equal(head.content,old.content)
})
