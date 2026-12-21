const cloud = require('wx-server-sdk')
const {createHash} = require('crypto')
const {isDeepStrictEqual: same} = require('util')
const {archiveValue,canReplace,planKeys,traceStreams,cleanPoints} = require('./archive-safe')

cloud.init({env:cloud.DYNAMIC_CURRENT_ENV})
const db = cloud.database({throwOnNotFound:false})
const collection = 'private_archive'
const appId = 'wx2b0d55cc369fb944'
const hash = text => createHash('sha256').update(text).digest('hex')
const key = (owner,table,id) => hash(owner+'|'+table+'|'+id).slice(0,32)
const validAccount = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const validId = s => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(s) &&
  !['__proto__','constructor','prototype'].includes(s)
const revision = n => Number.isSafeInteger(n) && n >= 0
const tables = new Set(['orders','order_requests','open_orders','preferences','equipment','grinders','drippers',
  'plan_versions','plan_selections','bean_versions','feedback_versions',
  ...['','c40_','external_'].flatMap(prefix=>['recipes','brews','feedback','experiences'].map(t=>prefix+t))])
const summaryKeys = new Set([...planKeys,'status','model','error','failure_stage','recipe_id'])
const history = ['plan_versions','bean_versions','feedback_versions']

class ArchiveError extends Error {}
function check(ok,message) {
  if (!ok) throw new ArchiveError(message)
}

function validate({table,id,value,expected,traces}) {
  check(tables.has(table) && validId(id) && value?.id === id && revision(expected),'档案编号或版本无效')
  if (traces !== undefined) check(/(^|_)brews$/.test(table) && Array.isArray(traces) &&
    traces.length <= traceStreams.length && traces.every(name=>traceStreams.includes(name)),'过程记录类型无效')
  check(Buffer.byteLength(JSON.stringify(value)) <= 256*1024,'单条档案超过 256 KB')
  check(same(archiveValue(table,value),value),'包含不允许归档的内容，请更新小程序后重试')
  if (table === 'plan_versions') {
    check(['pending','succeeded','failed'].includes(value.status) && validId(value.order_id) &&
      validId(value.bean_id) && revision(value.order_revision),'拟方版本无效')
  } else if (table === 'plan_selections') {
    check(validId(value.version_id) && validId(value.recipe_id) && validId(value.order_id),'选版关联无效')
  } else if (table === 'bean_versions' || table === 'feedback_versions') {
    const ref = table === 'bean_versions' ? value.bean_id : value.feedback_id
    check(validId(ref) && value.snapshot?.id === ref,'快照与原记录不符')
  }
}

// Project out detail in the database. The two names identify drafts without an order on this device.
function split(table,record) {
  if (table !== 'plan_versions') return {value:record}
  const value = {}, detail = {}
  for (const [name,field] of Object.entries(record)) {
    if (summaryKeys.has(name)) value[name] = field
    else detail[name] = field
  }
  const input = record.input
  if (input?.person_name || input?.bean?.name) {
    value.input = {}
    if (input.person_name) value.input.person_name = input.person_name
    if (input.bean?.name) value.input.bean = {name:input.bean.name}
  }
  return {value,detail}
}
const full = row => row.detail ? {...row.value,...row.detail} : row.value

// One indexed relation per entry lets the reader open a single order, bean or cup
// without paging through the account's entire history. Never accept it from the caller.
function scope(table,value) {
  if (table === 'orders') return 'orderId/'+value.id
  if (table === 'bean_versions') return 'beanId/'+value.bean_id
  if (value.order_id && !['order_requests','open_orders'].includes(table)) return 'orderId/'+value.order_id
  if (value.brew_id) return 'brewId/'+value.brew_id
}

async function read(store,owner,table,id) {
  const {data:[data]} = await store.collection(collection).where({_id:key(owner,table,id)}).limit(1).get()
  if (data) check(data.owner === owner && data.table === table && data.id === id,'档案归属不符')
  return data
}
async function header(store,owner) {
  return await read(store,owner,'account',owner) || {owner,table:'account',id:owner,latest:0,sharing:false}
}
async function saveHeader(store,{owner,latest,sharing}) {
  const updatedAt = new Date().toISOString()
  const data = {owner,table:'account',id:owner,latest,sharing,updatedAt}
  await store.collection(collection).doc(key(owner,'account',owner)).set({data})
}

