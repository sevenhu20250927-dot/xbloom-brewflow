const {category} = require('./menu-daily')
const statusLabels = {ordered:'待制作', brewing:'制作中', completed:'已完成', cancelled:'已取消',
  failed:'制作失败', needs_review:'待核对'}

function ordersFor(state, personId) {
  const beans = new Map(state.beans.map(bean => [String(bean.id),bean]))
  return state.orders.filter(order => String(order.person_id) === String(personId)).map(order => {
    const bean = beans.get(String(order.bean_id))
    return {...order, title:bean?.name || '咖啡', group:category(bean).key,
      statusLabel:order.status === 'cancelled' && order.brew_id ? '已作废' : statusLabels[order.status] || order.status}
  })
}
function menuSelection(state) {
  const key = 'coffee-menu-person-'+(state.viewer.account || getApp().globalData.cloudEnv)
  const operator = state.viewer.role === 'operator'
  const people = state.people.filter(p => !p.archived && (operator || String(p.id) === String(state.viewer.person_id)))
  const selected = wx.getStorageSync(key) || state.viewer.person_id
  const index = Math.max(0,people.findIndex(p => String(p.id) === String(selected)))
  return {key,people,index}
}

module.exports = {ordersFor,statusLabels,menuSelection}
