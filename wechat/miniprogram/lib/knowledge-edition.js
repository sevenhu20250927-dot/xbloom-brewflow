const original = require('./brew-knowledge')
const baseline = {release:'v2.0.1',revision:0,content:original,editor:''}

function activeEdition(edition = baseline) {
  return edition.release === baseline.release ? edition : {...baseline,offline:edition.offline}
}

function label(edition) {
  return (edition.release || 'v1.9.4') + (edition.revision ? ' · 修订 '+edition.revision : ' 原版')
}

// Server callers pass either the database or its transaction, with throwOnNotFound disabled.
async function current(db, fallback = baseline) {
  const {data} = await db.collection('brew_knowledge').doc('current').get()
  if (!data) return fallback
  if (!Number.isSafeInteger(data.revision) || data.revision < 1 || typeof data.content !== 'string' || !data.content.trim()) {
    throw Error('已发布经验库数据异常，请联系管理员')
  }
  const {_id, ...edition} = data
  return edition
}
module.exports = {baseline,label,current,activeEdition}
