const cloud = require('wx-server-sdk')
const {createHash} = require('crypto')
cloud.init({env:cloud.DYNAMIC_CURRENT_ENV})
const db = cloud.database({throwOnNotFound:false})
const table = 'private_beans'
const hash = value => createHash('sha256').update(value).digest('hex')
const appId = 'wx2b0d55cc369fb944'
// One pre-1.0.8 desktop import was verified in its original WeChat account.
// This server-only digest identifies that migration, never a client-supplied identity.
const desktopImportOwner = 'c9bc58d276f3c9c613066e1c3048184bdd50c65718225fa3025bb5646ab84785'

exports.main = async event => {
  const {OPENID, APPID} = cloud.getWXContext()
  if (!OPENID || APPID !== appId) throw Error('需要当前小程序的微信身份')
  const account = hash(OPENID)
  const legacyApproved = hash('legacy-import:'+account) === desktopImportOwner
  if (event.action === 'identity') return {account,privateVersion:2,legacyApproved,cloudLedger:legacyApproved}
  if (event.action === 'save' && event.expectedAccount === undefined) throw Error('请更新小程序以同步当前微信的豆库。')
  if (event.expectedAccount !== undefined && event.expectedAccount !== account) throw Error('同步账号已改变，请重新打开小程序。')
  if (event.action === 'commit') {
    if (event.expectedAccount !== account) throw Error('请重新绑定当前豆库')
    return commit(OPENID,legacyApproved,event.change)
  }
  if (event.action === 'list') {
    const condition = {_openid:OPENID}
    if (!legacyApproved) condition.privateVersion = 2
    if (event.after) condition._id = db.command.gt(String(event.after))
    const {data} = await db.collection(table).where(condition).field({_id:true,bean:true,revision:true}).orderBy('_id','asc').limit(50).get()
    return {account,rows:data.map(d=>({bean:d.bean,revision:d.revision})),after:data.length===50 ? data[data.length-1]._id : ''}
  }
  if (event.action !== 'save') throw Error('未知操作')
  const {bean,expected} = event
  if (!bean || typeof bean.id !== 'string' || ['__proto__','constructor','prototype'].includes(bean.id) || !/^[a-zA-Z0-9_-]{1,100}$/.test(bean.id) || typeof bean.name!=='string' || !bean.name.trim() ||
      !Number.isFinite(bean.remaining_grams) || bean.remaining_grams < 0 ||
      !Number.isSafeInteger(expected) || expected < 0 || Buffer.byteLength(JSON.stringify(bean)) > 32000) throw Error('豆卡或版本无效')
  // A new bean can reuse an archived bean's public ID without replacing its document.
  const key = hash((legacyApproved ? '' : 'v2|')+OPENID+'|'+bean.id).slice(0,32)
  return db.runTransaction(async tx=>{
    const doc = tx.collection(table).doc(key)
    const old = (await tx.collection(table).where({_id:key}).limit(1).get()).data[0]
    if (old && old._openid !== OPENID) throw Error('豆卡归属不符')
    if ((old?.revision || 0) !== expected) return {conflict:true}
    for (const k of ['brew_notes','ag_basis']) {
      if (bean[k] === undefined && old?.bean[k] !== undefined) bean[k] = old.bean[k]
    }
    syncAgSource(bean,old?.bean,bean)
    const revision = expected+1
    await doc.set({data:{_openid:OPENID,bean,revision,privateVersion:2}})
    return {revision}
  })
}

const editable = new Set(['name','roaster','origin','process','variety','roast_date','storage_state','brew_notes','ag_basis','flavor','roast_level','ag_color','ag_estimated','ag_source','remaining_grams','total_grams','price_total','desktop_details'])
// Older clients send only the number and estimate flag. Preserve explicit provenance
// across unrelated edits; refresh it when an older client changes the AG reading.
function syncAgSource(bean,previous,changed) {
  if (changed.ag_source !== undefined) {
    if (!['measured','label','estimated','missing'].includes(changed.ag_source)) throw Error('AG 来源无效')
    if (changed.ag_source !== 'missing' && !Number.isFinite(bean.ag_color)) throw Error('请填写 AG 数值')
    bean.ag_estimated = !['measured','label'].includes(changed.ag_source)
  } else if (previous?.ag_source) {
    // An older client recomputes label !== 'measured' as estimated on unrelated edits.
    if (previous.ag_source==='label' && same(bean.ag_color,previous.ag_color)) bean.ag_estimated=false
    if (same(bean.ag_color,previous.ag_color) && same(bean.ag_estimated,previous.ag_estimated)) bean.ag_source = previous.ag_source
    else bean.ag_source = !Number.isFinite(bean.ag_color) ? 'missing' : bean.ag_estimated === false ? 'measured' : 'estimated'
  }
}
function same(a,b) { return JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b) }
async function commit(owner,legacy,change) {
  if (!change || ![change.id,change.op].every(x=>typeof x==='string' && /^[a-zA-Z0-9_-]{1,100}$/.test(x)) ||
      ['__proto__','constructor','prototype'].includes(change.id) || Buffer.byteLength(JSON.stringify(change))>32000) throw Error('库存请求无效')
  const {id,op,set={},before={},delta=0,create=false,retire=false} = change
  if (!Number.isFinite(delta) || !Object.keys(set).every(k=>editable.has(k))) throw Error('豆卡字段无效')
  const digest = hash(JSON.stringify(change))
  const receipt = hash('receipt|'+owner+'|'+op).slice(0,32)
  const key = hash((legacy?'':'v2|')+owner+'|'+id).slice(0,32)
  return db.runTransaction(async tx=>{
    const coll = tx.collection(table)
    const read = async _id=>(await coll.where({_id}).limit(1).get()).data[0]
    const done = await read(receipt)
    if (done) {
      if (done.digest!==digest) throw Error('请求编号已用于其他变更')
      return {revision:done.revision}
    }
    const old = await read(key)
    if (old && old._openid!==owner) throw Error('豆卡归属不符')
    if (Boolean(old)===Boolean(create) || old?.bean.retired) return {conflict:true,message:'豆卡已变更，请核对'}
    const bean = {...old?.bean,id}
    for (const [k,v] of Object.entries(set)) {
      if (!create && !same(bean[k],before[k]) && !same(bean[k],v)) return {conflict:true,message:'豆卡已被修改，请核对 '+k}
      bean[k]=v
    }
    syncAgSource(bean,old?.bean,set)
    if (retire) {
      if (!same(bean.remaining_grams,before.remaining_grams)) return {conflict:true,message:'移除前余量已改变'}
      bean.retired=true
      bean.remaining_grams=0
    } else if (delta) {
      bean.remaining_grams=Math.round((bean.remaining_grams+delta)*1000)/1000
    }
    if (typeof bean.name!=='string' || !bean.name.trim() || !Number.isFinite(bean.remaining_grams) || bean.remaining_grams<0 ||
        (bean.total_grams!=null && (!Number.isFinite(bean.total_grams) || bean.total_grams<bean.remaining_grams))) {
      return {conflict:true,message:'云端余量不足或豆卡克数无效，请核对'}
    }
    const revision=(old?.revision || 0)+1
    bean.updated_at=new Date().toISOString()
    if (!old) bean.created_at=bean.updated_at
    await coll.doc(key).set({data:{_openid:owner,bean,revision,privateVersion:2}})
    await coll.doc(receipt).set({data:{digest,revision}})
    return {revision}
  })
}
