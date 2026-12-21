const {archiveValue,canReplace,traceStreams,cleanPoints} = require('./archive-safe')
const cupTables = ['recipes','brews','feedback','experiences']
const live = ['preferences','grinders','drippers','equipment','orders','order_requests','open_orders',
  ...cupTables,...cupTables.map(t=>'c40_'+t),...cupTables.map(t=>'external_'+t),'plan_selections']
// These immutable bodies can be large. Keep only unacknowledged bodies in the
// phone bank. The archive viewer fetches earlier versions directly by id.
const history = ['bean_versions','feedback_versions','plan_versions']
const keyOf = (table,id) => table+'/'+id
function canonical(v) {
  if (Array.isArray(v)) return '['+v.map(canonical).join(',')+']'
  if (!v || typeof v !== 'object') return JSON.stringify(v)
  return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}'
}
const same = (a,b) => canonical(a) === canonical(b)
// Two phone copies of one old row must generate the same snapshot id. This
// checksum is only for naming. The server compares the entire value on retry.
function snapshotId(snapshot) {
  const text = canonical(snapshot)
  let a = 0, b = 1
  for (let i=0;i<text.length;i++) {
    a = Math.imul(a ^ text.charCodeAt(i),16777619)
    b = Math.imul(b,31)+text.charCodeAt(i)|0
  }
  return snapshot.id+'-'+(a>>>0).toString(36)+'-'+(b>>>0).toString(36)
}

