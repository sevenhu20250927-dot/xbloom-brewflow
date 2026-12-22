const config = require('../config')
const {traceStreams,cleanPoints} = require('./archive-safe')

function traceParts(stream,points) {
  const parts=[]
  let batch=[], size=0
  for (const row of cleanPoints(stream,points)) {
    // Keep the same boundaries on retries. Three bytes per UTF-16 code unit
    // bounds non-ASCII JSON without requiring TextEncoder on older phones.
    const length=JSON.stringify(row).length+1
    if (batch.length===200 || size+length>42000) {
      parts.push(batch)
      batch=[]
      size=0
    }
    batch.push(row)
    size+=length
  }
  if (batch.length) parts.push(batch)
  return parts
}

// The network never holds the local write queue. Each callback opens the
// current bank again, so an intervening edit survives a slow acknowledgement.
function archiveClient(queuedLocal,identity) {
  const running = new Map()
  const errors = new Map()
  let timer, restoring
  const enabled = (app=getApp()) => !!config.cloudEnv && !config.useSharedWorkspace && !!app?.globalData && !app.globalData.cloudEnv
  const local = (who,fn) => queuedLocal(who,'archive',fn)
  async function remote(who,action,params={}) {
    if (!enabled()) throw Error('仅私人模式可使用个人云档案')
    let reply
    try {
      const response = await wx.cloud.callFunction({config:{env:config.cloudEnv},name:'privateArchive',
        data:{...params,action,expectedAccount:who.account}})
      reply=response.result
    } catch (_) { throw Error('暂时连不上个人云档案，请联网后重试') }
    if (!reply?.ok) throw Error(reply?.message || '个人云档案暂时不可用')
    if (reply.account!==who.account) throw Error('微信账号已变化，已暂停同步')
    return reply
  }
  async function pull(who) {
    let after = await local(who,a=>({value:a.meta.cursor}))
    let more
    do {
      const page=await remote(who,'list',{after,restore:true})
      await local(who,a=>{
        const write = a.meta.restoring || page.after!==after
        a.pull(page)
        return {write}
      })
      after=page.after
      more=page.more
    } while (more)
  }
  async function pushTraces(who) {
    const unreadable=new Set()
    for (;;) {
      const next=await local(who,a=>({value:a.nextTrace(unreadable)}))
      if (!next) break
      const {key,brewId,stream,index,points}=next
      if (!points) { unreadable.add(key); continue }
      const parts=traceParts(stream,points)
      const confirm=(position,done)=>local(who,a=>{
        a.ackTrace(key,position,done)
        return {write:true}
      })
      // Old files can contain only an excluded info frame or an unsupported
      // point shape. Never turn such content into invented observations.
      if (!parts.length && !index) { await confirm(0,true); continue }
      if (index>=parts.length) { unreadable.add(key); continue }
      for (let i=index;i<parts.length;i++) {
        const reply=await remote(who,'putTrace',{brewId,stream,index:i,total:parts.length,points:parts[i]})
        if (reply.index!==i) throw Error('云端未确认过程记录，请重新同步')
        await confirm(i,i===parts.length-1)
      }
    }
    if (unreadable.size) throw Error('部分本机过程文件读取失败，其他记录已继续同步。请保留原设备上的记录。')
  }
  async function readTrace(who,params,streams) {
    const info=await remote(who,'trace',params)
    const result={samples:[],events:[],packets:[],pending:!!info.pending}
    for (const stream of streams) {
      const total=info.streams[stream] ?? 0
      if (!Number.isSafeInteger(total) || total<0) throw Error('云端过程记录数量异常')
      for (let index=0;index<total;index++) {
        const part=await remote(who,'trace',{...params,stream,index})
        if (part.index!==index || !part.points?.length || !Array.isArray(part.points) || part.points.length>200) {
          throw Error('云端过程记录不完整，请重新打开本杯')
        }
        result[stream].push(...part.points)
      }
    }
    return result
  }
  async function loadCupTrace(who,cup) {
    // The normal record view needs the graph and event log only. Detailed
    // frames are fetched separately from the read-only diagnostic view.
    const obs=cup.observations
    try {
      const streams=['samples','events'].filter(k=>!obs[k]?.length)
      const trace=await readTrace(who,{brewId:cup.id},streams)
      for (const k of streams) if (trace[k].length) obs[k]=trace[k]
      if (obs.samples?.length) delete obs.curve_local_only
      if (trace.pending) obs.trace_error='部分过程记录仍在同步，请稍后重新打开本杯。'
    } catch (_) {
      obs.trace_error='暂时无法读取云端过程记录，联网后重新打开本杯即可重试。'
    }
  }
  async function push(who) {
    for (;;) {
      const {changes,oversized} = await local(who,a=>{
        const batch=a.batch()
        return {value:batch,write:batch.changes.length>0}
      })
      if (!changes.length) {
        await pushTraces(who)
        if (oversized) throw Error(oversized+' 条档案超过单条 256 KiB 上限，仍在本机待同步。请保留原设备上的记录。')
        break
      }
      const {results} = await remote(who,'commit',{changes})
      await local(who,a=>{
        a.ack(changes,results)
        return {write:true}
      })
    }
    return local(who,a=>{
      if (!a.status().pending) a.meta.syncedAt=new Date().toISOString()
      return {write:true,value:a.status()}
    })
  }
  async function syncArchive() {
    if (!enabled()) return {enabled:false}
    return start(await identity())
  }
  function start(who) {
    const account = who.account
    if (running.has(account)) return running.get(account).work
    const ready = pull(who)
    const work = ready.then(()=>push(who)).then(result=>{
      errors.delete(account)
      return result
    }).catch(err=>{
      errors.set(account,err.message)
      throw err
    }).finally(()=>running.delete(account))
    running.set(account,{ready,work})
    return work
  }
  function scheduleArchive() {
    if (!wx.cloud || !enabled()) return
    clearTimeout(timer)
    timer=setTimeout(async ()=>{
      try {
        if (typeof wx==='undefined' || !wx.cloud) return
        const who=await identity()
        await running.get(who.account)?.work
        await syncArchive()
      } catch (_) { /* Durable pending entries retry on resume/reconnect. */ }
    },400)
  }
  function resumeArchive(app) {
    if (!wx.cloud || !enabled(app)) return
    // Existing phones can read their ledger immediately. Only a blank device
    // waits for the initial pull before showing an empty order or profile list.
    restoring = identity().then(async who=>{
      const blank = await local(who,a=>({write:!a.initial && a.scan(),value:a.meta.restoring}))
      start(who).catch(()=>{})
      if (blank) await running.get(who.account)?.ready
    }).catch(()=>{})
  }
  async function archiveStatus() {
    if (!enabled()) return {enabled:false}
    const who=await identity()
    const state=await local(who,a=>({value:a.status()}))
    try {
      const {sharing,canReview}=await remote(who,'status')
      return {enabled:true,...state,sharing,canReview,error:errors.get(who.account) || ''}
    } catch (err) {
      return {enabled:true,...state,sharing:null,canReview:false,error:err.message}
    }
  }
  async function resolveArchive(decision) {
    if (!enabled()) throw Error('请在私人模式下核对档案')
    const who=await identity()
    await running.get(who.account)?.work
    await local(who,a=>{
      a.resolve(decision)
      return {write:true}
    })
    return syncArchive()
  }
  async function capture(action,record,account) {
    if (getApp().globalData.cloudEnv) return
    const who=await identity()
    if (!account || account!==who.account) throw Error('当前微信账号已改变，请重新打开制作台')
    await queuedLocal(who,action,record)
    scheduleArchive()
  }
  const read = action => async (params={}) => remote(await identity(),action,params)
  return {
    resumeArchive,scheduleArchive,syncArchive,archiveStatus,resolveArchive,initialRestore:()=>restoring,
    savePlanVersion:(row,account)=>capture('savePlanVersion',row,account),
    savePlanSelection:(row,account)=>capture('savePlanSelection',row,account),
    archiveUsers:read('users'),archivePage:read('list'),archiveDetail:read('detail'),
    loadCupTrace,
    archiveTrace:async params=>readTrace(await identity(),params,traceStreams),
    setArchiveSharing:async enabled=>remote(await identity(),'share',{enabled})
  }
}
module.exports = {archiveClient}
