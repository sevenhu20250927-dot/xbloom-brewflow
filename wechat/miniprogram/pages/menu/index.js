const store = require('../../lib/store')
const { recommend } = require('../../lib/planning')
const config = require('../../config')
const {ordersFor,statusLabels,menuSelection} = require('../../lib/menu-orders')
const {roastAgeDays} = require('../../lib/plan-contract')
const {bypassSetting,bypassVolume} = require('../../lib/bypass-preference')
const {byAge,pickRandom,shelfBadge,stockBar} = require('../../lib/menu-daily')

const same = (a,b) => a != null && b != null && String(a) === String(b)
const get = (rows,id) => rows.find(row => same(row.id,id))
const facets = {region:'产区',roaster:'烘焙商',process:'处理法'}
const bypassModes = ['关闭','按总注水量比例','固定毫升']
function readBypass(mode,raw) {
  if (!mode) return {bypass_ml:0}
  if (String(raw).trim()==='' || Number(raw)<=0) throw Error('请填写大于零的旁通量，或选择关闭。')
  return bypassSetting(mode===1 ? {bypass_percent:Number(raw)} : {bypass_ml:Number(raw)})
}
function bypassPreview(mode,raw,ratio) {
  if (!mode || String(raw).trim()==='') return ''
  const water=15*ratio
  try {
    const ml=bypassVolume(readBypass(mode,raw),water)
    return '以 15 g 豆为例，过粉 '+water+' ml + 旁通 '+ml+' ml，共 '+(water+ml)+' ml。'
  } catch (err) { return err.message }
}
const ageOptions = [
  {label:'不限'}, {label:'大于 15 天',days:15}, {label:'大于 30 天',days:30},
  {label:'陈豆（大于 60 天）',days:60}, {label:'豆龄未知',unknown:true},
]
function facetValue(bean, key) {
  const value = key === 'region' ? (bean.desktop_details?.region || bean.region || bean.origin) : bean[key]
  return String(value || '').trim() || '未填写'
}
const bucketDay = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0,10)
const SORT_KEY = 'menu-sort'
const sortLabel = order => order === 'new' ? '新 → 老' : '老 → 新'
Page({
  data:{ loading:true,busy:'',error:'',notice:'',scope:'daily',query:'',cards:[],orders:[],
    isOperator:false,personIndex:0,people:[],personName:'',preference:'',editingPreference:false,
    hasAI:false,activeOrders:0,day:'',version:config.version,selected:{},filters:[],filtered:false,ageOptions,ageIndex:0,bypassModes,
    sortOrder:'old',sortText:'老 → 新',lucky:null,luckyNote:'',luckyFlip:false },
  onLoad(options = {}) {
    this.recs = {}
    this.luckyBeanId = null
    this.sortOrder = wx.getStorageSync(SORT_KEY) === 'new' ? 'new' : 'old'
    const info = wx.getAccountInfoSync?.().miniProgram
    const version = (info?.envVersion === 'release' && info.version) || config.version
    const preferencesOnly = options.section === 'preferences'
    this.setData({preferencesOnly,day:bucketDay(),version,scope:options.scope === 'taste' ? 'taste' : 'daily',
      sortOrder:this.sortOrder,sortText:sortLabel(this.sortOrder)})
    wx.setNavigationBarTitle({title:preferencesOnly ? '用户口味偏好' : '今日咖啡豆单 · v'+version})
  },
  onShow() {
    // 只有重新进入页面才收起推荐；页内切换 tab 走 chooseScope，不经过这里。
    this.luckyBeanId = null
    this.setData({lucky:null,luckyNote:'',luckyFlip:false})
    this.loadMenu()
  },
  loadMenu() {
    this.reload()
    if (!this.data.preferencesOnly && wx.cloud && config.cloudEnv && !getApp().globalData.cloudEnv) {
      store.syncInventory().then(()=>this.reload()).catch(err=>this.setData({error:err.message || '私人豆库同步失败，请重试。'}))
    }
  },
  async reload() {
    const n = this.serial = (this.serial || 0) + 1
    try {
      const state = await store.state()
      if (n !== this.serial) return
      this.snapshot = state
      const isOperator = state.viewer.role === 'operator'
      const {key,people,index} = menuSelection(state)
      const selected = this.data.preferencesOnly ? people.findIndex(p=>same(p.id,this.settingsPerson)) : -1
      const personIndex = selected < 0 ? index : selected
      this.selectionKey = key
      this.setData({loading:false,isOperator,people,personIndex,day:bucketDay(),error:''})
      this.renderMenu()
    } catch (err) {
      if (n === this.serial) this.setData({loading:false,error:err.message || String(err)})
    }
  },
  renderMenu() {
    const state = this.snapshot, person = this.data.people[this.data.personIndex]
    if (!state || !person) { this.setData({personName:'',preference:'',cards:[],orders:[]}); return }
    const profile = state.preferences.find(p => same(p.person_id,person.id))
    this.setData({personName:person.name,
      preference:profile?.preference_text || '', targetRatio:profile?.target_ratio || 16,
      ratioConfirmed:profile?.target_ratio != null, bypassMl:profile?.bypass_ml || 0,
      bypassPercent:profile?.bypass_percent || 0,recipePrompt:profile?.recipe_prompt || '' })
    if (this.data.preferencesOnly) return
    const orders = ordersFor(state,person.id)
    const pending = orders.filter(o => ['ordered','brewing','needs_review'].includes(o.status) && ['xbloom','grind_own'].includes(o.mode))
    const query = this.data.query.trim().toLowerCase()
    const recs = this.recs[person.id] || []
    const byId = new Map(recs.map(r => [String(r.bean_id),r]))
    let beans = this.data.scope === 'taste' ? recs.map(r => get(state.beans,r.bean_id)).filter(b => b && b.remaining_grams >= 8) :
      this.data.scope === 'daily' && !query ? state.beans.filter(b => b.remaining_grams >= 8) : state.beans.filter(b => b.remaining_grams > 0)
    if (query) beans = state.beans.filter(b => b.remaining_grams > 0 &&
      [b.roaster,b.name,b.origin,b.process,b.variety,b.flavor].some(value => String(value || '').toLowerCase().includes(query)))
    let filters = []
    const selected = {...this.data.selected}
    const day = bucketDay()
    if (this.data.scope === 'all') {
      const stocked = state.beans.filter(b => b.remaining_grams > 0)
      filters = Object.entries(facets).map(([key,label]) => {
        const values = [...new Set(stocked.map(b => facetValue(b,key)))].sort((a,b) => {
          if (a === '未填写') return 1
          if (b === '未填写') return -1
          return a.localeCompare(b,'zh')
        })
        if (!values.includes(selected[key])) delete selected[key]
        return {key,label,options:['不限',...values],index:selected[key] ? values.indexOf(selected[key])+1 : 0}
      })
      beans = beans.filter(b => Object.entries(selected).every(([key,value]) => facetValue(b,key) === value))
      if (this.data.ageIndex) {
        const option = ageOptions[this.data.ageIndex]
        beans = beans.filter(b => {
          const age = roastAgeDays(b.roast_date,day)
          return option.unknown ? age === null : age !== null && age > option.days
        })
      }
    }
    // 今日推荐与全部豆子共用同一套豆龄排序；口味推荐保留 AI 给出的先后顺序。
    if (this.data.scope !== 'taste') beans = byAge(beans,day,this.sortOrder)
    const cards = beans.map(b => this.toCard(b,this.data.scope === 'taste' && !query ? byId.get(String(b.id)) : null,pending,day))
    // 推荐卡单独构造，不依赖列表：切到别的 tab 再切回来，抽中的那支不会丢，也不会从列表里消失。
    const luckyBean = this.luckyBeanId ? get(state.beans,this.luckyBeanId) : null
    const lucky = luckyBean ? this.toCard(luckyBean,null,pending,day) : null
    if (this.luckyBeanId && !luckyBean) this.luckyBeanId = null
    const waiting = orders.filter(o => o.status === 'ordered')
    this.setData({cards,lucky,orders:waiting,activeOrders:waiting.length,filters,selected,filtered:Object.keys(selected).length>0 || this.data.ageIndex>0,hasAI:!!this.recs[person.id]})
  },
  toCard(b,rec,pending,day) {
    const existing = pending.find(o => same(o.bean_id,b.id))
    return { id:b.id,roaster:b.roaster,title:b.name,origin:[b.origin,b.process,b.variety].filter(Boolean).join(' · '),
      roastDate:b.roast_date || '',age:roastAgeDays(b.roast_date,day),flavor:b.flavor,story:rec?.story || '',reason:rec?.reason || '', canOrder:b.remaining_grams >= 8,
      shelf:shelfBadge(b,day),stock:stockBar(b),
      existing:existing?.id || '', statusLabel:existing?.statusLabel || '' }
  },
  toggleSort() {
    if (this.data.busy) return
    this.sortOrder = this.sortOrder === 'new' ? 'old' : 'new'
    wx.setStorageSync(SORT_KEY,this.sortOrder)
    this.setData({sortOrder:this.sortOrder,sortText:sortLabel(this.sortOrder)})
    this.renderMenu()
  },
  drawLucky() {
    if (this.data.busy || !this.snapshot) return
    const previous = this.luckyBeanId
    const next = pickRandom(this.snapshot.beans,this.data.day,previous)
    if (!next) {
      const stocked = this.snapshot.beans.some(b => b.remaining_grams >= 8)
      this.setData({lucky:null,luckyNote:stocked ? '库存豆龄都在 90 天以上，去列表里挑一支吧' : '现在没有够一份的豆'})
      return
    }
    this.luckyBeanId = next.id
    this.setData({luckyNote:''})
    if (!previous) { this.renderMenu(); return }
    // 换卡时先淡出再替换，避免「点了像没点」。180ms 后落回不透明。
    this.setData({luckyFlip:true})
    setTimeout(() => {
      if (this.luckyBeanId !== next.id) return
      this.renderMenu()
      this.setData({luckyFlip:false})
    },180)
  },
  choosePerson(e) {
    if (this.data.busy) return
    const selected = this.data.people[Number(e.detail.value)].id
    if (this.data.preferencesOnly) this.settingsPerson = selected
    else wx.setStorageSync(this.selectionKey,selected)
    this.setData({personIndex:Number(e.detail.value),editingPreference:false,notice:'',error:''})
    this.renderMenu()
  },
  chooseScope(e) {
    if (this.data.busy) return
    this.setData({scope:e.currentTarget.dataset.scope,query:'',notice:'',error:'',editingPreference:false})
    this.renderMenu()
  },
  search(e) {
    this.setData({query:e.detail.value,scope:'all',notice:''})
    this.renderMenu()
  },
  chooseFilter(e) {
    const key = e.currentTarget.dataset.key
    const filter = this.data.filters.find(f => f.key === key)
    const index = Number(e.detail.value)
    const selected = {...this.data.selected}
    if (index) selected[key] = filter.options[index]
    else delete selected[key]
    this.setData({selected})
    this.renderMenu()
  },
  clearFilters() {
    this.setData({selected:{},query:'',ageIndex:0})
    this.renderMenu()
  },
  chooseAge(e) {
    this.setData({ageIndex:Number(e.detail.value)})
    this.renderMenu()
  },
  openHistory() {
    const person = this.data.people[this.data.personIndex]
    wx.navigateTo({url:'/pages/order-history/index?person_id='+encodeURIComponent(person.id)})
  },
  async aiMenu() {
    if (this.data.busy) return
    const person = this.data.people[this.data.personIndex]
    this.setData({busy:'根据口味选豆',error:'',notice:''})
    try {
      const response = await recommend({state:this.snapshot,person_id:person.id})
      if (!Array.isArray(response?.items)) throw Error('没有收到可读取的推荐。')
      this.recs[person.id] = response.items
      this.setData({scope:'taste',query:''})
      this.renderMenu()
    } catch (err) { this.setData({error:err.message || String(err)}) }
    finally { this.setData({busy:''}) }
  },
  async order(e) {
    if (this.data.busy) return
    const bean = get(this.snapshot.beans,e.currentTarget.dataset.id)
    if (!bean || bean.remaining_grams < 8) return
    const person = this.data.people[this.data.personIndex]
    const bank = this.snapshot.viewer.account || getApp().globalData.cloudEnv
    const draftKey = ['coffee-pending-order',bank,person.id,bean.id].join(':')
    this.setData({busy:'正在点单',error:'',notice:''})
    try {
      let request = wx.getStorageSync(draftKey)
      if (!request) { request = store.requestId(); wx.setStorageSync(draftKey,request) }
      const o = await store.createOrder({request_id:request,bean_id:bean.id,person_id:person.id,mode:'xbloom'})
      wx.removeStorageSync(draftKey)
      this.snapshot.orders = [o, ...this.snapshot.orders.filter(old => !same(o.id,old.id))]
      this.renderMenu()
      this.setData({notice:'已为' + person.name + '点好「' + bean.name + '」'})
      wx.showModal({confirmColor:'#49666b',title:'点单成功',content:bean.name + ' · ' + (statusLabels[o.status] || o.status),
        confirmText:'查看点单',cancelText:'继续选豆',success:r => {if (r.confirm) {this.setData({scope:'orders',query:''});this.renderMenu()}}})
    } catch (err) { this.setData({error:err.message || String(err)}) }
    finally { this.setData({busy:''}) }
  },
  cancelOrder(e) {
    if (this.data.busy) return
    const id = e.currentTarget.dataset.id
    wx.showModal({confirmColor:'#49666b',title:'取消这份订单？',content:get(this.data.orders,id)?.title || '',confirmText:'确认取消',
      success:async r => {
        if (!r.confirm || this.data.busy) return
        this.setData({busy:'取消点单',error:'',notice:''})
        try {
          const updated = await store.cancelOrder({id})
          this.snapshot.orders = this.snapshot.orders.map(o => same(o.id,id) ? updated : o)
          this.renderMenu()
          this.setData({notice:'订单已取消'})
        } catch (err) { this.setData({error:err.message || String(err)}) }
        finally { this.setData({busy:''}) }
      }})
  },
  editProfile(e) {
    const adding = e.currentTarget.dataset.mode === 'add'
    this.createKey = adding ? store.requestId() : null
    this.editPersonId = adding ? null : this.data.people[this.data.personIndex].id
    this.preferenceChanges = {}
    this.bypassEdited=false
    const mode=adding ? 0 : this.data.bypassPercent ? 1 : this.data.bypassMl ? 2 : 0
    const value=mode===1 ? this.data.bypassPercent : mode===2 ? this.data.bypassMl : ''
    const ratio=adding ? 16 : this.data.targetRatio
    this.setData({editingPreference:true,adding,editName:adding ? '' : this.data.personName,
      editRatio:ratio,editBypassMode:mode,editBypassValue:value,bypassHint:bypassPreview(mode,value,ratio),
      editPrompt:adding ? '' : this.data.recipePrompt || '',notice:'',error:''})
  },
  closeProfile() { this.setData({editingPreference:false}) },
  typeName(e) { this.preferenceChanges.name=e.detail.value.trim(); this.setData({editName:e.detail.value}) },
  chooseRatio(e) {
    const ratio=Number(e.detail.value)
    this.preferenceChanges.target_ratio=ratio
    this.setData({editRatio:ratio,bypassHint:bypassPreview(this.data.editBypassMode,this.data.editBypassValue,ratio)})
  },
  chooseBypass(e) {
    const mode=Number(e.detail.value)
    if (mode===this.data.editBypassMode) return
    const saved=mode===1 ? this.data.bypassPercent : this.data.bypassMl
    const value=mode ? (!this.data.adding && saved) || 10 : ''
    this.bypassEdited=true
    this.setData({editBypassMode:mode,editBypassValue:value,bypassHint:bypassPreview(mode,value,this.data.editRatio)})
  },
  typeBypass(e) {
    this.bypassEdited=true
    const value=e.detail.value
    this.setData({editBypassValue:value,bypassHint:bypassPreview(this.data.editBypassMode,value,this.data.editRatio)})
  },
  typePrompt(e) {
    this.preferenceChanges.recipe_prompt=e.detail.value.trim()
    this.setData({editPrompt:e.detail.value})
  },
  async savePref() {
    if (this.data.busy) return
    const name = this.data.editName.trim()
    if (!name) { this.setData({error:'请填写昵称'}); return }
    if (this.bypassEdited) {
      try {
        const bypass=readBypass(this.data.editBypassMode,this.data.editBypassValue)
        delete this.preferenceChanges.bypass_percent
        delete this.preferenceChanges.bypass_ml
        Object.assign(this.preferenceChanges,bypass)
      } catch (err) { this.setData({error:err.message}); return }
    }
    if (!this.data.adding && !Object.keys(this.preferenceChanges).length) { this.closeProfile(); return }
    this.setData({busy:'保存用户',error:'',notice:''})
    try {
      const saved = this.data.adding
        ? await store.createProfile({...this.preferenceChanges,name,request_id:this.createKey})
        : await store.savePreference({...this.preferenceChanges,person_id:this.editPersonId})
      if (this.data.preferencesOnly) this.settingsPerson = saved.person_id
      else wx.setStorageSync(this.selectionKey,saved.person_id)
      delete this.recs[saved.person_id]
      this.setData({editingPreference:false,notice:'已保存用户资料'})
      await this.reload()
    } catch (err) { this.setData({error:err.message || String(err)}) }
    finally { this.setData({busy:''}) }
  },
  async removeProfile() {
    if (this.data.busy || !this.data.isOperator) return
    const person = this.data.people[this.data.personIndex]
    const answer = await new Promise(resolve => wx.showModal({confirmColor:'#49666b',title:'删除「'+person.name+'」？',
      content:'从点单用户中移除，已有订单和品饮记录保留原署名。',confirmText:'删除用户',success:resolve,fail:()=>resolve({})}))
    if (!answer.confirm) return
    this.setData({busy:'删除用户',error:'',notice:''})
    try {
      await store.removeProfile({person_id:person.id})
      if (!this.data.preferencesOnly || same(wx.getStorageSync(this.selectionKey),person.id)) wx.removeStorageSync(this.selectionKey)
      delete this.recs[person.id]
      this.setData({editingPreference:false,notice:'已删除用户「'+person.name+'」'})
      await this.reload()
    } catch (err) { this.setData({error:err.message || String(err)}) }
    finally { this.setData({busy:''}) }
  },
  openStudio(e) {
    if (!this.data.isOperator) return
    const id = e.currentTarget.dataset.order
    wx.navigateTo({url:'/pages/studio/index' + (id ? '?order_id='+encodeURIComponent(id) : '')})
  },
  openRecords(e) { const id=e.currentTarget.dataset.id; wx.navigateTo({url:'/pages/records/index'+(id ? '?brew_id='+encodeURIComponent(id) : '')}) },
  openInventory() { if (this.data.isOperator) wx.navigateTo({url:'/pages/inventory/index'}) },
  onShareAppMessage() { return {title:'今日咖啡豆单',path:'/pages/menu/index'} },
})
