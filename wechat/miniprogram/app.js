const config = require('./config')
const store = require('./lib/store')
App({
  globalData: {cloudEnv: config.useSharedWorkspace ? config.cloudEnv : '', rinseMl: 50},
  onShow() {
    if (!this.globalData.cloudEnv && config.cloudEnv && wx.cloud) {
      // During the first onShow, getApp() may not yet return the registered instance.
      store.resumeArchive(this)
      store.scheduleSync(this)
    }
  },
  onLaunch() {
    const rinse = Number(wx.getStorageSync('coffee-rinse-ml'))
    if (Number.isInteger(rinse) && rinse >= 1 && rinse <= 500) this.globalData.rinseMl = rinse
    if (config.cloudEnv && wx.cloud) wx.cloud.init({env: config.cloudEnv})
    if (!this.globalData.cloudEnv && config.cloudEnv) {
      wx.onNetworkStatusChange?.(({isConnected})=>{
        if (isConnected) {
          store.scheduleArchive()
          store.scheduleSync()
        }
      })
    }
  }
})
