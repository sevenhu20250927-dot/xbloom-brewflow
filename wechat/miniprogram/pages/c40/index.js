const store = require('../../lib/store')
const mills = require('../../lib/grinders')
const same = (a,b) => a != null && b != null && String(a) === String(b)

function availableGrinders(recipes, saved) {
  // Keep the physical IDs and last-used axle of mills in earlier cups.
  const unique = new Map()
  for (const recipe of recipes) {
    const gear = mills.gearOf(recipe)
    if (!gear?.grinder_id || unique.has(gear.grinder_id)) continue
    unique.set(gear.grinder_id,{id:gear.grinder_id,model:gear.model || 'c40',name:gear.name,axle:gear.axle || ''})
  }
  for (const row of saved || []) if (!unique.has(row.id)) unique.set(row.id,row)
  const preset = unique.get('primary-c40') || {id:'primary-c40',model:'c40',name:'C40'}
  unique.delete(preset.id)
  return [preset,...unique.values()]
}

Page({
  data:{loading:true,ready:false,busy:false,error:'',orderTitle:'',model:'',
    grinders:[],grinderId:'',adding:false,addName:'',addC40:false,axle:'',setting:''},
  onLoad(options) {
    this.orderId = options.order_id
    this.revision = options.revision
  },
  onShow() { return this.reload() },
  onUnload() { this.closed = true },
  async readOrder() {
    const state = await store.state()
    if (state.viewer?.role !== 'operator') throw Error('磨豆机设置仅供制作人使用。')
    const order = state.orders.find(row => same(row.id,this.orderId))
    if (!order || order.status !== 'ordered') throw Error('这份订单已移出待制作队列。')
    if (this.revision != null && !same(this.revision,order.revision || 0)) throw Error('订单已变更，请返回制作台重新选择。')
    return {state,order}
  },
  async reload() {
    const serial = this.reloadSerial = (this.reloadSerial || 0)+1
    this.setData({loading:true,ready:false,error:'',busy:false})
    try {
      const {state,order} = await this.readOrder()
      if (this.closed || serial !== this.reloadSerial) return
      this.revision = order.revision || 0
      const grinders = availableGrinders(state.recipes,state.grinders)
      const owner = state.viewer.account || 'shared'
      const reset = owner !== this.owner || !grinders.some(row=>row.id===this.data.grinderId)
      this.owner = owner
      const person = state.people.find(row => same(row.id,order.person_id))
      const bean = state.beans.find(row => same(row.id,order.bean_id))
      this.setData({loading:false,ready:true,orderTitle:[person?.name,bean?.name].filter(Boolean).join(' · '),
        grinders})
      if (reset) this.selectMill(grinders[0])
    } catch (err) {
      if (!this.closed && serial === this.reloadSerial) this.setData({loading:false,error:err.message || String(err)})
    }
  },
  chooseGrinder(e) {
    const row = this.data.grinders.find(row=>row.id===e.currentTarget.dataset.id)
    if (row && (row.id!==this.data.grinderId || this.data.adding)) this.selectMill(row)
  },
  selectMill(row) {
    this.setData({grinderId:row.id,model:row.model,axle:row.axle || '',setting:'',adding:false,addName:'',addC40:false,error:''})
  },
  openAdd() {
    this.addId = store.requestId()
    this.setData({adding:true,addName:'',addC40:false,error:''})
  },
  cancelAdd() { this.setData({adding:false,error:''}) },
  typeName(e) { this.setData({addName:e.detail.value,error:''}) },
  setAddC40(e) { this.setData({addC40:e.detail.value}) },
  async saveGrinder() {
    if (this.data.busy || !this.data.ready || !this.data.adding) return
    this.setData({busy:true,error:''})
    try {
      const row = await store.addGrinder({request_id:this.addId,name:this.data.addName,c40:this.data.addC40})
      if (this.closed) return
      this.setData({grinders:[...this.data.grinders.filter(mill=>mill.id!==row.id),row]})
      this.selectMill(row)
    } catch (err) {
      if (!this.closed) this.setData({error:err.message || String(err)})
    } finally {
      if (!this.closed) this.setData({busy:false})
    }
  },
  chooseAxle(e) { this.setData({axle:e.detail.value,setting:'',error:''}) },
  typeSetting(e) { this.setData({setting:e.detail.value,error:''}) },
  async continueToStudio() {
    const {ready,busy,model,grinderId,axle,setting,grinders} = this.data
    if (!ready || busy || this.data.adding) return
    const selected = grinders.find(mill=>mill.id===grinderId)
    if (!selected) return this.setData({error:'请选择磨豆机。'})
    const gear = {grinder_id:grinderId,name:selected.name}
    try {
      if (model==='c40') {
        if (!['standard','red_clix'].includes(axle)) throw Error('请选择本杯使用的 C40 调节轴。')
        if (!/^\d+$/.test(setting) || !Number.isSafeInteger(Number(setting)) || Number(setting)<1) throw Error('请填写从零点调开的正整数格数。')
        Object.assign(gear,{axle,clicks:Number(setting)})
      } else Object.assign(gear,mills.checkDialGear({model,setting}))
    } catch (err) { this.setData({error:err.message}); return }
    this.setData({busy:true,error:''})
    try {
      await this.readOrder()
    } catch (err) {
      if (!this.closed) this.setData({busy:false,ready:false,error:err.message || String(err)})
      return
    }
    if (!this.closed) wx.navigateTo({url:'/pages/studio/index?entry=grinder&order_id='+encodeURIComponent(this.orderId)+
      '&revision='+encodeURIComponent(this.revision)+'&gear='+encodeURIComponent(JSON.stringify(gear)),
      fail:err => this.setData({busy:false,error:err.errMsg || '无法打开制作台，请重试。'})})
  },
})
