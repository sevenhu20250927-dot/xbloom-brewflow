const ai = require('../../lib/personal-deepseek')
const knowledge = require('../../lib/published-knowledge')
const ble = require('../../lib/ble')
const sections = {ai:'AI 设置',machine:'xBloom 连接',knowledge:'经验库'}
Page({
  data:{section:'',title:'设置',configured:false,busy:false,notice:'',error:'',knowledgeError:'',knowledgeNotice:'',resetForm:true},
  onLoad(options = {}) {
    const section = Object.keys(sections).includes(options.section) ? options.section : ''
    const title = sections[section] || '设置'
    this.setData({section,title})
    wx.setNavigationBarTitle({title})
  },
  async onShow() {
    if (this.data.section === 'ai') {
      this.setData({configured:ai.configured()})
      return
    }
    if (this.data.section === 'machine') {
      try { this.setData({savedMachine:ble.rememberedDevice(),machineError:''}) }
      catch (_) { this.setData({machineError:'无法读取本机保存的 xBloom，请重新打开设置。'}) }
      return
    }
    if (this.data.section !== 'knowledge') return
    this.setData({canEdit:false,knowledgeError:'',knowledgeNotice:''})
    try { this.setData({canEdit:(await knowledge.request('identity')).canEdit === true}) }
    catch (err) { this.setData({knowledgeError:err.message || '暂时无法读取经验库权限，请稍后重试。'}) }
  },
  forgetMachine() {
    try {
      ble.forgetDevice()
      this.setData({savedMachine:null,machineError:''})
    } catch (_) { this.setData({machineError:'清除失败，请重试。'}) }
  },
  async copyBinding() {
    this.setData({knowledgeError:'',knowledgeNotice:''})
    try {
      const {code,canEdit} = await knowledge.request('identity')
      if (!code) throw Error('尚未取得当前账号绑定码')
      this.setData({canEdit:canEdit === true})
      try { await wx.setClipboardData({data:code}) }
      catch (_) { throw Error('已取得绑定码，但复制失败，请再试一次。') }
      this.setData({knowledgeNotice:'已复制当前微信的经验库绑定码。'})
    } catch (err) { this.setData({knowledgeError:err.message || '暂时无法取得经验库绑定码，请稍后重试。'}) }
  },
  async change(action, message) {
    if (this.data.busy) return
    this.setData({busy:true,error:'',notice:''})
    try {
      await action()
      this.setData({configured:ai.configured(),notice:message,resetForm:false},() => this.setData({resetForm:true}))
    } catch(e) { this.setData({error:e.message}) }
    finally { this.setData({busy:false}) }
  },
  save(e) { return this.change(() => ai.saveKey(e.detail.value.apiKey),'已保存到当前微信账号的这台设备。') },
  clear() { return this.change(ai.removeKey,'已清除本机保存的 Key。') }
})
