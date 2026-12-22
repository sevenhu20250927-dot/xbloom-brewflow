const domain = require('./local-store')
const {localIdentity,reconcile,beanChange,syncLedger} = require('./private-inventory')
const {archiveLedger} = require('./archive-ledger')
const {archiveClient} = require('./private-archive')
const {traceStreams} = require('./archive-safe')

let localQueue = Promise.resolve()
const brewTable = mode => ['c40','external'].includes(mode) ? mode+'_brews' : 'brews'

function emptyState() {
  const result = {}
  domain.tables.forEach(key => { result[key] = [] })
  return result
}
function requestId() {
  return Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,12)
}
async function localCall(identity, action, data) {
  const {account,legacyApproved} = identity
  const fs = wx.getFileSystemManager()
  const localViewer = {scope:'local',role:'operator',person_id:1,account}
  const prefix = 'coffee-private-v3-'+account
  const pointerKey = prefix+'-bank'
  const path = bank => wx.env.USER_DATA_PATH+'/'+prefix+'-'+bank+'.json'
  const active = wx.getStorageSync(pointerKey)
  if (active && active !== 'a' && active !== 'b') throw new Error('本机数据索引损坏')
  let records
  if (active) {
    records = JSON.parse(fs.readFileSync(path(active),'utf8'))
  } else {
    const legacyBank = legacyApproved && wx.getStorageSync('coffee-workbench-local-bank-v1')
    if (legacyBank === 'a' || legacyBank === 'b') {
      const legacy = JSON.parse(fs.readFileSync(wx.env.USER_DATA_PATH+'/coffee-workbench-'+legacyBank+'.json','utf8'))
      if (legacy.inventorySync?.account === account) records = legacy
    }
    if (!records) {
      records = emptyState()
      records.inventorySync = {account,versions:{},conflicts:[]}
    }
  }
  if (records.inventorySync?.account !== account) throw Error('本机账本归属与当前微信不一致，已暂停读取。')
  const inventoryEdit = ['saveBean','importBean','finishBrew'].includes(action)
  if (identity.cloudLedger && inventoryEdit && !records.inventorySync.cloudReady) {
    throw Error('首次使用云端豆库需要联网，请打开豆库完成同步。')
  }
  // Legacy versions preserve unknown top-level keys when switching banks.
  // Keep all four C40 tables inside the same atomic write as beans and orders.
  function rows(key,write=false) {
    let group = records
    if (key.startsWith('c40_') || key.startsWith('external_')) {
      const [kind,table] = key.split('_')
      const bucket = kind+'Records'
      if (!records[bucket] && write) records[bucket] = {}
      group = records[bucket]
      key = table
    }
    if (write && !group[key]) group[key] = []
    return group?.[key] || []
  }
  // Preserve the old per-WeChat storage keys for curves and event logs.
  const traceKey = (id,stream) => (stream==='packets' ? prefix+'-' : 'coffee-')+'trace-'+id+'-'+stream
  const traceFiles = {
    has(id,stream) { return ['a','b'].includes(wx.getStorageSync(traceKey(id,stream))) },
    read(id,stream) {
      const key=traceKey(id,stream)
      const bank=wx.getStorageSync(key)
      if (bank==='a' || bank==='b') return JSON.parse(fs.readFileSync(wx.env.USER_DATA_PATH+'/'+key+'-'+bank+'.json','utf8'))
    }
  }
  const writing = !['state','inventorySnapshot','brewDetail'].includes(action)
  const archive = writing ? archiveLedger(records,rows,traceFiles) : null
  if (action === 'cloudLedgerSync') {
    const before = records.beans
    const result = await syncLedger(records,account,data)
    archive.inventory(before)
    persist()
    return result
  }
  if (action === 'archive') {
    const result = data(archive)
    if (archive.initial || result?.write) persist()
    return result?.value
  }
  if (action === 'savePlanVersion' || action === 'savePlanSelection') {
    archive.capture(action==='savePlanVersion' ? 'plan_versions' : 'plan_selections',data)
    persist()
    return
  }
  const db = domain.withC40({
    newId:requestId,
    all: key => rows(key),
    get: (key,id) => rows(key).find(record => record.id === id),
    put: (key,record) => {
      const table = rows(key,true)
      const index = table.findIndex(item => item.id === record.id)
      if (/(^|_)brews$/.test(key) && ['beginBrew','retryFailedBrew'].includes(action) && data.selection_id) {
        const selected = rows('plan_selections').find(s=>s.id===data.selection_id)
        if (!selected || selected.recipe_id!==record.recipe_id || selected.bean_id!==record.bean_id ||
          selected.order_id!==record.order_id || selected.order_revision!==(data.expected_revision || 0)) {
          throw Error('审核版本与本杯不符，请重新核对')
        }
        record.selection_id=selected.id
      }
      if (identity.cloudLedger && key==='beans' && inventoryEdit) {
        const meta=records.inventorySync
        if (meta.conflicts?.some(row=>row.id===record.id)) throw Error('请先在豆库核对这袋豆的待同步记录')
        const op=action==='finishBrew' ? 'wx-brew-'+data.id : 'wx-'+requestId()
        if (!meta.pending) meta.pending=[]
        meta.pending.push(beanChange(table[index],record,action,op))
      }
      archive.changed(key,record)
      if (index < 0) table.push(record)
      else table[index] = record
      return record
    }
  },true)
  function persist() {
    const next = active === 'a' ? 'b' : 'a'
    fs.writeFileSync(path(next),JSON.stringify(records),'utf8')
    wx.setStorageSync(pointerKey,next)
  }
  if (action === 'inventorySnapshot') return {beans:records.beans,inventorySync:records.inventorySync}
  if (action === 'mergeInventory') {
    const prior = records.beans
    const before = new Map(data.original.map(b=>[b.id,JSON.stringify(b)]))
    const current = new Map(records.beans.map(b=>[b.id,b]))
    for (const bean of data.snapshot.beans) {
      if (JSON.stringify(current.get(bean.id)) === before.get(bean.id)) current.set(bean.id,bean)
    }
    records.beans=Array.from(current.values())
    archive.inventory(prior)
    records.inventorySync=data.snapshot.inventorySync
    persist()
    return
  }
  if (action === 'state') return domain.state(db,localViewer)
  if (action === 'brewDetail') {
    const b = await db.get('brews', data.id)
    if (!b) throw new Error('本杯记录不存在')
    if (!b.observations) b.observations={}
    if (b.observations.trace_remote) return b
    for (const stream of traceStreams) {
      const points=traceFiles.read(b.id,stream)
      if (points) b.observations[stream]=points
    }
    // Another phone can backfill the same archived cup after this empty
    // copy was saved. Fetch on open without changing the local source.
    if (b.mode!=='manual' && !b.observations.samples?.length && !b.observations.events?.length &&
      records.archiveSync?.revisions[brewTable(b.mode)+'/'+b.id]) b.observations.trace_remote=true
    return b
  }
  const streams = {}
  if (action === 'finishBrew' && data.observations) {
    const {samples,events,packets,...summary} = data.observations
    Object.assign(streams,{samples,events,packets})
    data = Object.assign({},data,{observations:summary})
  }
  if (action==='finishBrew') {
    const cup=await db.get('brews',data.id)
    if (cup?.restored_unsettled) throw Error('请在原设备核对本杯结果，再同步到这里，避免重复扣豆。')
  }
  return domain.apply(db,action,data,localViewer).then(result => {
    if (action==='finishBrew') {
      archive.queueTraces(brewTable(result.mode),result,streams)
    }
    // Switch banks only after every related change (cup, bean, order) is durable.
    persist()
    try {
      for (const [stream,points] of Object.entries(streams)) {
        if (!points || !points.length) continue
        const key = traceKey(result.id,stream)
        const bank = wx.getStorageSync(key) === 'a' ? 'b' : 'a'
        fs.writeFileSync(wx.env.USER_DATA_PATH+'/'+key+'-'+bank+'.json',JSON.stringify(points),'utf8')
        wx.setStorageSync(key,bank)
      }
    } catch (error) {
      throw new Error('杯次结果已保存，过程曲线或设备报文未存全，可重试保存。' + error.message)
    }
    return result
  })
}

