const {label} = require('../../lib/knowledge-edition')
const {request} = require('../../lib/published-knowledge')

function describe(edition) {
  const date = edition.publishedAt && new Date(edition.publishedAt)
  const time = date && Number.isFinite(date.getTime())
    ? new Date(date.getTime()+8*3600000).toISOString().slice(0,16).replace('T',' ')+' 北京时间' : ''
  return {revision:edition.revision,title:label(edition),editor:edition.editor || '',
    time:time || (edition.revision ? '发布时间未记录' : ''),
    note:Number.isInteger(edition.restoredFrom) ? '恢复自 '+'修订 '+edition.restoredFrom : edition.summary || ''}
}

// Match complete paragraphs in order; an unmatched span is shown in its original order on each side.
function changes(before,after) {
  const left = before.split('\n'), right = after.split('\n')
  let endA = left.length, endB = right.length
  while (endA && endB && left[endA-1] === right[endB-1]) { endA--; endB-- }
  const places = new Map()
  for (let j=endB-1;j>=0;j--) {
    if (!places.has(right[j])) places.set(right[j],[])
    places.get(right[j]).push(j)
  }
  const blocks = []
  let a = 0, b = 0
  function emit(i,j) {
    if (i > a || j > b) blocks.push({removed:left.slice(a,i).join('\n'),added:right.slice(b,j).join('\n'),
      removedCount:i-a,addedCount:j-b,oldLine:a+1,newLine:b+1})
  }
  for (let i=0;i<endA;i++) {
    const matches = places.get(left[i])
    if (!matches) continue
    while (matches.length && matches[matches.length-1] < b) matches.pop()
    if (!matches.length) continue
    const j = matches.pop()
    emit(i,j)
    a=i+1; b=j+1
  }
  emit(endA,endB)
  return blocks
}

module.exports = {
  async historyPage(e) {
    if (this.data.busy) return
    const more = e?.currentTarget?.dataset?.more
    const previous = more ? this.data.historyItems : []
    this.setData({busy:true,error:'',notice:''})
    try {
      const fields = more ? {before:previous[previous.length-1].revision} : {}
      const result = await request('history',fields)
      this.setData({historyView:'list',historyItems:previous.concat(result.items.map(describe)),historyMore:result.more})
    } catch (err) { this.setData({error:err.message || '读取版本历史失败'}) }
    finally { this.setData({busy:false}) }
  },
  async showVersion(e) {
    if (this.data.busy) return
    const revision = Number(e.currentTarget.dataset.revision)
    this.setData({busy:true,error:''})
    try {
      const {edition} = await request('version',{revision})
      this.selectedEdition = edition
      this.setData({historyView:'detail',selected:describe(edition),versionText:edition.content,
        comparison:'',blocks:[],canRestore:revision < this.data.historyItems[0].revision})
    } catch (err) { this.setData({error:err.message || '读取快照失败'}) }
    finally { this.setData({busy:false}) }
  },
  async compareVersion(e) {
    if (this.data.busy) return
    const current = e.currentTarget.dataset.with === 'current'
    const selected = this.selectedEdition
    const revision = current ? this.data.historyItems[0].revision : selected.revision-1
    this.setData({busy:true,error:''})
    try {
      const other = (await request('version',{revision})).edition
      const [from,to] = current ? [selected,other] : [other,selected]
      this.setData({comparison:label(from)+' → '+label(to),blocks:changes(from.content,to.content)})
    } catch (err) { this.setData({error:err.message || '对比版本失败'}) }
    finally { this.setData({busy:false}) }
  },
  exitComparison() { this.setData({comparison:'',blocks:[]}) },
  backToHistory() { this.selectedEdition = null; this.setData({historyView:'list',versionText:'',comparison:'',blocks:[]}) }
}
