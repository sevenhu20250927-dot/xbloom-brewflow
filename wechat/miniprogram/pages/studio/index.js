const store = require('../../lib/store')
const {category} = require('../../lib/menu-daily')
const { plan, reviewSnapshot } = require('../../lib/planning')
const ble = require('../../lib/ble')
const protocol = require('../../lib/protocol')
const tuning = require('../../lib/recipe-tuning')
const { requestedSkeleton } = require('../../lib/skeleton-selection')
const { cupRate } = require('../../lib/flow-series')
const { curveSnapshot } = require('../../lib/feedback-decision')
const mills = require('../../lib/grinders')
const { c40Settings, dialSettings } = require('../../lib/local-store')

const modes = [
  { id: 'xbloom', text: 'xBloom 研磨＋冲煮' },
  { id: 'grind_own', text: '自己磨豆 · xBloom 只冲煮' },
  { id: 'manual', text: '全手冲' },
]
const {dripperList,internalGrinder} = require('../../lib/equipment')
const doses = Array.from({ length: 11 }, (_, i) => i + 8)
const same = (a, b) => a != null && b != null && String(a) === String(b)
const get = (items, id) => items.find(item => same(item.id, id))
const key = () => 'studio-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
const errorText = err => err && (err.message || err.errMsg) || String(err)
const lines = items => (items || []).map(item => typeof item === 'string' ? item : [item.title, item.excerpt].filter(Boolean).join(' · '))
const clock = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0')
const emptyReadings = { elapsed: '0:00', cupG: '—', waterMl: '—', flow: '—', pourStage: '—' }
const reviewMessages = {
  no_water:'水箱缺水。请查看机器面板，核对本杯冲煮进度和用豆量。',
  no_beans:'机器报缺豆。请检查豆仓，核对本杯实际用豆量。',
  disconnected:'蓝牙已断开，机器可能仍在运行。请查看机器面板。',
  no_update:'长时间没有收到有效冲煮进度。请查看机器面板，确认本杯是否结束。',
  start_unconfirmed:'未能确认机器是否已启动。请查看机器面板，避免重复启动。',
  machine_idle:'机器已回到空闲，结束原因待现场核对。',
}
function tuneView(payload) {
  const temps = payload.recipe.pours.map(p => p.temperature)
  const uniform = temps.every(t => t === temps[0])
  return {stageIndexes:temps.map(t => tuning.temperatures.indexOf(t)),
    bulkIndex:tuning.temperatures.indexOf(temps[0]), bulkLabel:uniform ? temps[0]+' ℃' : '各段分别设定',
    ratio:Number((payload.recipe.grandWater / payload.doseGrams).toFixed(2))}
}
function confirm(title, content, confirmText) {
  return new Promise((resolve, reject) => wx.showModal({confirmColor:'#49666b',
    title, content, confirmText, success: result => resolve(result.confirm), fail: reject,
  }))
}

async function otherCupResult(dose) {
  const choices = [
    {label:'制作失败 · 未耗豆（0 g）', status:'failed', grams:0},
    ...(dose ? [{label:'制作失败 · 已用 '+dose+' g', status:'failed', grams:dose}] : []),
    {label:'制作失败 · 填实际用量', status:'failed'},
    {label:'制作失败 · 用量未知', status:'failed', grams:null},
    {label:'确认完成 · 填实际用量', status:'completed'},
  ]
  try {
    const result = await wx.showActionSheet({itemList:choices.map(item=>item.label)})
    return choices[result.tapIndex]
  } catch (err) {
    if (/cancel/i.test(errorText(err))) return null
    throw err
  }
}

