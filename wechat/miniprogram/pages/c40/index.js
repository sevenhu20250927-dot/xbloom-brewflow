const store = require('../../lib/store')
const mills = require('../../lib/grinders')
const same = (a,b) => a != null && b != null && String(a) === String(b)

function availableGrinders(recipes) {
  const unique = new Map()
  // Newest approved recipe first; the same physical mill can change axles.
  for (const recipe of recipes) {
    const gear = mills.gearOf(recipe)
    if (!gear?.grinder_id || unique.has(gear.grinder_id)) continue
    unique.set(gear.grinder_id,{id:gear.grinder_id,model:gear.model || 'c40',name:gear.name,axle:gear.axle || ''})
  }
  return [...unique.values()]
}

Page({
  data:{loading:true,ready:false,busy:false,error:'',orderTitle:'',models:mills.models,model:'',
    grinders:[],grinderId:'',newGrinder:false,name:'',axle:'',setting:''},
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
      this.available = availableGrinders(state.recipes)
      const person = state.people.find(row => same(row.id,order.person_id))
      const bean = state.beans.find(row => same(row.id,order.bean_id))
      this.setData({loading:false,ready:true,orderTitle:[person?.name,bean?.name].filter(Boolean).join(' · '),
        grinders:this.available.filter(row=>row.model===this.data.model)})
    } catch (err) {
      if (!this.closed && serial === this.reloadSerial) this.setData({loading:false,error:err.message || String(err)})
    }
  },
  chooseModel(e) {
    const model = e.currentTarget.dataset.model
    if (!mills.modelLabel(model) || model===this.data.model) return
    const grinders = this.available.filter(row=>row.model===model)
    this.setData({model,grinders})
    this.selectMill(grinders[0])
  },
  selectMill(row) {
    const model = this.data.model
    const additional = !row && this.data.grinders.length>0
    this.setData({grinderId:row?.id || (additional ? store.requestId() : 'primary-'+model),
      newGrinder:additional,name:row?.name || (additional ? '' : mills.modelLabel(model)),axle:row?.axle || '',setting:'',error:''})
  },
  chooseGrinder(e) { this.selectMill(this.data.grinders.find(row=>row.id===e.detail.value)) },
  typeName(e) { this.setData({name:e.detail.value,error:''}) },
  chooseAxle(e) { this.setData({axle:e.detail.value,setting:'',error:''}) },
  typeSetting(e) { this.setData({setting:e.detail.value,error:''}) },
  async continueToStudio() {
    const {ready,busy,model,grinderId,name,axle,setting} = this.data
    if (!ready || busy) return
    if (!model || !name.trim()) return this.setData({error:'请选择磨豆机，并填写名称。'})
    const gear = {grinder_id:grinderId,name:name.trim()}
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
