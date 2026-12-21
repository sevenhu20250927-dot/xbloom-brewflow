const ai = require('../../lib/personal-deepseek')
const knowledge = require('../../lib/published-knowledge')
const ble = require('../../lib/ble')
const store = require('../../lib/store')
const sections = {ai:'AI 设置',machine:'xBloom 连接',knowledge:'经验库',archive:'个人云档案'}
const scope = '原始豆卡、订单、历次拟方与修方原文、采用记录、杯次、冲煮曲线与判读摘要、设备事件、蓝牙接收报文原文、各品饮人的品评及改分历史、本杯经验、器材和个人偏好（含提示词）'
function confirm(title,content,confirmText) {
  return new Promise((resolve,reject) => wx.showModal({title,content,confirmText,confirmColor:'#49666b',
    success:r=>resolve(r.confirm),fail:reject}))
}
Page({
  data:{section:'',title:'设置',configured:false,busy:false,notice:'',error:'',knowledgeError:'',knowledgeNotice:'',resetForm:true},
  onLoad(options = {}) {
    const section = Object.keys(sections).includes(options.section) ? options.section : ''
    const title = sections[section] || '设置'
    this.setData({section,title,privateMode:!getApp().globalData.cloudEnv,scope})
    wx.setNavigationBarTitle({title})
  },
  async onShow() {
    if (this.data.section === 'archive' && this.data.privateMode) return this.refreshArchive()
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
  async refreshArchive(action) {
    if (this.data.busy) return
    this.setData({busy:true,error:'',comparison:null})
    try {
      let actionError = ''
      try { if (action) await action() }
      catch (err) { actionError = err.message || err.errMsg || '云端操作未确认，请重试。' }
      const {enabled,sharing,canReview,pending,syncedAt,error,conflicts,conflictRows} = await store.archiveStatus()
      this.conflicts = conflictRows || []
      this.setData({archive:{enabled,sharing:sharing ?? null,canReview:!!canReview,pending:pending || 0,conflicts:conflicts || 0,
        last:syncedAt ? new Date(syncedAt).toLocaleString() : '',
        items:this.conflicts.map(({table,id})=>table+' · '+id)},error:actionError || error || ''})
    } catch (err) {
      this.setData({archive:null,error:err.message || err.errMsg || '暂时无法确认云端状态，请重试。'})
    } finally { this.setData({busy:false}) }
  },
  retryArchive() { return this.refreshArchive(() => store.syncArchive()) },
  changeSharing() {
    const sharing = this.data.archive?.sharing
    if (typeof sharing !== 'boolean') return
    return this.refreshArchive(async () => {
      const yes = sharing
        ? await confirm('撤回 Seven 的查看权限？','撤回后停止后续查看，个人备份保留。','撤回')
        : await confirm('授权 Seven 只读查看？','用于产品迭代，范围包括本账号已有及后续同步的'+scope+'。可随时撤回。','授权查看')
      if (yes) await store.setArchiveSharing(!sharing)
    })
  },
  compare(e) {
    const index = Number(e.currentTarget.dataset.index)
    const {local,cloud,cloudOnly} = this.conflicts[index]
    const keys = Object.keys({...local,...cloud}).filter(k=>JSON.stringify(local[k]) !== JSON.stringify(cloud[k]))
    const differences = value => JSON.stringify(Object.fromEntries(keys.map(k=>[k,k in value ? value[k] : '〔无此字段〕'])),null,2)
    this.setData({comparison:this.data.comparison?.index === index ? null :
      {index,cloudOnly:!!cloudOnly,local:differences(local),cloud:differences(cloud)}})
  },
  resolve(e) {
    const {table,id,revision,cloudOnly} = this.conflicts[this.data.comparison.index]
    const {choice} = e.currentTarget.dataset
    const label = choice === 'local' ? '本机' : '云端'
    return this.refreshArchive(async () => {
      const message = cloudOnly ? '云端记录不可覆盖。使用云端版本，本机原记录另存副本。' : '将以'+label+'内容覆盖另一端的记录，另一版留作本机副本。'
      if (await confirm('使用'+label+'版本？',table+' · '+id+' '+message,'使用'+label)) {
        await store.resolveArchive({table,id,choice,revision})
      }
    })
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