function call(action, data = {}, account) {
  const app = getApp()
  const env = app.globalData && app.globalData.cloudEnv
  if (env) {
    if (!wx.cloud) return Promise.reject(new Error('当前微信版本不支持云开发'))
    return cloudCall(env,action,data)
  }
  return localIdentity().then(async identity => {
    if (account && account!==identity.account) throw Error('当前微信账号已改变，请重新打开制作台')
    const result=await queuedLocal(identity,action,data)
    if (action==='brewDetail' && result.observations.trace_remote) {
      await archive.loadCupTrace(identity,result)
    }
    return result
  })
}
function queuedLocal(identity,action,data) {
  const work = localQueue.then(() => localCall(identity,action,data))
  localQueue = work.catch(() => {})
  return work
}
async function cloudCall(env, action, data) {
  async function send(name, params) {
    const response = await wx.cloud.callFunction({name:'coffee',config:{env},data:{action:name,data:params,record_view:'c40',external_grinders:true}})
    if (response.result?.message === '未知操作' && name === 'saveEquipment') throw Error('请更新共享工作室的 coffee 云函数后再管理器材。')
    if (response.result?.message === '未知操作' && ['retryFailedBrew','voidFailedOrder'].includes(name)) {
      throw Error('共享工作室需要更新 coffee 云函数后才能处理失败订单。')
    }
    if (!response.result || !response.result.ok) throw new Error(response.result && response.result.message || '云端未返回有效结果')
    return response.result.data
  }
  if (action === 'finishBrew' && data.observations) {
    const {samples,events,packets,...summary} = data.observations
    // Settle the ledger before uploading telemetry; retrying only reuses the settled cup.
    const result = await send(action,Object.assign({},data,{observations:summary}))
    try {
      for (const [stream, points] of [['samples',samples],['events',events]]) {
        if (!points || !points.length) continue
        const refs = []
        for (let i=0; i<points.length; i+=100) {
          refs.push(await send('saveTracePart',{id:data.id,points:points.slice(i,i+100)}))
        }
        await send('setTraceRefs',{id:data.id,stream,refs})
      }
    } catch (error) {
      throw new Error('杯次结果已保存，过程曲线未传全，可重试保存。' + error.message)
    }
    return result
  }
  if (action === 'brewDetail') {
    const result = await send(action,data)
    const obs = result.observations || {}
    for (const [stream, parts] of Object.entries(obs.trace_refs || {})) {
      const points = []
      for (const hash of parts) points.push(...await send('tracePart',{id:data.id,hash}))
      obs[stream] = points
    }
    delete obs.trace_refs
    return result
  }
  // Older shared workspaces accept the old preference write and silently discard
  // its new fields. A distinct operation lets both versions reject unsafe writes.
  if (['saveEquipment','addGrinder'].includes(action) && data.recipe_prompt !== undefined) {
    try { return await send('v2-equipment/'+action,data) } catch (err) {
      if (err.message === '未知操作') throw Error('请更新共享工作室的 coffee 云函数后再保存器材提示词。')
      throw err
    }
  }
  const c40Write = ['c40','external'].includes(data.mode) && ['saveRecipe','beginBrew'].includes(action)
  if (c40Write || ['savePreference','createProfile','saveFeedback','saveRecipe','saveBean','importBean'].includes(action)) {
    const customPreference=data.recipe_prompt!==undefined || data.bypass_percent!==undefined ||
      (data.bypass_ml!==undefined && ![0,10].includes(data.bypass_ml))
    const prefix = c40Write ? 'v2-'+data.mode+'/' : customPreference ? 'v2-pref/' : 'v2/'
    try { return await send(prefix+action,data) } catch (err) {
      if (err.message === '未知操作') throw Error('共享工作室需要更新 coffee 云函数后才能保存这次修改。')
      throw err
    }
  }
  return send(action,data)
}
const syncing = new Map()
let syncTimer
async function syncInventory(resolve) {
  const identity = await localIdentity()
  const {account} = identity
  if (syncing.has(account)) return syncing.get(account)
  clearTimeout(syncTimer)
  const work = (async () => {
    if (identity.cloudLedger) return queuedLocal(identity,'cloudLedgerSync',resolve)
    const snapshot = await queuedLocal(identity,'inventorySnapshot')
    const original = snapshot.beans.slice()
    const result = await reconcile(snapshot,resolve,account)
    await queuedLocal(identity,'mergeInventory',{snapshot,original})
    return result
  })().then(result=>{
    archive.scheduleArchive()
    return result
  }).finally(()=>{syncing.delete(account)})
  syncing.set(account,work)
  return work
}
function scheduleSync(app=getApp()) {
  if (!wx.cloud || !app?.globalData || app.globalData.cloudEnv) return
  clearTimeout(syncTimer)
  syncTimer = setTimeout(async () => {
    try { await syncing.get((await localIdentity()).account); await syncInventory() } catch (_) { /* Local changes are retried on the next sync. */ }
  },500)
}
const archive = archiveClient(queuedLocal,localIdentity)
module.exports = {requestId,syncInventory,scheduleSync,...archive}
for (const action of ['state','brewDetail','addGrinder','saveEquipment','saveBean','importBean','createOrder','updateOrder','cancelOrder','saveRecipe','beginBrew','retryFailedBrew','voidFailedOrder','finishBrew','saveFeedback','savePreference','createProfile','removeProfile','saveExperience']) {
  module.exports[action] = async (data,account) => {
    if (action==='state') await archive.initialRestore()
    const result = await call(action,data,account)
    if (['saveBean','importBean','finishBrew'].includes(action)) scheduleSync()
    if (!['state','brewDetail'].includes(action)) archive.scheduleArchive()
    return result
  }
}
