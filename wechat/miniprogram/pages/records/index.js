const mills = require('../../lib/grinders')
const {tastingGrind} = require('../../lib/local-store')
const store = require('../../lib/store')
const {pageOf,chartPage} = require('./index.trace.js')
const {category} = require('../../lib/menu-daily')
const {choices,scenarios,tastingOptions,validateFeedback} = require('../../lib/cup-feedback')
const options = labels => Object.entries(labels).map(([value,label])=>({value,label}))
const tasteOptions = Object.fromEntries(Object.entries(choices).map(([key,labels])=>[key,options(labels)]))
const recordDefectOrder = ['sour','thin','bitter','muddy','astringent']
const recordDetails = {
  sour:{sharp_nosweet:'偏尖、甜感不足',warm_sweet:'酸明显，放温后有甜感'},
  thin:{empty:'水感重',finish:'余韵短'},
  bitter:{mouth:'喝时就苦',finish:'咽后才苦'},
  astringent:{},
  muddy:{mouth:'整体有杂味，干净度欠佳',stale:'余韵杂'}
}
const recordGuide = {
  sour:'等咖啡温一点再尝，看酸是否仍然发尖，或者甜感有没有出来。',
  thin:'咖啡含在嘴里就觉得像水，选「水感重」。喝的时候有味道，咽下后很快消失，选「余韵短」。',
  bitter:'咖啡还在嘴里就觉得苦，选「喝时就苦」。前面喝着舒服，咽下后才觉得苦，选「咽后才苦」。',
  astringent:'像喝浓茶后嘴里发干、舌面发紧。涩可以结合苦味和排水一起判断。如果没有明显的过萃迹象，涩感也可能和豆子本身的品质有关。',
  muddy:'从喝的时候就觉得味道不干净，选第一项。前面味道清楚，咽下后才有杂味，选「余韵杂」。'
}
function tasteForm(saved = {}) {
  const detail = {...saved.defect_detail}
  const legacyWarmSour = detail.sour==='sharp' && saved.cooling==='sweeter'
  if (legacyWarmSour) detail.sour='warm_sweet'
  return {concentration:saved.concentration || '', verdict:saved.verdict || '', defects:saved.defects || [],
    defect_detail:detail, note:saved.note || '', positive:saved.positive || '',finish_goal:saved.finish_goal === true,
    drainage:saved.drainage || '',cooling:legacyWarmSour ? '' : saved.cooling || '',
    direction:saved.direction || '',improvement:saved.improvement || ''}
}
function describeTaste(form) {
  if (!form.verdict) return []
  const words = [choices.concentration[form.concentration],choices.verdict[form.verdict],choices.positive[form.positive]]
  for (const defect of form.defects) {
    const value = form.defect_detail[defect]
    const detail = recordDetails[defect]?.[value] || tastingOptions[defect]?.[value] || scenarios[defect]?.[value]
    words.push(detail && value!=='unknown' ? choices.defects[defect]+' · '+detail : choices.defects[defect])
  }
  const cooling = form.defect_detail.sour==='warm_sweet' && form.cooling==='sweeter' ? '' : choices.cooling[form.cooling]
  words.push(choices.drainage[form.drainage],cooling,choices.direction[form.direction],choices.improvement[form.improvement])
  if (form.finish_goal) words.push('希望收尾更干净')
  return words.filter(Boolean)
}

