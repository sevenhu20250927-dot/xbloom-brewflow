const layoutKey = 'bean-catalog-layout'

function readListMode() {
  return wx.getStorageSync(layoutKey) !== 'grid'
}

function chooseLayout(e) {
  const layout = e.currentTarget.dataset.layout
  const listMode = layout !== 'grid'
  if (listMode === this.data.listMode) return
  this.setData({listMode,expandedBeanId:null})
  wx.setStorageSync(layoutKey,layout)
}

function toggleBeanDetails(e) {
  if (!this.data.listMode) return
  const id = e.currentTarget.dataset.id
  this.setData({expandedBeanId:this.data.expandedBeanId === id ? null : id})
}

module.exports = {readListMode,chooseLayout,toggleBeanDetails}
