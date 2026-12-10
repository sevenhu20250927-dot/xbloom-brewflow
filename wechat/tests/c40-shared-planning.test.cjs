const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const {createRequire} = require('node:module')
const {recommend} = require('../miniprogram/lib/planning')
const personal = require('../miniprogram/lib/personal-deepseek')
const contract = require('../miniprogram/lib/plan-contract')

test('共享推荐按整个工作室的能力选版本，来客看不到任何杯也能阻止旧服务接单', async t => {
  const calls = []
  const priorWx = global.wx, priorApp = global.getApp
  t.after(()=>{global.wx=priorWx; global.getApp=priorApp})
  t.mock.method(personal,'configured',()=>false)
  global.getApp=()=>({globalData:{cloudEnv:'simulated'}})
  global.wx={cloud:{callFunction:async ({data})=>{
    calls.push(data.action)
    if (data.action==='v2/submit') return {result:{ok:true,data:{status:'succeeded',result:{items:[]}}}}
    return {result:{ok:false,message:'拟方请求或编号无效'}}
  }}}
  const guest={viewer:{scope:'cloud',role:'guest',person_id:2},brews:[],feedback:[]}
  await assert.rejects(recommend({state:{...guest,c40_supported:true},person_id:2}),/需要更新 plan 云函数/)
  assert.deepEqual(calls,['v2-c40/submit'])
  assert.deepEqual((await recommend({state:guest,person_id:2})).items,[])
  assert.deepEqual(calls,['v2-c40/submit','v2/submit'])
  // A local ledger never calls the shared planner, even with a stale cloudEnv.
  await assert.rejects(recommend({state:{viewer:{scope:'local'}},person_id:1}),/个人 DeepSeek/)
  assert.equal(calls.length,2)
})

// Drive the deployed function's submission and prompt preparation, stopping at the model boundary.
function sharedPlanner(rows) {
  const entry = require.resolve('../cloudfunctions/plan')
  const fromEntry = createRequire(entry)
  const prompts = [], jobs = new Map()
  const db = {collection:()=>({
    where(filter) {
      const query = {orderBy(){return this},limit(){return this},field(){return this},
        async get(){return {data:rows.filter(r=>Object.keys(filter).every(k=>r[k]===filter[k]))}}}
      return query
    },
    doc(id){return {get:async()=>({data:jobs.get(id)||null}),
      update:async({data})=>Object.assign(jobs.get(id),data)}},
    async add({data}){jobs.set(data._id,data)}
  })}
  let caller
  const env={COFFEE_OPERATOR_OPENID:'maker',COFFEE_GUEST_OPENID:'guest',DEEPSEEK_API_KEY:'unused-fixture'}
  const sdk={init(){},database:()=>db,getWXContext:()=>({OPENID:caller})}
  const server={}
  const actual=fromEntry('./contract')
  vm.runInNewContext(fs.readFileSync(entry,'utf8'),{exports:server,process:{env},Buffer,
    require(name) {
      if (name==='wx-server-sdk') return sdk
      if (name==='./contract') return {prepare(...args){
        prompts.push(actual.prepare(...args).messages[0].content)
        throw Error('offline prompt captured')
      }}
      if (name==='https') return {request(){throw Error('network disabled in this test')}}
      return fromEntry(name)
    }
  })
  return async(who,input)=>{
    caller=who
    const result=await server.main({action:'v2/submit',request_id:'job-'+prompts.length,input})
    assert.equal(result.data.error,'offline prompt captured')
    return prompts.at(-1)
  }
}

test('旧 2.0.1 拟方请求与来客推荐经过新云端，模型材料只含普通记录',async()=>{
  const bean={id:'sim',kind:'beans',name:'虚构豆',remaining_grams:100}
  const payload=contract.startingPayload(bean,15,240)
  const recipes=['xbloom','c40'].map(mode=>({mode,kind:'recipes',id:'recipe-'+mode,bean_id:bean.id,payload}))
  const brews=recipes.map(r=>({kind:'brews',mode:r.mode,id:'brew-'+r.mode,recipe_id:r.id,
    person_id:1,order_id:'order-maker',bean_id:bean.id,status:'completed'}))
  const feedback=brews.map(b=>({kind:'feedback',person_id:2,id:b.id+'-p2',bean_id:bean.id,
    brew_id:b.id,text:b.mode==='c40'?'HIDDEN-C40-TASTING':'VISIBLE-NORMAL-TASTING'}))
  const experiences=brews.map(b=>({id:'experience-'+b.mode,bean_id:bean.id,brew_id:b.id,text:'notes-'+b.mode}))
  const call=sharedPlanner([bean,...recipes,...brews,...feedback,
    {...feedback[1],kind:'c40_feedback',text:'SEPARATE-C40-TASTING'}])
  const menu=await call('guest',{task:'recommendation',person_id:2})
  assert.match(menu,/VISIBLE-NORMAL-TASTING/)
  assert.doesNotMatch(menu,/HIDDEN-C40|SEPARATE-C40|brew-c40/)
  const recipe=await call('maker',{bean,mode:'xbloom',dose:15,goal:'',person_id:2,brews,recipes,feedback,experiences})
  assert.match(recipe,/recipe-xbloom/)
  assert.match(recipe,/VISIBLE-NORMAL-TASTING/)
  assert.match(recipe,/notes-xbloom/)
  assert.doesNotMatch(recipe,/HIDDEN-C40|brew-c40|recipe-c40|notes-c40/)
})
