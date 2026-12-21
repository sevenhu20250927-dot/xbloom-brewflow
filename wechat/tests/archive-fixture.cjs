// Offline wx-server-sdk simulation. Real cloud handler, fictional identities and in-memory data.
const assert = require('node:assert/strict')
const {createHash} = require('node:crypto')
const {readFileSync} = require('node:fs')
const {createRequire} = require('node:module')
const {compileFunction} = require('node:vm')
const appId = require('../project.config.json').appid
const hash = s => createHash('sha256').update(s).digest('hex')
const operatorCode = name => hash('brew-knowledge:'+appId+':'+name)

function archive() {
  const docs = new Map(), audits = []
  const context = {SOURCE:'wx_client',APPID:appId}
  const env = {KNOWLEDGE_SEVEN_CODE:operatorCode('seven'),KNOWLEDGE_YIYI_CODE:operatorCode('editor')}
  const db = {
    command:{gt:min=>value=>value > min,lt:max=>value=>value < max,nin:items=>v=>!items.includes(v)},
    runTransaction:fn=>fn(db),
    collection(name) {
      assert.equal(name,'private_archive')
      let filter,order,fields,limit,sign
      return {
        doc:id=>({set:async({data})=>docs.set(id,data)}),
        add:async({data})=>audits.push(data),
        where(q){filter=q;return this},
        orderBy(key,direction){sign=direction==='asc' ? 1 : -1;order=key;return this},
        field(f){fields=f;return this},
        limit(n){limit=n;return this},
        async get(){
          if (filter._id) return {data:docs.has(filter._id) ? [docs.get(filter._id)] : []}
          const data = [...docs.values()].filter(d=>Object.entries(filter).every(([k,v])=>{
            const value = k.split('.').reduce((obj,name)=>obj?.[name],d)
            return typeof v === 'function' ? v(value) : value === v
          }))
            .sort((a,b)=>a[order] < b[order] ? -sign : sign).slice(0,limit)
          return {data:fields ? data.map(d=>Object.fromEntries(Object.entries(d).filter(([k])=>fields[k]))) : data}
        }
      }
    }
  }
  const sdk = {init(){},database:()=>db,getWXContext:()=>context}
  const path = require.resolve('../cloudfunctions/privateArchive')
  const fromEntry = createRequire(path), api = {}
  compileFunction(readFileSync(path,'utf8'),['exports','process','require'])(
    api,{env},name=>name==='wx-server-sdk' ? sdk : fromEntry(name))
  const copy = x=>JSON.parse(JSON.stringify(x))
  async function call(user,action,args={}) {
    context.OPENID=user
    return copy(await api.main(copy({action,expectedAccount:hash(user),...args})))
  }
  const save = (...changes) => call('alice','commit',{changes})
  return {call,save,context,audits,env}
}

module.exports = {archive,hash}