function archiveLedger(records,rows,files) {
  const initial = !records.archiveSync?.tracePending
  const meta = records.archiveSync || (records.archiveSync = {
    cursor:0,revisions:{},pending:{},conflicts:{},stamps:{},
    restoring:!live.some(table=>rows(table).length)
  })
  if (initial) meta.tracePending={}
  const find = (table,id) => rows(table).find(r=>String(r.id)===id)
  function put(table,row) {
    const list = rows(table,true)
    const i = list.findIndex(r=>String(r.id)===row.id)
    if (i < 0) list.push(row)
    else list[i]=row
  }
  function mark(table,id) {
    const key = keyOf(table,id)
    if (!meta.pending[key]) meta.pending[key] = true
  }
  function snapshot(table,record,source) {
    const bean = table==='beans'
    const target = bean ? 'bean_versions' : 'feedback_versions'
    const value = archiveValue(table,record)
    const id = snapshotId(value)
    const created_at = value.updated_at || value.created_at || null
    if (find(target,id)) return
    put(target,{id,created_at,snapshot:value,...(bean ? {bean_id:value.id,source} :
      {feedback_id:value.id,brew_id:value.brew_id,person_id:value.person_id,revision:value.revision || 0})})
    mark(target,id)
  }
  function changed(table,record,source='edit') {
    meta.stamps[keyOf(table,record.id)]=snapshotId(archiveValue(table,record))
    if (table!=='beans') mark(table,record.id)
    if (table==='beans' || /(^|_)feedback$/.test(table)) snapshot(table,record,source)
  }
  // Only queue a pointer and the next part number. A multi-minute stream
  // stays in its original trace file, outside the two copies of the ledger.
  function queueTraces(table,cup,streams) {
    if (cup.observations?.trace_remote) return
    for (const stream of traceStreams) {
      if (streams ? !streams[stream]?.length :
        !cup.observations?.[stream]?.length && !files.has(cup.id,stream)) continue
      const key=keyOf(table,cup.id)+'/'+stream
      if (meta.tracePending[key]===undefined) meta.tracePending[key]=0
      mark(table,cup.id)
    }
  }
  function tracePoints(cup,stream) {
    try {
      const points=files.read(cup.id,stream) || cup.observations?.[stream]
      if (Array.isArray(points)) return points
    } catch (_) { /* Leave unreadable sources queued and back up the other cups. */ }
  }
  function expectedTraces(key,cup) {
    return traceStreams.filter(stream=>{
      if (meta.tracePending[key+'/'+stream]===undefined) return false
      const points=tracePoints(cup,stream)
      // An unreadable file is still pending. A file containing only excluded
      // frames or unrecognised legacy entries will never produce a block.
      return !points || points.some(row=>cleanPoints(stream,[row]).length)
    })
  }
  function nextTrace(skip) {
    for (const [key,index] of Object.entries(meta.tracePending)) {
      const [table,brewId,stream]=key.split('/')
      if (skip.has(key) || meta.pending[keyOf(table,brewId)]) continue
      const cup=find(table,brewId)
      if (!cup) throw Error('过程记录未找到对应杯次')
      return {key,brewId,stream,index,points:tracePoints(cup,stream)}
    }
  }
  function ackTrace(key,index,done) {
    if (meta.tracePending[key]!==index) throw Error('过程记录的续传位置已变化')
    if (done) delete meta.tracePending[key]
    else meta.tracePending[key]=index+1
  }
  // The bank belongs to an already verified account. Never scan other bank
  // names, replay a domain command or infer a missing recipe/score.
  // A rollback client keeps unknown bank keys but cannot update our queue.
  // Scan on launch too, including changed scores under the same old id.
  function scan() {
    let dirty=false
    for (const table of ['beans',...live]) {
      for (const row of rows(table)) {
        const stamp=meta.stamps[keyOf(table,row.id)]
        const unchanged=stamp && stamp===snapshotId(archiveValue(table,row))
        if ((initial || !unchanged) && /(^|_)brews$/.test(table)) queueTraces(table,row)
        if (unchanged) continue
        changed(table,row,'legacy')
        dirty=true
      }
    }
    return dirty
  }
  if (initial) scan()
  function inventory(before) {
    const old = new Map(before.map(b=>[b.id,b]))
    const firstLoad = !before.length && !meta.inventoryLoaded
    meta.inventoryLoaded=true
    for (const bean of records.beans) {
      const prev = old.get(bean.id)
      if (firstLoad) {
        // A blank phone just received this card from privateInventory. It
        // must not publish a new "original" version during restoration.
        meta.stamps[keyOf('beans',bean.id)]=snapshotId(archiveValue('beans',bean))
      } else if (!prev || !same(prev,bean)) changed('beans',bean,'inventory')
    }
  }
  function capture(table,record) {
    if (!record?.id) throw Error('缺少拟方版本编号')
    const value = archiveValue(table,record)
    const old = find(table,value.id)
    if (value.input?.bean?.id) {
      value.input.bean_version_id=snapshotId(value.input.bean)
      if (value.status==='pending' || !old) snapshot('beans',value.input.bean,'inventory')
    }
    if (old && same(old,value)) return
    if (old && !canReplace(table,old,value)) throw Error('该版本已保存，请重新打开记录')
    if (table==='plan_selections') {
      const recipe = ['recipes','c40_recipes','external_recipes'].map(t=>find(t,value.recipe_id)).find(Boolean)
      if (!recipe || recipe.bean_id!==value.bean_id) throw Error('所选配方与本杯不符')
    }
    put(table,value)
    if (live.includes(table)) meta.stamps[keyOf(table,value.id)] = snapshotId(value)
    mark(table,value.id)
  }
  function batch() {
    const changes = []
    let size = 0, oversized = 0
    for (const key of Object.keys(meta.pending)) {
      if (meta.conflicts[key]) continue
      const [table,id] = key.split('/')
      const record = find(table,id)
      const value = archiveValue(table,record)
      const change = {table,id,value,expected:meta.revisions[key] || 0}
      if (/(^|_)brews$/.test(table)) {
        const traces=expectedTraces(key,record)
        if (traces.length) change.traces=traces
      }
      const estimate = JSON.stringify(change).length*3
      // The server caps the UTF-8 size of value alone. Only count bytes
      // when the conservative batch estimate cannot rule out an overflow.
      if (estimate>256*1024) {
        let bytes = 0
        for (const char of JSON.stringify(value)) {
          const cp = char.codePointAt(0)
          bytes += cp<128 ? 1 : cp<2048 ? 2 : cp<65536 ? 3 : 4
        }
        if (bytes>256*1024) { oversized++; continue }
      }
      size += estimate
      if (changes.length && size>480000) break
      // Only mutable records need a copy of the last submission. If the
      // response is lost, compare the server's value before advancing it.
      if (live.includes(table) && canReplace(table,value,value)) meta.pending[key]=value
      changes.push(change)
      if (changes.length===10) break
    }
    return {changes,oversized}
  }
  function confirm(table,id,revision,done) {
    const key = keyOf(table,id)
    meta.revisions[key] = revision
    delete meta.conflicts[key]
    if (!done) {
      meta.pending[key]=true
      return
    }
    delete meta.pending[key]
    if (history.includes(table)) {
      const list = rows(table,true)
      const i = list.findIndex(row=>row.id===id)
      if (i>=0 && !(table==='plan_versions' && list[i].status==='pending')) {
        list.splice(i,1)
        delete meta.revisions[key]
      }
    }
  }
  function restore(table,id,value,revision) {
    // Never send a restored cup through beginBrew or finishBrew. The
    // inventory ledger and its outstanding operation ids are untouched.
    if (/(^|_)brews$/.test(table)) {
      const old = find(table,id)
      if ((!old || old.restored_unsettled) && ['brewing','needs_review'].includes(value.status)) {
        value.restored_unsettled=true
      }
      const obs = {...value.observations}
      if (old?.brewer_id) value.brewer_id = old.brewer_id
      for (const k of ['trace_refs',...traceStreams]) {
        if (old?.observations?.[k]) obs[k]=old.observations[k]
      }
      if (!old?.observations?.trace_remote && old?.observations?.curve_snapshot) obs.curve_snapshot=old.observations.curve_snapshot
      if ((!old || old.observations?.trace_remote) && value.mode!=='manual') obs.trace_remote=true
      if (!obs.curve_snapshot && value.mode!=='manual' && obs.machine_completion!=='manual') obs.curve_local_only=true
      value.observations=obs
    }
    if (live.includes(table)) meta.stamps[keyOf(table,id)]=snapshotId(archiveValue(table,value))
    put(table,value)
    confirm(table,id,revision,true)
  }
  function incoming(row) {
    const {table,id,revision} = row
    const key = keyOf(table,id)
    if (!live.includes(table) || revision <= (meta.revisions[key] || 0)) return
    const value = archiveValue(table,row.value)
    if (value.id!==id) throw Error('云端档案编号不一致')
    if (meta.pending[key]) {
      const local = archiveValue(table,find(table,id))
      // The other phone may have submitted the same cup without its traces.
      if (same(local,value)) confirm(table,id,revision,!traceStreams.some(s=>meta.tracePending[key+'/'+s]!==undefined))
      else if (same(meta.pending[key],value) && canReplace(table,value,local)) confirm(table,id,revision,false)
      else {
        const cloudOnly = !canReplace(table,value,local)
        meta.conflicts[key] = {table,id,cloud:value,revision,cloudOnly}
      }
    } else restore(table,id,value,revision)
  }
  function pull(page) {
    if (!Array.isArray(page.rows) || !Number.isSafeInteger(page.after) || page.after<meta.cursor ||
      (page.more && page.after===meta.cursor)) throw Error('档案分页未获确认')
    for (const row of page.rows) {
      if (!Number.isSafeInteger(row.revision) || row.revision<=meta.cursor || row.revision>page.after ||
        row.value?.id!==row.id || !(live.includes(row.table)||history.includes(row.table))) throw Error('档案数据不完整')
      incoming(row)
    }
    meta.cursor=page.after
    if (!page.more) meta.restoring=false
  }
  function ack(changes,results) {
    if (results?.length!==changes.length) throw Error('云端未确认全部档案')
    for (const {table,id,value,expected} of changes) {
      const result = results.find(r=>r.table===table && r.id===id)
      if (!Number.isSafeInteger(result?.revision) || result.revision<1) throw Error('云端未确认本次档案')
      const current = find(table,id)
      if (!current) throw Error('本机档案已变更，请重新同步')
      const local = archiveValue(table,current)
      if (result.conflict) {
        const cloud = archiveValue(table,result.value)
        if (cloud.id!==id) throw Error('档案冲突编号不一致')
        if (table==='plan_versions' && cloud.status==='pending' && local.status!=='pending' && !expected) {
          // A pending upload reached the server but its acknowledgement was lost.
          confirm(table,id,result.revision,false)
        } else meta.conflicts[keyOf(table,id)] = {table,id,cloud,revision:result.revision,cloudOnly:!!result.cloudOnly}
      } else confirm(table,id,result.revision,same(local,value))
    }
  }
  function resolve({table,id,choice,revision}) {
    const key = keyOf(table,id)
    const c = meta.conflicts[key]
    if (!c || c.revision!==revision || !['cloud','local'].includes(choice) ||
      (choice==='local' && c.cloudOnly)) throw Error('请刷新后再核对档案')
    // The losing branch stays local for recovery. It never feeds the grinder,
    // inventory ledger, or the next recommendation.
    if (!records.archiveBackups) records.archiveBackups=[]
    records.archiveBackups.push({table,id,revision,choice,value:choice==='cloud' ? find(table,id) : c.cloud})
    if (choice==='cloud') restore(table,id,c.cloud,c.revision)
    else confirm(table,id,c.revision,false)
  }
  function status() {
    const conflictRows = Object.values(meta.conflicts).map(c=>({...c,local:archiveValue(c.table,find(c.table,c.id))}))
    const pending=Object.keys(meta.pending).length+Object.keys(meta.tracePending).length
    return {syncedAt:meta.syncedAt,pending,conflicts:conflictRows.length,conflictRows}
  }
  return {initial,meta,scan,changed,inventory,capture,batch,pull,ack,resolve,status,queueTraces,nextTrace,ackTrace}
}
const feedbackVersionId = row => snapshotId(archiveValue('feedback',row))
module.exports = {archiveLedger,feedbackVersionId}
