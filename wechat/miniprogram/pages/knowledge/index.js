const {request} = require('../../lib/published-knowledge')
const {label,baseline} = require('../../lib/knowledge-edition')
const history = require('./history.js')

Page({
  ...history,
  data:{busy:true,allowed:false,version:'',revision:0,editor:'',sections:[],section:0,query:'',
    historyView:'',historyItems:[],summary:'',rows:[],editing:false,preview:false,before:'',after:'',notice:'',error:''},
  onLoad() { this.load() },
  async load() {
    this.setData({busy:true,error:''})
    try {
      if (!(await request('identity')).canEdit) {
        this.setData({allowed:false,error:'只有经验库管理员可以打开此页'})
        return
      }
      const {edition} = await request('read')
      this.useEdition(edition)
    } catch (err) { this.setData({error:err.message || '读取失败，请稍后重试'}) }
    finally { this.setData({busy:false}) }
  },
  useEdition(edition) {
    this.lines = edition.content.split('\n')
    const sections = ['全部章节']
    let section = 0
    this.entries = this.lines.map((text,index) => {
      if (/^#{1,6}\s/.test(text)) section = sections.push(text.replace(/^#+\s*/,''))-1
      return {index,section,text}
    })
    this.setData({allowed:true,canUpgrade:edition.release!==baseline.release,version:label(edition),revision:edition.revision,editor:edition.editor,
      sections,section:0,historyView:'',versionText:'',blocks:[],historyItems:[],summary:'',editing:false,preview:false,before:'',after:''})
    this.filter()
  },
  filter() {
    const {section,query} = this.data
    const word = query.trim().toLowerCase()
    const rows = this.entries.filter(e => e.text.trim() && (!section || e.section === section) && e.text.toLowerCase().includes(word))
      .map(e => {
        const start = word ? Math.max(0,e.text.toLowerCase().indexOf(word)-16) : 0
        return {index:e.index,excerpt:(start ? '…' : '')+e.text.slice(start,start+88)}
      })
    this.setData({rows})
  },
  pickSection(e) { this.setData({section:Number(e.detail.value)}); this.filter() },
  search(e) { this.setData({query:e.detail.value}); this.filter() },
  edit(e) {
    this.index = Number(e.currentTarget.dataset.index)
    const before = this.lines[this.index]
    this.setData({before,after:before,summary:'',editing:true,preview:false,error:'',notice:''})
    wx.pageScrollTo({scrollTop:0,duration:0})
  },
  add() {
    const rows = this.entries.filter(e => !this.data.section || e.section === this.data.section)
    this.index = rows.length ? rows[rows.length-1].index+1 : this.lines.length
    this.setData({before:'',after:'',summary:'',editing:true,preview:false,error:'',notice:''})
    wx.pageScrollTo({scrollTop:0,duration:0})
  },
  input(e) { this.setData({after:e.detail.value,preview:false}) },
  preview() {
    const after = this.data.after.trimEnd()
    if (after === this.data.before) { this.setData({error:'正文没有改动'}); return }
    this.setData({after,preview:true,error:''})
  },
  resume() { this.setData({preview:false}) },
  close() { this.setData({editing:false,preview:false,error:''}) },
  copy() { wx.setClipboardData({data:this.data.after}) },
  summaryInput(e) { this.setData({summary:e.detail.value}) },
  async publish() {
    if (this.data.busy || !this.data.preview) return
    const lines = this.lines.slice()
    const replacement = this.data.after.trimEnd()
    lines.splice(this.index,this.data.before ? 1 : 0,...(replacement ? replacement.split('\n') : []))
    await this.write('publish',{content:lines.join('\n'),summary:this.data.summary})
  },
  async upgrade() {
    const answer = await wx.showModal({title:'启用 '+baseline.release+'？',content:'以新版完整正文替换当前内容。当前修订会保存到版本历史，可随时恢复。',confirmText:'启用新版'})
    if (answer.confirm) await this.write('upgrade',{targetRelease:baseline.release})
  },
  async restore() {
    if (this.data.busy) return
    const detail = this.data.historyView === 'detail'
    const version = detail ? this.data.historyItems[0].revision : this.data.revision
    const target = detail ? this.selectedEdition.revision : version-1
    if (target < 0 || target >= version) return
    const answer = await wx.showModal({title:'恢复这个版本？',content:'将修订 '+target+' 的正文发布为修订 '+(version+1)+'。历史版本会保留。',confirmText:'恢复'})
    if (answer.confirm) await this.write('restore',{expected:version,target})
  },
  async write(action, fields) {
    if (this.data.busy) return
    this.setData({busy:true,error:'',notice:''})
    try {
      const {edition} = await request(action,{expected:this.data.revision,...fields})
      this.useEdition(edition)
      this.setData({notice:'已发布 '+label(edition)})
    } catch (err) { this.setData({error:err.message || '发布状态未确认，请重新载入核对版本。'}) }
    finally { this.setData({busy:false}) }
  }
})
