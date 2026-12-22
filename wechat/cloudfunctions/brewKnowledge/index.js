const cloud = require('wx-server-sdk')
const {createHash} = require('crypto')
const editions = require('./generated/knowledge-edition')

cloud.init({env:cloud.DYNAMIC_CURRENT_ENV})
const db = cloud.database({throwOnNotFound:false})
const appId = 'wx2b0d55cc369fb944'

const validRevision = n => Number.isSafeInteger(n) && n >= 0
const legacy = {revision:0,release:'v1.9.4',content:require('./archive-v1.9.4'),editor:''}

// Existing installations may have their own edits. Archive the actual head and
// install the supplied release once, even if two clients open it simultaneously.
async function installedEdition() {
  const head = await editions.current(db, null)
  if (head?.release) return head
  return db.runTransaction(async tx => {
    const previous = await editions.current(tx, null)
    if (previous?.release) return previous
    const old = previous || legacy
    const next = {...editions.baseline,revision:old.revision+1,publishedAt:new Date().toISOString(),
      summary:'安装 v2.0.1，恢复分段样板、豆龄和研磨依据，保留按实杯调方'}
    const table = tx.collection('brew_knowledge')
    await table.doc('r'+old.revision).set({data:{...old,release:'v1.9.4'}})
    await table.doc('current').set({data:next})
    return next
  })
}

async function snapshot(db, revision, head) {
  if (revision === head.revision) return head
  if (!validRevision(revision) || revision > head.revision) return null
  const {data} = await db.collection('brew_knowledge').doc('r'+revision).get()
  if (data?.revision !== revision || typeof data.content !== 'string') return null
  const {_id, ...edition} = data
  return edition
}

exports.main = async (event = {}) => {
  const {OPENID, APPID, SOURCE} = cloud.getWXContext()
  if (!['wx_client','wx_devtools'].includes(SOURCE) || APPID !== appId || !OPENID) return {error:'请用当前小程序的微信账号打开'}
  const code = createHash('sha256').update('brew-knowledge:'+APPID+':'+OPENID).digest('hex')
  const editor = code === process.env.KNOWLEDGE_SEVEN_CODE ? 'Seven'
    : code === process.env.KNOWLEDGE_YIYI_CODE ? '尹壹壹' : ''
  if (event.action === 'identity') return {canEdit:!!editor,code}
  if (event.action === 'read') return {edition:await installedEdition()}
  if (!editor) return {error:'只有经验库管理员可以修改'}
  const installed = await installedEdition()
  if (event.action === 'history') {
    if (event.before !== undefined && !validRevision(event.before)) return {error:'历史版本页码无效'}
    const table = db.collection('brew_knowledge')
    const page = event.before === undefined ? table : table.where({revision:db.command.lt(event.before)})
    const {data} = await page.orderBy('revision','desc')
      .field({_id:false,release:true,revision:true,editor:true,publishedAt:true,summary:true,restoredFrom:true}).limit(16).get()
    if (!data.length && event.before === undefined) return {items:[{revision:0,editor:''}],more:false}
    return {items:data.slice(0,15),more:data.length>15}
  }
  if (event.action === 'version') {
    const edition = await snapshot(db,event.revision,installed)
    return edition ? {edition} : {error:'该版本的快照不存在，请刷新版本历史'}
  }
  const restore = event.action === 'restore'
  const upgrade = event.action === 'upgrade'
  if (!restore && !upgrade && event.action !== 'publish') return {error:'未知的经验库操作'}
  if (!Number.isSafeInteger(event.expected) || event.expected < 0) return {error:'请重新读取经验库版本'}
  if (!restore && !upgrade && (typeof event.content !== 'string' || !event.content.trim() || Buffer.byteLength(event.content) > 120*1024)) {
    return {error:'正文不能为空，且须在 120 KB 以内'}
  }
  if (!restore && event.summary !== undefined && (typeof event.summary !== 'string' || event.summary.length > 120)) {
    return {error:'修改说明最多 120 字'}
  }
  return db.runTransaction(async tx => {
    const table = tx.collection('brew_knowledge')
    const old = await editions.current(tx)
    if (old.revision !== event.expected) return {conflict:true,error:'另一位管理员已更新版本。请复制修改后重新载入。'}
    let content = event.content
    let release = old.release
    const target = event.target === undefined ? old.revision-1 : event.target
    if (upgrade) {
      if (event.targetRelease !== editions.baseline.release) return {error:'启用的经验库版本与当前客户端不一致，请更新小程序后再确认。'}
      if (old.release === editions.baseline.release) return {error:'当前已是 v2.0.1'}
      release = editions.baseline.release
      content = editions.baseline.content
    } else if (restore) {
      if (!old.revision) return {error:'当前为原版，没有上一版可恢复'}
      if (!validRevision(target) || target >= old.revision) return {error:'请选择较早的版本'}
      const previous = await snapshot(tx,target,old)
      if (!previous) return {error:'目标版本未找到，当前版本已保留'}
      content = previous.content
      release = previous.release || 'v1.9.4'
    }
    if (old.content === content && old.release === release) return {error:'正文没有改动'}
    const next = {revision:old.revision+1,release,content,editor,publishedAt:new Date().toISOString()}
    if (restore) next.restoredFrom = target
    else if (upgrade) next.summary = '启用 v2.0.1，恢复分段样板、豆龄和研磨依据，保留按实杯调方'
    else if (event.summary?.trim()) next.summary = event.summary.trim()
    await table.doc('r'+old.revision).set({data:old})
    await table.doc('current').set({data:next})
    return {edition:next}
  })
}