async function commit(owner,changes) {
  check(Array.isArray(changes) && changes.length > 0 && changes.length <= 10,'请每批提交 1–10 条档案')
  changes.forEach(validate)
  check(new Set(changes.map(c=>c.table+'|'+c.id)).size === changes.length,'同批档案编号重复')
  return db.runTransaction(async tx=>{
    const head = await header(tx,owner)
    const results = []
    let latest = head.latest
    for (const {table,id,value:submitted,expected,traces} of changes) {
      const old = await read(tx,owner,table,id)
      const current = old ? full(old) : null
      // An older phone can settle a cup without knowing its filter. Keep both the result and the filter.
      const value = /(^|_)brews$/.test(table) && current?.observations?.filter && submitted.observations?.filter === undefined
        ? {...submitted,observations:{...submitted.observations,filter:current.observations.filter}} : submitted
      const result = {table,id,revision:old?.revision || 0}
      results.push(result)
      // Two devices can independently recover the same initial bean at different times.
      if (same(current,value) || (table === 'bean_versions' && current?.bean_id === value.bean_id &&
          same(current.snapshot,value.snapshot))) {
        if (traces?.length) await expectTraces(tx,owner,id,traces)
        continue
      }
      const cloudOnly = !!old && !canReplace(table,current,value)
      if (expected !== result.revision || cloudOnly) {
        Object.assign(result,{conflict:true,cloudOnly,value:current})
        continue
      }
      result.revision = ++latest
      const data = {owner,...result,...split(table,value)}
      const link = scope(table,value)
      if (link) data.scope = link
      if (traces?.length) await expectTraces(tx,owner,id,traces)
      await tx.collection(collection).doc(key(owner,table,id)).set({data})
    }
    if (latest !== head.latest) await saveHeader(tx,{...head,latest})
    return {results,sharing:head.sharing}
  })
}

async function audit(actor,action,access) {
  await db.collection(collection).add({data:{actor,action,access,accessedAt:new Date().toISOString()}})
}

// These documents have no business revision, so neither the catalog nor device
// recovery fetches their data. A stream is readable only after its last part.
const partId = (brewId,stream,index) => brewId+'/'+stream+'/'+index
// Register each source in the cup transaction. The first block supplies the
// total. Retrying an old cup can add a source but never reset received blocks.
async function expectTraces(tx,owner,id,traces) {
  const current = await read(tx,owner,'trace_index',id)
  const streams = {...current?.streams}
  if (traces.every(name=>streams[name])) return
  for (const name of traces) if (!streams[name]) streams[name]={received:0}
  await tx.collection(collection).doc(key(owner,'trace_index',id)).set({data:{owner,table:'trace_index',id,streams}})
}
async function traceIndex(store,owner,brewId) {
  check(validId(brewId),'杯次编号无效')
  const brew = await read(store,owner,'brews',brewId) || await read(store,owner,'c40_brews',brewId) ||
    await read(store,owner,'external_brews',brewId)
  check(brew,'请先同步本账号的杯次记录')
  const current = await read(store,owner,'trace_index',brewId)
  return current?.streams || {}
}
async function putTrace(owner,{brewId,stream,index,total,points}) {
  check(traceStreams.includes(stream) && revision(index) && Number.isSafeInteger(total) && index < total,
    '过程记录分块编号无效')
  check(Array.isArray(points) && points.length > 0 && points.length <= 200 &&
    Buffer.byteLength(JSON.stringify(points)) <= 128*1024,'每块限 1–200 条、128 KiB 以内')
  check(same(cleanPoints(stream,points),points),'过程记录包含无效或不可上传的内容')
  return db.runTransaction(async tx=>{
    const streams = await traceIndex(tx,owner,brewId)
    const progress = streams[stream] || {received:0}
    check((!progress.received || progress.total === total) && index <= progress.received,'分块总数或上传顺序与已有记录不符')
    const id = partId(brewId,stream,index)
    if (index < progress.received) {
      const saved = await read(tx,owner,'trace_part',id)
      check(same(saved?.points,points),'已保存的过程记录不可覆盖')
      return {index}
    }
    const rows = tx.collection(collection)
    await rows.doc(key(owner,'trace_part',id)).set({data:{owner,table:'trace_part',id,points}})
    const next = {...streams,[stream]:{total,received:index+1}}
    await rows.doc(key(owner,'trace_index',brewId)).set({data:{owner,table:'trace_index',id:brewId,streams:next}})
    return {index}
  })
}
async function trace(owner,{brewId,stream,index}) {
  const progress = await traceIndex(db,owner,brewId)
  if (stream === undefined && index === undefined) {
    const streams = {}
    let pending = false
    for (const [name,{total,received}] of Object.entries(progress)) {
      if (received === total) streams[name] = total
      else pending = true
    }
    return {streams,pending}
  }
  check(traceStreams.includes(stream) && revision(index),'过程记录分块编号无效')
  const entry = progress[stream]
  check(entry && entry.received === entry.total && index < entry.total,'过程记录未传齐或分块不存在')
  const part = await read(db,owner,'trace_part',partId(brewId,stream,index))
  check(part,'过程记录分块缺失')
  return {index,points:part.points}
}

