const config = require('../../config')

Page({
  data: {
    day: '',
    version: config.version,
    links: [
      {page:'menu', title:'点单', art:'order'},
      {page:'studio', title:'制作台', kicker:'接单与冲煮'},
      {page:'inventory', title:'豆库'},
      {page:'records', title:'冲煮记录'},
      {page:'order-history', title:'点单历史', art:'menu'},
      {page:'settings', title:'设置', kicker:'AI、器材与口味'},
    ],
  },
  onShow() {
    const info = wx.getAccountInfoSync?.().miniProgram
    const version = (info?.envVersion === 'release' && info.version) || config.version
    const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0,10)
    this.setData({day,version})
  },
  onShareAppMessage() { return {title:'xbloomBrew',path:'/pages/home/index'} },
})
