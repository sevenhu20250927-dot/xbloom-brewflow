function readResult(method) {
  if (typeof wx[method] !== 'function') return Promise.resolve({status: '接口不存在'})
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve({status: '20 秒未收到回调'}), 20000)
    function finish(status, result) {
      clearTimeout(timer)
      resolve({status, result})
    }
    try {
      wx[method]({
        success: result => finish('success', result),
        fail: result => finish('fail', result)
      })
    } catch (error) {
      finish('同步异常', {name: error?.name, message: error?.message || String(error), ...error})
    }
  })
}

Page({
  data: {busy: false, details: ''},
  onUnload() { this.closed = true },
  async diagnose() {
    if (this.data.busy) return
    this.setData({busy: true, details: ''})
    const report = {}
    const display = () => {
      if (!this.closed) this.setData({details: JSON.stringify(report, null, 2)})
    }
    try {
      try {
        const {platform, system, version, SDKVersion} = wx.getSystemInfoSync()
        report.runtime = {platform, system, version, SDKVersion}
      } catch (error) {
        report.runtime = {error: error.message || String(error)}
      }
      report.canIUse = typeof wx.canIUse === 'function' ? wx.canIUse('openBluetoothAdapter') : null
      display()
      report.getSetting = await readResult('getSetting')
      if (this.closed) return
      display()
      report.openBluetoothAdapter = await readResult('openBluetoothAdapter')
    } catch (error) {
      report.diagnosticError = error.message || String(error)
    } finally {
      display()
      if (!this.closed) this.setData({busy: false})
    }
  }
})
