const config = require('../config')
async function request(data) {
  const {result} = await wx.cloud.callFunction({config:{env:config.cloudEnv},name:'privateInventory',data})
  return result
}
// WeChat isolates Storage by account. Remember only an identity supplied by the
// cloud function so a returning user can still open their ledger offline.
const identityKey = 'coffee-private-identity-v3'
const validAccount = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
let sessionIdentity
let identifying
function validIdentity(value) {
  return value?.privateVersion === 2 && validAccount(value.account) && typeof value.legacyApproved === 'boolean'
}
async function localIdentity() {
  const cached = wx.getStorageSync(identityKey)
  if (sessionIdentity && validIdentity(cached) && sessionIdentity.account === cached.account) return sessionIdentity
  if (!identifying) identifying = (async () => {
    let reply
    try {
      reply = await request({action:'identity'})
    } catch (err) {
      if (validIdentity(cached) && /network|timeout|网络|超时/i.test(err.errMsg || err.message || '')) return cached
      throw Error('无法确认当前微信账号，请联网后重新读取。')
    }
    if (!validIdentity(reply)) throw Error('云端尚未确认此微信的独立豆库，请稍后重新读取。')
    wx.setStorageSync(identityKey,reply)
    sessionIdentity = reply
    return reply
  })().finally(() => { identifying = null })
  return identifying
}
function fingerprint(bean) {
  // The database may return object keys in a different order.
  const sorted = v => v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,sorted(v[k])])) : Array.isArray(v) ? v.map(sorted) : v
  return JSON.stringify(sorted(bean))
}
function cloudIncludesLocal(bean, cloudBean) {
  return Object.keys(bean).every(key => key === 'created_at' || key === 'updated_at' ||
    bean[key] == null || bean[key] === '' || fingerprint(bean[key]) === fingerprint(cloudBean[key]))
}
// Persist edits with the local cup before sending. The server records the operation
// and changes stock in one transaction, so an interrupted acknowledgement is safe.
function beanChange(old,bean,action,operation) {
  const change={op:operation,id:bean.id,create:!old,before:{},set:{}}
  for (const k of Object.keys(bean)) {
    if (['id','created_at','updated_at','retired'].includes(k) || old && fingerprint(old[k])===fingerprint(bean[k])) continue
    if (k==='remaining_grams' && action==='finishBrew') change.delta=bean[k]-old[k]
    else { change.set[k]=bean[k]; if (old) change.before[k]=old[k] ?? null }
  }
  // A new reading from the same bag label must not be inferred to be a measurement.
  if (old && change.set.ag_color !== undefined && bean.ag_source === 'label') {
    change.set.ag_source = 'label'
    change.before.ag_source = old.ag_source ?? null
  }
  return change
}
async function cloudSnapshot(account) {
  const beans=[]
  let after=''
  do {
    const page=await request({action:'list',expectedAccount:account,after})
    if (page.account!==account) throw Error('云端未确认本次同步的账号')
    beans.push(...page.rows.map(row=>row.bean).filter(bean=>!bean.retired))
    after=page.after
  } while (after)
  return beans
}
async function syncLedger(records,account,resolve) {
  const meta=records.inventorySync
  if (meta.account!==account) throw Error('本机豆库归属不符')
  const pending=meta.pending || []
  if (resolve?.choice==='cloud' && meta.conflicts?.some(c=>c.id===resolve.id)) {
    meta.pending=pending.filter(c=>c.id!==resolve.id)
  } else meta.pending=pending
  const failed=new Map()
  for (const change of [...meta.pending]) {
    if (failed.has(change.id)) continue
    const reply=await request({action:'commit',expectedAccount:account,change})
    if (reply.conflict) { failed.set(change.id,reply.message); continue }
    if (!reply.revision) throw Error('云端未确认库存变更')
    meta.pending=meta.pending.filter(c=>c.op!==change.op)
  }
  const beans=await cloudSnapshot(account)
  meta.conflicts=Array.from(failed,([id,reason])=>({id,reason,cloudOnly:true,name:(beans.find(b=>b.id===id)||records.beans.find(b=>b.id===id))?.name || id}))
  records.beans=beans
  meta.cloudReady=true
  meta.syncedAt=new Date().toISOString()
  return {conflicts:meta.conflicts,syncedAt:meta.syncedAt}
}
async function reconcile(records, resolve, account) {
  if (!validAccount(account) || records.inventorySync?.account !== account) throw Error('本地豆库归属与当前微信不一致，已暂停同步')
  const meta = records.inventorySync
  const remote = new Map()
  let after = ''
  do {
    const page = await request({action:'list',after,expectedAccount:account})
    if (page.account !== account) throw Error('云端未确认本次同步的账号，豆库同步已暂停。')
    for (const row of page.rows) remote.set(row.bean.id,row)
    after = page.after
  } while (after)
  const local = new Map(records.beans.map(b=>[b.id,b]))
  const conflicts = []
  for (const id of new Set([...local.keys(), ...remote.keys()])) {
    const bean = local.get(id), row = remote.get(id), base = meta.versions[id]
    const cloudPrint = row && fingerprint(row.bean)
    const remember = (revision,content) => {meta.versions[id]={revision,content}}
    if (row && (!bean || fingerprint(bean)===cloudPrint || base?.content===fingerprint(bean) || (!base && cloudIncludesLocal(bean,row.bean)))) {
      local.set(id,row.bean); remember(row.revision,cloudPrint); continue
    }
    const choice = resolve?.id===id && resolve.remoteRevision===(row?.revision || 0) ? resolve.choice : ''
    if ((base?.revision || 0)!==(row?.revision || 0) && !choice) {
      conflicts.push({id,name:bean.name,localGrams:bean.remaining_grams,cloudGrams:row?.bean.remaining_grams,remoteRevision:row?.revision || 0}); continue
    }
    if (choice==='cloud' && row) {local.set(id,row.bean);remember(row.revision,cloudPrint);continue}
    const saved = await request({action:'save',bean,expected:row?.revision || 0,expectedAccount:account})
    if (saved.conflict) {conflicts.push({id,name:bean.name,localGrams:bean.remaining_grams,cloudGrams:row?.bean.remaining_grams,remoteRevision:row?.revision || 0});continue}
    if (!saved.revision) throw Error('云端未确认保存')
    remember(saved.revision,fingerprint(bean))
  }
  records.beans=Array.from(local.values())
  meta.conflicts=conflicts
  if (!conflicts.length) meta.syncedAt=new Date().toISOString()
  return {syncedAt:meta.syncedAt,conflicts}
}
module.exports = {localIdentity,reconcile,beanChange,syncLedger}