const labels = { brewing: '制作中', completed: '已完成', failed: '制作失败', needs_review: '待现场核对' }
const modes = { xbloom: 'xBloom 全机器', grind_own: '自行研磨＋xBloom', c40: 'C40 自研磨＋xBloom', external:'自研磨＋xBloom', manual: '全手冲' }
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
    evidence:[], samples:[], events:null, showEvents:false, section:'', tasteOpen:false, tasteGuide:'', canTaste:false, isOperator:false,
    people:[], personIndex:0, tasteOptions, tasteForm:tasteForm(), defectRows:[], tasteWords:[], olderTaste:null,
    hasTaste:false, conflict:false, comparable:false, revision:0, experience:'', experiences:[] },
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
    if (this.data.isOperator && (detail?.canReconcile || detail?.failedOrder)) {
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
      const rows = state.brews.map(b => {
        const bean = get(state.beans,b.bean_id)
        return {id:b.id, name:bean?.name || '咖啡', group:category(bean).key,
          when:timeLabel(b.created_at), statusLabel:labels[b.status] || b.status}
      })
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
      this.trace = {samples:obs.samples || [],events:(obs.events || []).map(({rawHex,...event})=>event)}
      const recipe = get(state.recipes, detail.recipe_id) || null
      const order = get(state.orders,detail.order_id)
      const personId = order?.person_id || detail.person_id || state.viewer.person_id
      const people = state.people.filter(p => !p.archived || same(p.id,personId) || state.feedback.some(f => same(f.person_id,p.id) && same(f.brew_id,id)))
      const personIndex = Math.max(0,people.findIndex(p => same(p.id,personId)))
      const experiences = state.experiences.filter(x => same(x.brew_id, id))
      const gear = mills.gearOf(recipe)
      const bean = get(state.beans,detail.bean_id)
      const unsettled = ['brewing','needs_review'].includes(detail.status)
      const summary = { id:detail.id, bean:bean?.name || '咖啡', group:category(bean).key, when:timeLabel(detail.created_at),
        status:labels[detail.status] || detail.status, mode:modes[detail.mode] || detail.mode,
        tastingGrind:detail.tasting_grind || tastingGrind(detail,recipe),
        plannedGrind:gear ? mills.description(gear)+' · 计划 '+mills.planned(gear) : '',
        failedOrder:detail.status === 'failed' && order?.status === 'failed' && same(order.brew_id,detail.id),
        canReconcile:unsettled && !detail.restored_unsettled,
        originalDeviceOnly:unsettled && detail.restored_unsettled === true,
        curveLocalOnly:obs.curve_local_only === true,
        traceError:obs.trace_error || '',
        legacyDraft:state.viewer.scope === 'local' && !detail.selection_id,
        consumption:detail.consumption_g == null ? '未记录' : detail.consumption_g + ' g',
        note:obs.note || '', dripper:obs.dripper || '', filter:obs.filter || '', completion:obs.machine_completion === 'program_ended' ?
          '收到设备程序结束信号' : obs.machine_completion === 'manual' ? '手冲人工记录' : obs.machine_completion === 'unconfirmed' ? '机器结束未确认' : '' }
      this.setData({ detail:summary, people, recipe, canTaste:people.length > 0 && ['completed','needs_review'].includes(detail.status),
        ...chartPage(this.trace.samples), events:pageOf(this.trace.events), showEvents:false, section:'', reasons:asLines(recipe?.rationale),
        evidence:asLines(recipe?.evidence), personIndex, experiences, experience:'' })
      this.loadFeedback(personIndex)
      if (this.requestedTaste && this.data.canTaste && !this.data.archived) this.openTaste()
      this.requestedTaste = false
    } catch (err) {
      if (this.sequence === seq) this.setData({ error:errorText(err) })
    } finally { if (this.sequence === seq) this.setData({ busy:'' }) }
  },
  back() {
    this.trace = null
    this.setData({detail:null,notice:'',error:'',events:null,samples:[]})
  },
  tracePage(e) {
    const {kind} = e.currentTarget.dataset
    const offset = Number(e.currentTarget.dataset.offset)
    this.setData(kind === 'samples' ? chartPage(this.trace.samples,offset) : {events:pageOf(this.trace.events,offset)})
  },
  toggleEvents() { this.setData({ showEvents:!this.data.showEvents }) },
  toggleSection(e) {
    const section = e.currentTarget.dataset.section
    this.setData({section:this.data.section === section ? '' : section, showEvents:false})
  },
  openTaste() { this.setData({tasteOpen:true,tasteGuide:''}) },
  closeTaste() { this.loadFeedback(this.data.personIndex) },
  async reloadTaste() {
    const id = this.data.detail?.id
    const person = this.data.people[this.data.personIndex]?.id
    await this.reload()
    if (this.data.error || !same(id,this.data.detail?.id)) return
    const index = this.data.people.findIndex(p=>same(p.id,person))
    if (index >= 0) this.loadFeedback(index)
  },
  choosePerson(e) { this.loadFeedback(Number(e.detail.value)) },
  loadFeedback(index) {
    const person = this.data.people[index]
    const previous = this.snapshot.feedback.find(f => same(f.brew_id,this.data.detail?.id) && same(f.person_id,person?.id))
    const cup = get(this.snapshot.brews,this.data.detail?.id)
    const time = row => new Date(row?.finished_at || row?.created_at || '').getTime()
    const equipment = ['dripper','filter']
    const sameSetup = b => {
      if (equipment.some(k=>cup.observations?.[k] && b.observations?.[k] && cup.observations[k] !== b.observations[k])) return false
      if (!['external','c40'].includes(cup?.mode)) return true
      const gear = mills.gearOf(this.data.recipe)
      const previousGear = mills.gearOf(get(this.snapshot.recipes,b.recipe_id))
      return !!gear && !!previousGear && previousGear.model === gear.model && previousGear.grinder_id === gear.grinder_id && previousGear.axle === gear.axle &&
        !!cup.brewer_id && b.brewer_id === cup.brewer_id
    }
    const earlier = this.snapshot.brews.filter(b => same(b.bean_id,cup?.bean_id) && b.mode === cup?.mode && sameSetup(b) &&
      b.status === 'completed' && time(b)<time(cup)).sort((a,b)=>time(b)-time(a))
    const byBrew = new Map(this.snapshot.feedback.filter(f=>same(f.person_id,person?.id)).map(f=>[String(f.brew_id),f]))
    const previousTasting = earlier.find(b=>same(b.person_id,person?.id) || byBrew.has(String(b.id)))
    const comparable = previousTasting && equipment.every(k=>(cup.observations?.[k] || '') === (previousTasting.observations?.[k] || '')) &&
      this.data.recipe?.payload?.doseGrams === get(this.snapshot.recipes,previousTasting.recipe_id)?.payload?.doseGrams
    this.priorTaste = comparable ? byBrew.get(String(previousTasting.id)) : null
    const form = tasteForm(previous)
    const olderTaste = previous && (previous.score != null || previous.text || previous.next_idea)
      ? {score:previous.score == null ? '' : String(previous.score),text:previous.text || '',next:previous.next_idea || ''} : null
    this.setData({personIndex:index,archived:!!person?.archived,tasteOpen:false,hasTaste:!!previous,
      priorWhen:this.priorTaste ? timeLabel(time(previousTasting)) : '',
      revision:previous?.revision || 0,tasteWords:describeTaste(form),olderTaste,notice:'',error:'',conflict:false})
    this.setForm(form)
  },
  setForm(form) {
    const comparable = form.verdict === 'ok' && this.priorTaste?.verdict === 'ok' &&
      form.defects.some(key=>this.priorTaste.defects?.includes(key))
    const questions = {sour:'哪种酸最明显？',thin:'哪里觉得薄？',bitter:'哪里更苦？'}
    const rows = recordDefectOrder.map(value => {
      const label = choices.defects[value]
      const detail = form.defect_detail[value] || ''
      const entries = options(recordDetails[value])
      const legacyLabel = tastingOptions[value]?.[detail] || scenarios[value]?.[detail] || (detail === 'other' ? '见备注' : '')
      if (detail!=='unknown' && legacyLabel && !entries.some(o=>o.value===detail))
        entries.push({value:detail,label:legacyLabel+'（原记录）'})
      return {value,label,selected:form.defects.includes(value),guide:recordGuide[value],
        question:(questions[value] || '什么时候最明显？')+'（选填）',
        options:entries.map(o=>({...o,selected:o.value===detail}))}
    })
    const astringencyNote = form.defects.includes('astringent') ? recordGuide.astringent : ''
    this.setData({tasteForm:form,defectRows:rows,astringencyNote,comparable:!!comparable})
  },
  chooseTaste(e) {
    if (this.data.busy || this.data.archived) return
    const {field,value} = e.currentTarget.dataset
    const form = {...this.data.tasteForm}
    if (field === 'defects') {
      form.defects = form.defects.includes(value) ? form.defects.filter(d=>d!==value) : [...form.defects,value]
      form.defect_detail = {...form.defect_detail}
      if (!form.defects.includes(value)) {
        delete form.defect_detail[value]
        if (value==='muddy') form.finish_goal=false
      }
    } else if (field === 'detail') {
      const defect=e.currentTarget.dataset.defect
      const next=form.defect_detail[defect]===value?'':value
      form.defect_detail = {...form.defect_detail,[defect]:next}
      if (defect==='muddy') form.finish_goal=false
    } else {
      const optional = ['positive','improvement'].includes(field)
      if (!optional && field!=='concentration' && field!=='verdict') return
      form[field] = optional && form[field]===value ? '' : value
      if (field === 'verdict') {
        if (value === 'good') {form.defects=[];form.defect_detail={};form.finish_goal=false}
        else form.positive=''
        if (value !== 'ok') {form.direction='';form.improvement=''}
      }
    }
    if (field === 'defects' && form.improvement && !form.defects.some(key=>this.priorTaste?.defects?.includes(key))) form.improvement=''
    this.setForm(form)
  },
  toggleTasteGuide(e) {
    const key=e.currentTarget.dataset.value
    this.setData({tasteGuide:this.data.tasteGuide===key?'':key})
  },
  editNote(e) { this.setData({tasteForm:{...this.data.tasteForm,note:e.detail.value}}) },
  editExperience(e) { this.setData({ experience:e.detail.value }) },
  async saveFeedback() {
    if (this.data.busy || this.data.archived || !this.data.canTaste) return
    this.setData({ busy:'保存反馈', error:'', notice:'' })
    try {
      const form = this.data.tasteForm
      const detail = {...form.defect_detail}
      for (const value of form.defects) {
        if (form.defects.includes(value) && !detail[value]) detail[value]='unknown'
      }
      const feedback = validateFeedback({...form,defect_detail:detail})
      const person = this.data.people[this.data.personIndex]
      const saved = await store.saveFeedback({brew_id:this.data.detail.id,person_id:person.id,
        expected_revision:this.data.revision,...feedback})
      this.snapshot.feedback = this.snapshot.feedback.filter(f => !(same(f.brew_id,saved.brew_id) && same(f.person_id,saved.person_id)))
      this.snapshot.feedback.push(saved)
      this.loadFeedback(this.data.personIndex)
      this.setData({notice:person.name+'的品饮反馈已保存'})
    } catch (err) { this.setData({error:errorText(err),conflict:errorText(err).includes('品饮已变更')}) }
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
