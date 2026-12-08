const store = require('../../lib/store')

const labels = { brewing: '制作中', completed: '已完成', failed: '制作失败', needs_review: '待现场核对' }
const modes = { xbloom: 'xBloom 全机器', grind_own: '自行研磨＋xBloom', manual: '全手冲' }
const same = (a,b) => a != null && b != null && String(a) === String(b)
const get = (rows,id) => rows.find(row => same(row.id,id))
const errorText = err => err && (err.message || err.errMsg) || String(err)
function timeLabel(value) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  return [date.getMonth() + 1, date.getDate()].join('/') + ' ' +
    [date.getHours(),date.getMinutes()].map(v => String(v).padStart(2,'0')).join(':')
}
function asLines(items) {
  return (items || []).map(item => typeof item === 'string' ? item :
    [item.title || item.source, item.excerpt].filter(Boolean).join(' · '))
}

Page({
  data: { loading:true, busy:'', error:'', notice:'', rows:[], detail:null, recipe:null, reasons:[],
    evidence:[], samples:[], events:[], showEvents:false, section:'', tasteOpen:false, canTaste:false, isOperator:false,
    people:[], personIndex:0, score:'', words:'', nextIdea:'', revision:0, experience:'', experiences:[] },
  onLoad(query) {
    this.requestedId = query && query.brew_id
    this.requestedTaste = !!this.requestedId && query.taste === '1'
    this.reload()
  },
  onShow() {
    if (this.returningFromReconcile) {
      this.returningFromReconcile = false
      this.reload()
    }
  },
  reconcileCup() {
    const detail = this.data.detail
    if (this.data.isOperator && detail?.canReconcile) {
      wx.navigateTo({url:'/pages/studio/index?brew_id='+encodeURIComponent(detail.id),
        success:() => { this.returningFromReconcile = true }})
    }
  },
  async reload() {
    this.setData({ loading:true, error:'' })
    try {
      this.snapshot = await store.state()
      const state = this.snapshot
      const isOperator = state.viewer.role === 'operator'
      const rows = state.brews.map(b => ({ id:b.id, name:get(state.beans,b.bean_id)?.name || '咖啡',
        when:timeLabel(b.created_at), statusLabel:labels[b.status] || b.status }))
      const people = state.people.filter(person => isOperator || same(person.id,state.viewer.person_id))
      this.setData({ rows, people, isOperator, loading:false })
      const id = this.requestedId || this.data.detail?.id
      if (id) { this.requestedId = null; await this.open(id) }
    } catch (err) { this.setData({ loading:false, error:errorText(err) }) }
  },
  openRow(e) { return this.open(e.currentTarget.dataset.id) },
  async open(id) {
    const seq = this.sequence = (this.sequence || 0) + 1
    this.setData({ busy:'读取记录', notice:'', error:'' })
    try {
      const state = this.snapshot
      const detail = await store.brewDetail({id})
      if (this.sequence !== seq) return
      const obs = detail.observations || {}
      const recipe = get(state.recipes, detail.recipe_id) || null
      const personId = get(state.orders,detail.order_id)?.person_id || detail.person_id || state.viewer.person_id
      const people = state.people.filter(p => !p.archived || same(p.id,personId) || state.feedback.some(f => same(f.person_id,p.id) && same(f.brew_id,id)))
      const personIndex = Math.max(0,people.findIndex(p => same(p.id,personId)))
      const experiences = state.experiences.filter(x => same(x.brew_id, id))
      const summary = { id:detail.id, bean:get(state.beans,detail.bean_id)?.name || '咖啡', when:timeLabel(detail.created_at),
        status:labels[detail.status] || detail.status, mode:modes[detail.mode] || detail.mode,
        canReconcile:['brewing','needs_review'].includes(detail.status),
        consumption:detail.consumption_g == null ? '未记录' : detail.consumption_g + ' g',
        note:obs.note || '', dripper:obs.dripper || '', completion:obs.machine_completion === 'program_ended' ?
          '收到设备程序结束信号' : obs.machine_completion === 'manual' ? '手冲人工记录' : obs.machine_completion === 'unconfirmed' ? '机器结束未确认' : '' }
      this.setData({ detail:summary, people, recipe, canTaste:people.length > 0 && ['completed','needs_review'].includes(detail.status),
        samples:obs.samples || [], events:obs.events || [], showEvents:false, section:'', reasons:asLines(recipe?.rationale),
        evidence:asLines(recipe?.evidence), personIndex, experiences, experience:'' })
      this.loadFeedback(personIndex)
      if (this.requestedTaste && this.data.canTaste && !this.data.archived) this.openTaste()
      this.requestedTaste = false
    } catch (err) {
      if (this.sequence === seq) this.setData({ error:errorText(err) })
    } finally { if (this.sequence === seq) this.setData({ busy:'' }) }
  },
  back() { this.setData({ detail:null, notice:'', error:'' }) },
  toggleEvents() { this.setData({ showEvents:!this.data.showEvents }) },
  toggleSection(e) {
    const section = e.currentTarget.dataset.section
    this.setData({section:this.data.section === section ? '' : section, showEvents:false})
  },
  openTaste() { this.setData({tasteOpen:true}) },
  choosePerson(e) { this.loadFeedback(Number(e.detail.value)) },
  loadFeedback(index) {
    const person = this.data.people[index]
    const previous = this.snapshot.feedback.find(f => same(f.brew_id,this.data.detail?.id) && same(f.person_id,person?.id))
    this.setData({ personIndex:index, archived:!!person?.archived, tasteOpen:false, score:previous?.score == null ? '' : String(previous.score),
      words:previous?.text || '', nextIdea:previous?.next_idea || '', revision:previous?.revision || 0, notice:'', error:'' })
  },
  editScore(e) { this.setData({ score:e.detail.value }) },
  editWords(e) { this.setData({ words:e.detail.value }) },
  editNext(e) { this.setData({ nextIdea:e.detail.value }) },
  editExperience(e) { this.setData({ experience:e.detail.value }) },
  async saveFeedback() {
    if (this.data.busy || this.data.archived || !this.data.canTaste) return
    this.setData({ busy:'保存反馈', error:'', notice:'' })
    try {
      const score = this.data.score.trim() ? Number(this.data.score) : null
      if (score != null && (!Number.isFinite(score) || score < 0 || score > 10)) throw Error('评分范围是 0–10。')
      if (score == null && !this.data.words.trim() && !this.data.nextIdea.trim()) throw Error('请填写评分、感受或下次想法中的一项。')
      const person = this.data.people[this.data.personIndex]
      const saved = await store.saveFeedback({ brew_id:this.data.detail.id, person_id:person.id,
        score,text:this.data.words,next_idea:this.data.nextIdea,revision:this.data.revision })
      this.snapshot.feedback = this.snapshot.feedback.filter(f => !(same(f.brew_id,saved.brew_id) && same(f.person_id,saved.person_id)))
      this.snapshot.feedback.push(saved)
      this.setData({ revision:saved.revision, tasteOpen:false, notice:person.name + '的品饮反馈已保存' })
    } catch (err) { this.setData({ error:errorText(err) }) }
    finally { this.setData({ busy:'' }) }
  },
  async saveExperience() {
    if (this.data.busy || !this.data.isOperator) return
    this.setData({ busy:'保存经验', error:'', notice:'' })
    try {
      const note = this.data.experience.trim()
      if (!note) throw Error('请写下本杯值得保留的经验。')
      const saved = await store.saveExperience({ brew_id:this.data.detail.id,text:note })
      this.snapshot.experiences.push(saved)
      this.setData({ experiences:[saved,...this.data.experiences],experience:'',notice:'经验已关联本杯和这支豆' })
    } catch (err) { this.setData({ error:errorText(err) }) }
    finally { this.setData({ busy:'' }) }
  },
})
