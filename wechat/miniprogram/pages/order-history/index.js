const store = require('../../lib/store')
const {ordersFor,menuSelection} = require('../../lib/menu-orders')

Page({
  data:{loading:true,error:'',rows:[],personName:''},
  onLoad(options) { this.personId = options.person_id },
  onShow() { this.reload() },
  async reload() {
    this.setData({loading:true,error:'',rows:[]})
    try {
      const state = await store.state()
      const {people,index} = menuSelection(state)
      const person = state.viewer.role === 'operator' && this.personId != null
        ? state.people.find(p => String(p.id) === String(this.personId))
        : people[index]
      if (!person && this.personId != null) throw Error('找不到这位点单人。')
      if (!person) { this.setData({personName:''}); return }
      const id = person.id
      const rows = ordersFor(state,id).filter(o => o.status !== 'ordered').map(order => {
        const date = new Date(order.created_at)
        const when = Number.isFinite(date.getTime()) ? date.toLocaleDateString() + ' ' +
          [date.getHours(),date.getMinutes()].map(n => String(n).padStart(2,'0')).join(':') : ''
        return {...order,when}
      })
      this.setData({rows,personName:person.name})
    } catch (err) { this.setData({error:err.message || String(err)}) }
    finally { this.setData({loading:false}) }
  },
  openBrew(e) {
    wx.navigateTo({url:'/pages/records/index?brew_id='+encodeURIComponent(e.currentTarget.dataset.id)})
  },
})