Page({
  data: {
    temperatures:tuning.temperatures, grindSettings:tuning.grindSettings,
    phase: 'pick', loading: true, busy: '', error: '', beans: [], people: [], orders: [], editing: null,
    beanId: null, beanTitle: '', orderId: null, modes, modeIndex: 0, doses, doseIndex: doses.indexOf(15),
    goal: '', note: '', targetSkeleton:'', useAI: false, draft: null, reasons: [], risks: [], evidence: [], evidenceOpen:false, savedRecipes: [], savedId: null,
    drippers:dripperList(), dripperIndex: 0, filter: '', rinse: false, rinseMl: 50, devices: [], connected: false,
    deviceName: '', status: '', waterNotice:'', waterBlocked:false, refillBeforeNext:false, machineBlocked: false, rinseDone: false, retryLoad: false, brewId: null, readings: emptyReadings, chartSamples: [],
    result: '', reviewedDose: null, isOperator: false,
    gear: null,
  },
  onLoad(query) {
    this.query = query || {}
    this.samples = []
    this.events = []
    this.packets = []
    const rinseMl = Number(getApp().globalData.rinseMl) || 50
    this.setData({ rinseMl, rinseEdit: String(rinseMl), useAI:require('../../lib/personal-deepseek').configured() || !!getApp().globalData.cloudEnv })
    if (['c40','grinder'].includes(query?.entry)) {
      try {
        const gear = String(query.gear || '')
        const input = JSON.parse(gear.startsWith('{') ? gear : decodeURIComponent(gear))
        const selected = input.model ? dialSettings(input) : c40Settings(input)
        if (!query.order_id || !/^\d+$/.test(query.revision)) throw Error('订单信息不完整')
        this.grinderOrder = {id:query.order_id, revision:Number(query.revision)}
        this.setData({gear:selected, gearName:mills.description(selected), plannedSetting:mills.planned(selected), modeIndex:1})
      } catch (_) {
        this.setData({loading:false, phase:'grinderUnavailable', error:'请返回选择磨豆机，重新核对本杯研磨度。'})
        return
      }
    }
    this.reload()
  },
  onShow() {
    this.hidden = false
    this.syncBrewScreen()
    if (this.snapshot && this.data.phase === 'pick' && !this.data.busy) this.reload()
    if (this.data.phase === 'prepare' && !this.data.connected && !this.data.busy) this.autoConnect()
  },
  onHide() {
    this.hidden = true
    this.syncBrewScreen()
  },
  onUnload() {
    this.closed = true
    this.syncBrewScreen()
    if (this.active && !this.finishing && this.data.phase === 'running') {
      this.finish('needs_review', '页面关闭，制作结果待人工核对').catch(() => {})
    }
    if (this.attached || this.connecting) ble.disconnect().catch(() => {})
  },
  syncBrewScreen() {
    if (typeof wx.setKeepScreenOn !== 'function') return
    const visible = !this.hidden && !this.closed
    const {phase,result} = this.data
    // 设备停止上报后，制作人可能还在核对现场或重试保存。
    const unresolved = phase === 'result' && (result === 'needs_review' || !!this.pendingFinish)
    const keepScreenOn = visible && (phase === 'prepare' || phase === 'running' || unresolved)
    const pending = this.screenRequest
    if (pending) {
      if (pending.keepScreenOn === keepScreenOn && (visible || !pending.timer)) return
      clearTimeout(pending.timer)
    } else if (this.screenAwake === keepScreenOn || (this.screenAwake === undefined && !keepScreenOn)) return

    // 离开小程序后常亮失效。只认本次成功回执，旧回调不能覆盖切回前台后的申请。
    this.screenAwake = false
    const request = this.screenRequest = {keepScreenOn}
    const apply = attempt => {
      if (this.screenRequest !== request) return
      let settled = false
      const done = ok => {
        if (settled || this.screenRequest !== request) return
        settled = true
        clearTimeout(request.timer)
        if (!ok && !this.hidden && !this.closed && attempt < 2) {
          request.timer = setTimeout(() => apply(attempt + 1), 500 * (attempt + 1))
          return
        }
        this.screenRequest = null
        this.screenAwake = ok ? keepScreenOn : null
        if (!ok && keepScreenOn) wx.showToast({title:'未能开启屏幕常亮',icon:'none'})
      }
      // 微信未回调时也要结束本次等待，否则后续常亮申请会一直被 pending 拦住。
      if (visible) request.timer = setTimeout(() => done(false), 3000)
      try {
        wx.setKeepScreenOn({keepScreenOn,success:() => done(true),fail:() => done(false)})
      } catch (_) { done(false) }
    }
    apply(0)
  },
  async reload() {
    const serial = this.reloadSerial = (this.reloadSerial || 0) + 1
    this.setData({ loading: true, error: '' })
    try {
      const state = await store.state()
      if (this.closed || serial !== this.reloadSerial) return
      this.snapshot = state
      const drippers = dripperList(state.drippers).filter(row=>!row.archived).map(({id,name})=>({id,name}))
      const selected = this.data.drippers[this.data.dripperIndex]
      this.setData({drippers,dripperIndex:Math.max(0,drippers.findIndex(row=>row.id===selected?.id))})
      const isOperator = state.viewer && state.viewer.role === 'operator'
      const beans = state.beans.filter(bean => Number(bean.remaining_grams) >= 8)
        .map(bean => ({ id: bean.id, name: [bean.roaster, bean.name].filter(Boolean).join(' · ') }))
      const orders = state.orders.filter(order => order.status === 'ordered')
        .sort((a,b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
        .map(order => {
          const bean = get(state.beans,order.bean_id)
          return {id:order.id, beanName:bean?.name || '咖啡豆', group:category(bean).key,
            personName:get(state.people,order.person_id)?.name || '点单人', note:order.note || ''}
        })
      const people = state.people.filter(p => !p.archived)
      this.setData({ beans, people, orders, isOperator, editing:null, loading: false })
      const {order_id, brew_id} = this.query
      this.query = {}
      if (!isOperator) return
      if (brew_id) await this.recoverBrew(brew_id)
      else if (this.grinderOrder || this.data.orderId) this.selectOrderId(this.grinderOrder?.id || this.data.orderId)
      else if (order_id) this.setData({orders:[...orders.filter(o=>same(o.id,order_id)),...orders.filter(o=>!same(o.id,order_id))]})
    } catch (err) {
      if (!this.closed) this.setData({ loading: false, error: errorText(err) })
    }
  },
  async task(label, action) {
    if (this.data.busy || this.closed) return
    this.setData({ busy: label, error: '' })
    try { await action() }
    catch (err) { if (!this.closed) this.setData({ error: errorText(err) }) }
    finally { if (!this.closed) this.setData({ busy: '' }) }
  },
  leaveOrder() {
    this.setData({phase:'pick', orderId:null, beanId:null, beanTitle:'', savedRecipes:[], goal:'', error:''})
  },
  openGrinder(e) {
    const id = e.currentTarget.dataset.id
    if (this.data.busy || this.data.editing || !this.data.isOperator || this.data.gear) return
    const order = get(this.snapshot.orders,id)
    if (order?.status !== 'ordered') return
    wx.navigateTo({url:'/pages/c40/index?order_id='+encodeURIComponent(id)+'&revision='+(order.revision || 0)})
  },
  backToGrinder() { wx.navigateBack() },
  selectOrderId(id) {
    const order = get(this.snapshot.orders, id)
    if (this.grinderOrder && (this.grinderOrder.id !== id || order?.status !== 'ordered' ||
        (order.revision || 0) !== this.grinderOrder.revision)) {
      this.setData({phase:'grinderUnavailable', error:'这份订单已变化，请返回重新选择。'})
      return
    }
    if (!order || order.status !== 'ordered') {
      this.leaveOrder()
      this.setData({error:'这份订单已移出待制作队列。'})
      return
    }
    if (!this.data.gear && order.mode!=='xbloom') {
      this.leaveOrder()
      return
    }
    const changed = !same(id,this.data.orderId) || this.orderRevision !== (order.revision || 0)
    this.orderRevision = order.revision || 0
    const bean = get(this.snapshot.beans,order.bean_id)
    const available = doses.filter(g => g <= Number(bean?.remaining_grams))
    if (!available.length) {
      if (this.grinderOrder) {
        this.setData({phase:'grinderUnavailable', error:'这份订单的余量不足 8 g，请返回核对库存。'})
        return
      }
      this.leaveOrder()
      this.setData({ error: '这份订单的余量不足 8 g，请重新核对订单。' })
      return
    }
    const preferred = changed ? 15 : this.data.doses[this.data.doseIndex]
    const dose = Math.min(preferred,available[available.length-1])
    this.setData({orderId:order.id, beanId:bean.id, beanTitle:bean.name, beanGroup:category(bean).key, error:'',
      doses:available, doseIndex:available.indexOf(dose), goal:changed ? order.note || '' : this.data.goal,
      filter:changed ? '' : this.data.filter,
      modeIndex:this.data.gear ? 1 : Math.max(0,modes.findIndex(m => m.id === order.mode))})
    this.listRecipes()
  },
  startXBloom(e) {
    if (this.data.gear) return
    const {id} = e.currentTarget.dataset
    const next = 'xbloom'
    const order = get(this.snapshot.orders,id)
    if (this.data.phase !== 'pick' || !this.data.isOperator || order?.status !== 'ordered' || this.data.editing) return
    return this.task('选择制作方式',async () => {
      if (order.mode !== next) {
        try {
          const updated = await store.updateOrder({id:order.id,expected_revision:order.revision || 0,
            person_id:order.person_id,bean_id:order.bean_id,mode:next,note:order.note || ''})
          if (this.closed) return
          this.snapshot.orders = this.snapshot.orders.map(o => same(o.id,updated.id) ? updated : o)
          if (same(this.data.orderId,id)) this.orderRevision = updated.revision
        } catch (err) {
          await this.reload()
          throw err
        }
      }
      this.selectOrderId(id)
    })
  },
  editOrder(e) {
    const order = get(this.snapshot.orders,e.currentTarget.dataset.id)
    if (this.data.busy || order?.status !== 'ordered') return
    this.setData({editing:{id:order.id, revision:order.revision || 0,
      beanIndex:this.data.beans.findIndex(b => same(b.id,order.bean_id)),
      personIndex:this.data.people.findIndex(p => same(p.id,order.person_id)),
      mode:order.mode, note:order.note || ''}})
  },
  changeOrderField(e) {
    const field = e.currentTarget.dataset.field
    this.setData({['editing.'+field]:field === 'note' ? e.detail.value : Number(e.detail.value)})
  },
  closeOrderEditor() { this.setData({editing:null}) },
  saveOrder() {
    return this.task('保存订单',async () => {
      const edit = this.data.editing
      const bean = this.data.beans[edit.beanIndex], person = this.data.people[edit.personIndex]
      if (!bean || !person) throw Error('请选择豆子和点单人')
      try {
        await store.updateOrder({id:edit.id,expected_revision:edit.revision,bean_id:bean.id,
          person_id:person.id,mode:edit.mode,note:edit.note})
      } catch (err) {
        await this.reload()
        throw err
      }
      await this.reload()
    })
  },
  cancelOrder(e) {
    return this.task('取消订单',async () => {
      const id = e.currentTarget.dataset.id
      const order = get(this.snapshot.orders,id)
      const card = get(this.data.orders,id)
      if (!card || !order || !await confirm('取消这份订单？',card.personName+' · '+card.beanName,'确认取消')) return
      try {
        await store.cancelOrder({id,expected_revision:order.revision || 0})
      } finally {
        await this.reload()
      }
    })
  },
  recoverBrew(id) {
    return this.task('读取当杯记录', async () => {
      const brew = await store.brewDetail({id},this.snapshot?.viewer?.account)
      if (this.closed) return
      if (brew.restored_unsettled) throw Error('请在原设备核对本杯结果，再同步到这里，避免重复扣豆。')
      const order = get(this.snapshot.orders,brew.order_id)
      const failedOrder = brew.status === 'failed' && order?.status === 'failed' && same(order.brew_id,brew.id)
      if (!failedOrder && !['brewing', 'needs_review'].includes(brew.status)) {
        await this.reload()
        throw Error('这杯的状态已更新。')
      }
      const obs = brew.observations || {}
      this.active = brew
      this.recipe = get(this.snapshot.recipes, brew.recipe_id)
      this.samples = obs.samples || []
      this.events = obs.events || []
      this.packets = obs.packets || []
      this.previousObs = obs
      this.setData({ phase: 'result', result: failedOrder ? 'failed' : 'needs_review', failedOrder, resultGrams:brew.consumption_g ?? null, brewId: brew.id, reviewedDose:this.recipe?.payload?.doseGrams || null,
        beanTitle: get(this.snapshot.beans, brew.bean_id)?.name || '本杯记录',
        filter:obs.filter || '', dripperIndex: Math.max(0, this.data.drippers.findIndex(row=>row.name===obs.dripper)),
        status: obs.note || '请现场确认机器已停止，并核对本杯结果和实际用豆量。' })
      this.syncBrewScreen()
    })
  },
  async prepareFailedRetry() {
    await this.task('读取原单配方', async () => {
      if (!this.active || this.data.result !== 'failed' || !this.data.failedOrder || this.finishing) return
      const state = await store.state(undefined,this.snapshot?.viewer?.account)
      const failed = this.active
      const order = get(state.orders,failed.order_id)
      if (order?.status !== 'failed' || !same(order.brew_id,failed.id)) throw Error('原单状态已变化，请重新打开冲煮记录。')
      const recipe = get(state.recipes,failed.recipe_id)
      if (!recipe?.payload || recipe.mode !== failed.mode) throw Error('找不到本杯对应的已审核配方。')
      const bean = get(state.beans,failed.bean_id)
      if (!bean || bean.remaining_grams < recipe.payload.doseGrams) throw Error('这袋豆的库存不足以按原配方再做一杯。')
      const gear = mills.gearOf(recipe)
      const modeIndex = gear ? 1 : modes.findIndex(m => m.id === recipe.mode)
      if (modeIndex < 0) throw Error('原配方缺少对应的制作方式或磨豆机资料。')
      if (this.closed) return
      this.retryOf = failed.id
      this.selection = failed.selection_id ? {id:failed.selection_id} : null
      this.active = null
      this.beginKey = null
      this.previousObs = null
      this.recipe = recipe
      this.orderRevision = order.revision || 0
      this.livePatch = {}
      this.lastPaint = 0
      this.setData({phase:'prepare',result:'',failedOrder:false,orderId:order.id,beanId:bean.id,beanTitle:bean.name,beanGroup:category(bean).key,
        draft:recipe,reviewedDose:recipe.payload.doseGrams,modeIndex,gear,gearName:gear ? mills.description(gear) : '',
        plannedSetting:gear ? mills.planned(gear) : '',brewId:null,retryLoad:false,rinse:false,rinseDone:false,
        chartSamples:[],status:'已沿用原配方。请准备这一杯的豆子、滤杯和接液杯。'})
      this.syncBrewScreen()
    })
    if (this.data.phase === 'prepare') await this.autoConnect()
  },
  voidFailedOrder() {
    return this.task('作废订单', async () => {
      if (!this.active || this.data.result !== 'failed' || !this.data.failedOrder) return
      if (!await confirm('作废这份订单？','订单将结束，已登记的失败记录和耗豆会保留。','确认作废') || this.closed) return
      await store.voidFailedOrder({failed_brew_id:this.active.id})
      if (!this.closed) this.setData({result:'voided',failedOrder:false,status:'订单已作废，失败记录已保留。'})
    })
  },
  chooseDose(e) { this.setData({ doseIndex: Number(e.detail.value) }); this.listRecipes() },
  listRecipes() {
    // Saved recipes have no taster ID. Each order with a selected grinder gets its own draft.
    const matches = this.data.gear ? [] : this.snapshot.recipes.filter(r => same(r.bean_id,this.data.beanId) &&
      r.mode === modes[this.data.modeIndex].id && r.payload?.doseGrams === this.data.doses[this.data.doseIndex])
    this.setData({ savedRecipes: matches.map(r => ({id:r.id,title:r.title, date:(r.created_at || '').slice(0,10)})) })
  },
  planVersion(state,origin) {
    if (state.viewer?.scope !== 'local') return null
    const {orderId,beanId,gear,drippers,dripperIndex,modeIndex,doses,doseIndex,goal,note,phase} = this.data
    const order = get(state.orders,orderId)
    const mode = modes[modeIndex].id
    const grinder = gear ? {...get(state.grinders || [],gear.grinder_id),...gear} :
      mode === 'xbloom' ? state.internalGrinder || internalGrinder : null
    const dripper = get(dripperList(state.drippers),drippers[dripperIndex]?.id)
    const revision = phase === 'review'
    return {id:store.requestId(),created_at:new Date().toISOString(),origin,order_id:order.id,
      order_revision:this.orderRevision,bean_id:beanId,person_id:order.person_id,
      parent_version_id:revision ? this.versionId : null,
      input:{mode,goal,dose:doses[doseIndex],bean:get(state.beans,beanId),grinder,dripper,filter:this.data.filter.trim(),
        person_name:get(state.people,order.person_id)?.name,
        ...(revision && origin !== 'manual' ? {note} : {})}}
  },
  reviewVersion(version) {
    this.versionId = version?.id
    this.selection = null
    this.saveKey = null
  },
  showSaved(e) {
    return this.task('读取已存配方', async () => {
      const chosen = get(this.snapshot.recipes,e.currentTarget.dataset.id)
      if (!chosen || !get(this.data.savedRecipes,chosen.id)) throw Error('该版本与当前豆子、模式或粉量不符。')
      protocol.frames(chosen.payload,chosen.mode === 'manual' ? 'xbloom' : chosen.mode)
      const version = this.planVersion(this.snapshot,'reuse')
      if (version) await store.savePlanVersion({...version,status:'succeeded',recipe_id:chosen.id},this.snapshot.viewer.account)
      if (this.closed) return
      this.baseRecipe = chosen
      this.originalDraft = chosen
      this.reviewVersion(version)
      this.setData({ phase:'review',draft:chosen,savedId:chosen.id,tune:tuneView(chosen.payload), goal:chosen.goal || '',
        reasons:lines(chosen.rationale),risks:lines(chosen.risks),evidence:lines(chosen.evidence),evidenceOpen:false,note:'',targetSkeleton:'' })
    })
  },
  setFilter(e) { this.setData({ filter: e.detail.value }) },
  setGoal(e) { this.setData({ goal: e.detail.value }) },
  setNote(e) {
    const note = e.detail.value
    this.setData({note, targetSkeleton:requestedSkeleton(note) || ''})
  },
  toggleEvidence() { this.setData({evidenceOpen:!this.data.evidenceOpen}) },
  toggleAI(e) {
    const useAI = e.detail.value === 'ai'
    if (!this.data.busy && useAI !== this.data.useAI) this.setData({ useAI, error: '' })
  },
  chooseDripper(e) { this.setData({ dripperIndex: Number(e.detail.value) }) },
  toggleRinse(e) { this.setData({ rinse: e.detail.value }) },
  editRinse(e) { this.setData({ rinseEdit: e.detail.value, error: '' }) },
  saveRinse() {
    return this.task('保存润纸水量', async () => {
      const ml = Number(this.data.rinseEdit)
      protocol.frames(protocol.rinsePayload(ml),'grind_own')
      wx.setStorageSync('coffee-rinse-ml',ml)
      getApp().globalData.rinseMl = ml
      this.setData({rinseMl:ml,rinseEdit:String(ml),status:'润纸默认量已保存为 '+ml+' ml。'})
    })
  },
  generate() {
    return this.task('正在拟方', async () => {
      const state = await store.state(undefined,this.snapshot?.viewer?.account)
      const bean = get(state.beans, this.data.beanId)
      const dose = this.data.doses[this.data.doseIndex]
      if (!bean || Number(bean.remaining_grams) < dose) throw Error('库存不足所选粉量，请换豆或调整粉量。')
      const order = get(state.orders, this.data.orderId)
      if (!order || order.status !== 'ordered' || (order.revision || 0) !== this.orderRevision) {
        if (this.grinderOrder) {
          this.setData({phase:'grinderUnavailable'})
          throw Error('这份订单已变化，请返回重新选择。')
        }
        this.leaveOrder()
        await this.reload()
        throw Error('订单状态已变化，请从队列重新选择。')
      }
      const currentDraft = this.data.phase === 'review' ? this.data.draft : null
      const note = this.data.note.trim()
      if (currentDraft && !note) throw Error('请写下希望调整的参数或口味。')
      const version = this.planVersion(state,this.data.useAI ? 'ai' : 'rule')
      const draft = await plan({ bean, dose, filter:this.data.filter.trim(), dripperId:this.data.drippers[this.data.dripperIndex]?.id, mode: modes[this.data.modeIndex].id, goal: this.data.goal.trim(),
        ...(this.data.gear ? (this.data.gear.model ? {grinder:this.data.gear} : {c40:this.data.gear}) : {}),
        state, person_id:order.person_id,
        currentDraft, note, useAI: this.data.useAI },version)
      if (this.closed) return
      this.snapshot = state
      this.reviewVersion(version)
      if (!currentDraft) this.baseRecipe = null
      this.originalDraft = draft
      this.setData({ draft, savedId:null, tune:tuneView(draft.payload), reasons: lines(draft.rationale), risks: lines(draft.risks), evidence: lines(draft.evidence),
        note: '', targetSkeleton:'', evidenceOpen:false, phase: 'review' })
    })
  },
  tuneRecipe(e) {
    if (this.data.phase !== 'review') return
    return this.task('保存手调配方', async () => {
      const {field,stage} = e.currentTarget.dataset
      const options = field === 'grind' ? tuning.grindSettings : tuning.temperatures
      const value = options[Number(e.detail.value)]
      const old = this.data.draft
      const payload = tuning.adjust(old.payload, field, value, stage == null ? undefined : Number(stage))
      const original = this.originalDraft
      const change = tuning.changes(original.payload, payload)
      const rationale = [...(original.rationale || []), ...(change ? [change] : [])]
      const draft = {...old,payload,rationale}
      const version = this.planVersion(this.snapshot,'manual')
      if (version) await store.savePlanVersion({...version,status:'succeeded',draft:reviewSnapshot(draft),
        change:{field,value,stage:stage == null ? null : Number(stage)+1}},this.snapshot.viewer.account)
      if (this.closed) return
      this.reviewVersion(version)
      this.setData({draft, reasons:lines(rationale), tune:tuneView(payload),
        savedId:change ? null : original.id || null, error:''})
    })
  },
  backToPick() {
    if (!this.data.busy) this.setData({ phase: 'pick', error: '' })
  },
  async accept() {
    if (this.data.busy || this.data.phase !== 'review') return
    await this.task('保存审核配方', async () => {
      const draft = this.data.draft
      const account = this.snapshot?.viewer?.account
      this.recipe = this.data.savedId && this.baseRecipe ? this.baseRecipe :
        await store.saveRecipe({ ...draft, request_id: this.saveKey || (this.saveKey = key()),
          bean_id: this.data.beanId, mode: modes[this.data.modeIndex].id,
          ...(this.data.gear ? {...(this.data.gear.model ? {mode:'external',grinder:this.data.gear} : {mode:'c40',c40:this.data.gear}),order_id:this.data.orderId,
            expected_order_revision:this.orderRevision} : {}),
          goal: this.data.goal, parent_id:this.baseRecipe?.id || null },account)
      if (this.versionId) {
        if (!this.selection) this.selection = {id:store.requestId(),version_id:this.versionId,recipe_id:this.recipe.id,
          order_id:this.data.orderId,order_revision:this.orderRevision,bean_id:this.data.beanId,created_at:new Date().toISOString()}
        await store.savePlanSelection(this.selection,account)
      }
      this.saveKey = null
      if (!this.closed) this.setData({ phase: 'prepare', reviewedDose:this.recipe.payload.doseGrams, status: '', error: '' })
      this.syncBrewScreen()
    })
    if (this.data.phase === 'prepare') await this.autoConnect()
  },
  scan() {
    return this.task('扫描附近的 xBloom', async () => {
      const devices = await ble.scan()
      if (!this.closed) this.setData({ devices, status: devices.length ? '请选择旁边的机器' : '未找到机器，请确认蓝牙权限及机器状态后重新扫描。' })
    })
  },
  connect(e) {
    return this.task('连接机器', async () => {
      const device = this.data.devices.find(d => d.deviceId === e.currentTarget.dataset.id)
      if (device) await this.attachDevice(device,true)
    })
  },
  async attachDevice(device,remember) {
    this.connecting = true
    this.deviceError = ''
    this.setData({waterNotice:'',waterBlocked:false,refillBeforeNext:false})
    try {
      await ble.connect(device.deviceId,event => this.onBle(event))
      if (this.closed || this.hidden) { await ble.disconnect(); return }
      this.attached = true
      this.attachedDeviceId = device.deviceId
      this.setData({connected:true,machineBlocked:!!this.deviceError,deviceName:device.name,devices:[],
        status:this.deviceError || '已连接 '+device.name})
      if (remember) {
        try { ble.rememberDevice(device) }
        catch (_) { this.setData({error:'本次已连接，但手机未能保存机器，下次需重新选择。'}) }
      }
    } finally { this.connecting = false }
  },
  autoConnect() {
    if (this.closed || this.hidden || this.data.connected || this.data.modeIndex === 2) return
    return this.task('自动连接',async () => {
      const device = ble.rememberedDevice()
      if (!device) return
      this.setData({status:'正在自动连接 '+device.name+'…'})
      try {
        try { await this.attachDevice(device,false) }
        catch (err) {
          // Some phones require rediscovery before they accept the previously saved ID.
          if (this.closed || this.hidden || !errorText(err).includes('createBLEConnection')) throw err
          const devices = await ble.scan()
          if (this.closed || this.hidden) return
          this.setData({devices})
          const match = devices.find(item => item.deviceId === device.deviceId)
          if (!match || ble.rememberedDevice()?.deviceId !== device.deviceId) throw err
          await this.attachDevice(match,false)
        }
      } catch (err) {
        if (!this.closed) {
          if (this.data.waterBlocked) {
            this.setData({devices:[device],status:'补水后可点「连接」重新核对水位。'})
          } else this.setData({status:'自动连接未成功，可扫描并手动选择机器。'})
        }
        throw err
      }
    })
  },
  async reconnect() {
    if (this.data.busy) return
    await this.task('断开旧连接', async () => {
      await ble.disconnect()
      this.attached = false
      this.setData({ connected: false, machineBlocked: false, status: '请重新扫描，读取当前水箱和机器状态。' })
    })
    if (!this.data.connected) await this.autoConnect()
  },
  runRinse() {
    return this.task('正在润纸', async () => {
      if (!this.data.connected || this.data.machineBlocked || this.data.waterBlocked || this.closed || this.rinsing || this.data.rinseDone) return
      if (this.data.rinseEdit !== String(this.data.rinseMl)) throw Error('请先保存更改的润纸水量。')
      if (!await confirm('开始润纸？', '请放好空滤杯、滤纸和接水杯，滤纸内先不要放粉。机器将放出 92℃ 热水。', '开始放水') || this.closed) return
      this.rinsing = true
      try {
        await ble.rinse(this.data.rinseMl)
        if (!this.closed) this.setData({ rinseDone: true, status: '已收到放水结束信号。请倒掉润纸水，放回接液杯，再开始本杯。' })
      } catch (err) {
        this.attached = false
        await ble.disconnect().catch(() => {})
        if (!this.closed) this.setData({ connected: false, status: '润纸结果待现场核对，请检查接水杯后重新连接。' })
        throw err
      } finally { this.rinsing = false }
    })
  },
  startCup() {
    return this.task('准备本杯', async () => {
      const mode = modes[this.data.modeIndex].id
      if (this.closed || this.data.phase !== 'prepare' || this.active || !this.data.orderId) return
      if (mode !== 'manual' && (this.data.machineBlocked || this.data.waterBlocked || !this.data.connected || (this.data.rinse && !this.data.rinseDone))) throw Error('请先核对机器、连接状态和所选润纸步骤。')
      const gear = this.data.gear
      const recordMode = gear ? (gear.model ? 'external' : 'c40') : mode
      const brewer = this.attachedDeviceId
      if (gear && (!brewer || this.recipe?.mode !== recordMode))
        throw Error('请核对磨豆机、已审核配方和连接的机器。')
      const prompt = mode === 'manual' ? '确认器具、豆子和水已就位，开始本杯手冲记录？' :
        [this.data.rinseDone ? '请确认润纸水已倒掉。' : '', mode === 'grind_own' ? '请放好已磨咖啡粉、滤杯和接液杯。' : '请放好豆子、滤杯、滤纸和接液杯。', '确认后将按审核配方启动。'].join('')
      const confirmation = gear ? this.data.gearName+' · 研磨度 '+this.data.plannedSetting+'。'+prompt : prompt
      const retry = mode !== 'manual' && this.data.retryLoad
      const canProceed = () => !this.closed && !this.hidden && (mode === 'manual' ||
        (this.data.connected && !this.data.machineBlocked && !this.data.waterBlocked && this.attachedDeviceId === brewer))
      if (!retry && !await confirm('开始这杯咖啡？', confirmation, '确认开始')) return
      if (!canProceed()) throw Error('请返回制作台，核对机器连接后再开始。')
      let loaded = false
      try {
        if (mode !== 'manual') {
          this.setData({status:'正在装载当杯配方'})
          await ble.load(this.recipe.payload, mode)
          loaded = true
          if (!canProceed()) return
          if (retry) {
            if (!await confirm('配方已重新装载，开始冲煮？', confirmation, '确认开始') || !canProceed()) return
          }
        }
        const begin = this.retryOf ? store.retryFailedBrew : store.beginBrew
        this.active = await begin({ ...(this.retryOf ? {failed_brew_id:this.retryOf} : {}), request_id: this.beginKey || (this.beginKey = key()),
          ...(this.selection ? {selection_id:this.selection.id} : {}),
          bean_id: this.data.beanId, mode:recordMode, order_id: this.data.orderId, expected_revision:this.orderRevision || 0, recipe_id: this.recipe.id,
          ...(gear ? {...(gear.model ? {actual_setting:gear.setting} : {actual_clicks:gear.clicks}),brewer_id:brewer} : {}) },this.snapshot?.viewer?.account)
      } catch (err) {
        if (mode !== 'manual' && !this.closed) this.setData({retryLoad:true,status:'本杯尚未启动。请核对机器面板，空闲后可在原单重试。'})
        throw err
      } finally {
        if (loaded && !this.active && !this.closed && this.data.connected && this.attachedDeviceId === brewer) {
          try { await ble.cancel() }
          catch (_) { this.setData({machineBlocked:true,status:'请核对机器面板后重新连接。'}) }
        }
      }
      this.samples = []; this.events = []; this.packets = []
      if (!canProceed()) { await this.finish('needs_review', '开杯登记期间页面或连接已变化，启动指令未发送。'); return }
      this.setData({ phase: 'running', retryLoad:false, brewId: this.active.id, readings: emptyReadings, result: '',
        status: mode === 'manual' ? '手冲进行中，完成后记录结果。' : '已装载，正在等待机器启动回执。' })
      this.syncBrewScreen()
      if (mode === 'manual') return
      try {
        await ble.start(this.snapshot?.viewer?.scope === 'local' ? packet => {
          if (!this.closed && !this.finishing && this.data.phase === 'running') this.packets.push(packet)
        } : undefined)
      } catch (err) {
        if (this.data.phase === 'running') await this.finish('needs_review', errorText(err))
      }
    })
  },
  onBle(event) {
    if (this.closed) return
    if (event.type === 'disconnected') {
      this.attached = false
      this.attachedDeviceId = null
      this.setData({ connected: false })
    }
    const waterEvent = ['no_water','water_refilled','water_ready'].includes(event.status)
    if (waterEvent) {
      const clearError = this.data.waterNotice && this.data.error === this.data.waterNotice
      this.setData({waterNotice:event.message,waterBlocked:event.status !== 'water_ready',...(clearError ? {error:''} : {})})
    }
    if (event.type === 'error') {
      this.deviceError = event.message
      this.setData({ machineBlocked: true })
    }
    if (!waterEvent && event.type !== 'diagnostic' && event.message && this.data.phase !== 'result') this.setData({ status: event.message })
    if (!this.active || this.finishing || this.data.phase !== 'running') return
    if (event.type === 'sample') {
      const t = event.elapsedS
      if (!Number.isFinite(t)) return
      const updates = { 'readings.elapsed': clock(t) }
      const point = { elapsedS: t }
      for (const field of ['cupG', 'waterMl', 'stage']) {
        if (!Number.isFinite(event[field])) continue
        point[field] = event[field]
        updates['readings.' + (field === 'stage' ? 'pourStage' : field)] = event[field]
      }
      // Keep the last value of each signal per second for the cup report.
      const bucket = this.samples[this.samples.length - 1]
      if (bucket && Math.floor(bucket.elapsedS) === Math.floor(t)) Object.assign(bucket, point)
      else this.samples.push(point)
      const index = this.samples.length - 1
      const current = this.samples[index], previous = this.samples[index-1]
      const rate = previous ? cupRate(Math.floor(t), current.cupG, Math.floor(previous.elapsedS), previous.cupG) : null
      updates['readings.flow'] = rate === null ? '—' : rate.toFixed(1)
      Object.assign(this.livePatch || (this.livePatch = {}), updates, { ['chartSamples[' + index + ']']: { ...current } })
      if (!this.lastPaint || Date.now() - this.lastPaint >= 500) {
        this.setData(this.livePatch)
        this.livePatch = {}; this.lastPaint = Date.now()
      }
      return
    }
    this.events.push({ at: event.at || Date.now(), type: event.type, status: event.status || event.state || '',
      reason: event.reason || '', code: event.code == null ? null : event.code, message: event.message || '',
      ...(event.rawHex ? {rawHex:event.rawHex} : {}) })
    if (!this.cancelling && (event.status === 'ended' || event.status === 'unconfirmed' || event.type === 'disconnected')) {
      const programEnded = event.status === 'ended' && event.reason === 'program_end'
      let message = programEnded ? '收到机器程序结束信号。按审核配方 ' + this.recipe.payload.doseGrams + ' g 记录耗豆。' :
        reviewMessages[event.reason || event.type] || this.deviceError || event.message || event.reason || '连接中断'
      if (event.lowWater && event.reason !== 'no_water') {
        if (programEnded) this.setData({refillBeforeNext:true})
        else message += ' 水位偏低，请一并检查水箱。'
      }
      this.finish(programEnded ? 'completed' : 'needs_review', message, programEnded).catch(() => {})
    }
  },
  async finish(status, message, machineEnded = false, consumed) {
    if (this.finishing || !this.active) return
    this.finishing = true
    const completion = machineEnded ? 'program_ended' : this.active.mode === 'manual' ? 'manual' : 'unconfirmed'
    const fromRecipe = status === 'completed' && consumed === undefined
    const observations = { ...this.previousObs, filter:this.previousObs?.filter || this.data.filter.trim(), dripper: this.previousObs?.dripper || this.data.drippers[this.data.dripperIndex]?.name,
      consumption_source: fromRecipe ? 'reviewed_recipe_dose' : consumed == null ? 'unknown' : 'operator_report',
      machine_completion: this.previousObs?.machine_completion || completion,
      note: message, elapsed_s: this.samples.length ? this.samples[this.samples.length - 1].elapsedS : null,
      samples: this.samples.slice(), events: this.events.slice(),
      ...(this.packets.length ? {packets:this.packets.slice()} : {}) }
    const snapshot = curveSnapshot(observations,this.recipe?.payload)
    if (snapshot) observations.curve_snapshot = snapshot
    const params = { id: this.active.id, status, observations,
      consumption_g: fromRecipe ? this.recipe.payload.doseGrams : consumed ?? null }
    this.pendingFinish = params
    if (!this.closed) this.setData({ phase: 'result', status: message, result: '' })
    try { await this.saveResult(params) }
    finally {
      this.finishing = false
      if (this.attached) { this.attached = false; await ble.disconnect().catch(() => {}) }
    }
  },
  async saveResult(params) {
    try {
      await store.finishBrew(params,this.snapshot?.viewer?.account)
      this.pendingFinish = null
      if (!this.closed) this.setData({ result: params.status, failedOrder:params.status === 'failed' && !!this.active.order_id, resultGrams:params.consumption_g,
        fromRecipe:params.observations.consumption_source === 'reviewed_recipe_dose', error: '' })
    } catch (err) {
      if (!this.closed) this.setData({ error: errorText(err) })
      throw err
    } finally {
      this.syncBrewScreen()
    }
  },
  retrySave() {
    return this.task('保存冲煮记录', async () => { if (this.pendingFinish) await this.saveResult(this.pendingFinish) })
  },
  reconcile(e) {
    return this.task('保存本杯结果', async () => {
      const dose = this.recipe?.payload?.doseGrams
      if (e.currentTarget.dataset.status === 'completed' && dose > 0) {
        await this.finish('completed','制作人确认完成')
        return
      }
      const result = e.currentTarget.dataset.status === 'completed' ? {status:'completed'} : await otherCupResult(dose)
      if (!result || this.closed) return
      let grams = result.grams
      if (grams === undefined) {
        const answer = await wx.showModal({title:'本杯实际耗豆',editable:true,placeholderText:'填写克数，如 12.5',confirmText:'确认登记'})
        if (!answer.confirm || this.closed) return
        const value = String(answer.content ?? '').trim()
        if (!/^(?:\d+\.?\d*|\.\d+)$/.test(value) || !Number.isFinite(Number(value))) throw Error('请填写有效的实际耗豆克数。')
        grams = Number(value)
      }
      await this.finish(result.status, result.status === 'completed' ? '制作人确认完成' : '制作人确认制作失败', false, grams)
    })
  },
  endObservation() {
    return this.task('保存现场记录', async () => {
      if (await confirm('结束本杯观察？', '机器可能仍在运行。请现场查看面板，再核对制作结果。', '结束观察'))
        await this.finish('needs_review', '制作人结束手机端观察，请现场核对。')
    })
  },
  stopMachine() {
    return this.task('等待停止回执', async () => {
      if (!await confirm('停止机器？', '这会中断本杯制作。之后请按实际情况登记耗豆。', '停止机器') ||
          this.closed || this.data.phase !== 'running') return
      this.cancelling = true
      let message = '已收到机器空闲回执，请核对实际耗豆。'
      try { await ble.cancel() }
      catch (err) { message = '停止结果未确认，请查看机器。' + errorText(err) }
      finally { this.cancelling = false }
      await this.finish('needs_review', message)
    })
  },
  viewRecord(e) {
    const id = e.currentTarget.dataset.id || this.data.brewId
    if (id) wx.navigateTo({ url: '/pages/records/index?brew_id=' + encodeURIComponent(id) +
      (e.currentTarget.dataset.action === 'taste' ? '&taste=1' : '') })
  },
  another() {
    if (this.grinderOrder && getCurrentPages().length >= 3) { wx.navigateBack({delta:2}); return }
    wx.redirectTo({ url: '/pages/studio/index' })
  },
})