async function users(actor,after = '') {
  check(after === '' || validAccount(after),'账号页码无效')
  const filter = {sharing:true}
  if (after) filter.owner = db.command.gt(after)
  const {data} = await db.collection(collection).where(filter).orderBy('owner','asc').limit(21).get()
  const users = data.slice(0,20).map(({owner,updatedAt})=>({account:owner,updatedAt}))
  await audit(actor,'users',{accounts:users.map(u=>u.account)})
  return {users,after:data.length > 20 ? users[19].account : ''}
}
async function list(owner,event,latest) {
  const {after=0,newest,restore,target,kind} = event
  check(revision(after),'档案页码无效')
  const filter = {owner,revision:newest && after ? db.command.lt(after) : db.command.gt(after)}
  const refs = ['orderId','beanId','brewId'].filter(k=>event[k] !== undefined)
  check(refs.length <= 1 && refs.every(k=>validId(event[k])),'请选择一笔订单、一袋豆或一个杯次')
  if (kind === 'orders' && event.beanId) filter['value.bean_id'] = event.beanId
  else if (refs.length) filter.scope = refs[0]+'/'+event[refs[0]]
  if (kind) {
    check(['orders','beans'].includes(kind),'请选择订单或豆卡')
    filter.table = kind === 'orders' ? 'orders' : 'bean_versions'
  }
  if (restore) {
    check(!target && !newest && !refs.length && !kind,'只可恢复当前微信的个人档案')
    filter.table = db.command.nin(history)
  }
  const {data} = await db.collection(collection).where(filter)
    .orderBy('revision',newest ? 'desc' : 'asc').field({_id:false,table:true,id:true,value:true,revision:true}).limit(21).get()
  const rows = []
  let bytes = 0
  for (const {table,id,value,revision} of data) {
    bytes += Buffer.byteLength(JSON.stringify(value))
    if (rows.length === 20 || (rows.length && bytes > 512*1024)) break
    rows.push({table,id,value,revision})
  }
  const more = rows.length < data.length
  const cursor = rows.length ? rows[rows.length-1].revision : after
  return {rows,after:restore && !more ? Math.max(cursor,latest) : cursor,more}
}

async function handle(account,canReview,event) {
  const {action,target} = event
  if (target !== undefined) {
    check(canReview && validAccount(target) && ['list','detail','trace'].includes(action),'无权查看或修改此账号的档案')
  }
  if (action === 'users') {
    check(canReview,'无权查看授权账号')
    return users(account,event.after)
  }
  if (action === 'commit') return commit(account,event.changes)
  if (action === 'putTrace') return putTrace(account,event)
  if (action === 'share') {
    check(typeof event.enabled === 'boolean','请选择是否授权查看')
    return db.runTransaction(async tx=>{
      const head = await header(tx,account)
      if (head.sharing !== event.enabled) await saveHeader(tx,{...head,sharing:event.enabled})
      return {sharing:event.enabled}
    })
  }
  const owner = target || account
  const {sharing,latest} = await header(db,owner)
  if (target) check(sharing,'此账号未授权查看或已撤回授权')
  if (action === 'status') return {sharing}
  if (action === 'trace') {
    const result = await trace(owner,event)
    if (owner !== account) {
      const {brewId,stream,index} = event
      await audit(account,action,{target,brewId,...(stream ? {stream,index} : {})})
    }
    return result
  }
  if (action === 'list') {
    const page = await list(owner,event,latest)
    if (target) await audit(account,action,{target,rows:page.rows.map(({table,id,revision})=>({table,id,revision}))})
    return target ? page : {...page,sharing}
  }
  check(action === 'detail' && tables.has(event.table) && validId(event.id),'档案操作无效')
  let row = await read(db,owner,event.table,event.id)
  // Old selections identify the recipe by id alone. Follow the local store's lookup order.
  if (!row && event.table === 'recipes') {
    row = await read(db,owner,'c40_recipes',event.id) || await read(db,owner,'external_recipes',event.id)
  }
  check(row,'档案记录不存在')
  if (target) await audit(account,action,{target,table:row.table,id:row.id,revision:row.revision})
  return {table:row.table,value:full(row),revision:row.revision}
}

exports.main = async (event = {}) => {
  try {
    const {OPENID,APPID,SOURCE} = cloud.getWXContext()
    check(OPENID && APPID === appId && ['wx_client','wx_devtools'].includes(SOURCE),'请用当前小程序的微信账号打开')
    const account = hash(OPENID)
    check(event.expectedAccount === account,'同步账号已改变，请重新打开小程序')
    const canReview = hash('brew-knowledge:'+APPID+':'+OPENID) === process.env.KNOWLEDGE_SEVEN_CODE
    const result = await handle(account,canReview,event)
    return {ok:true,account,canReview,...result}
  } catch (error) {
    return {ok:false,message:error instanceof ArchiveError ? error.message : '私人档案暂时不可用，请稍后重试'}
  }
}
