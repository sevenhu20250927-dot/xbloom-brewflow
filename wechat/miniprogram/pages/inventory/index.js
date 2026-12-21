const store = require('../../lib/store')
const {agSource} = require('../../lib/feedback-decision')
const {recognize,recognizeText} = require('../../lib/bean-photo')
const {readListMode,chooseLayout,toggleBeanDetails} = require('../../components/bean-catalog/layout')

const {byAge,beanCard,stockSummary,bucketDay,processOptions,matchesBean} = require('../../lib/menu-daily')
const textFields = [
  {key:'roaster',label:'烘焙商'}, {key:'name',label:'豆名',required:true},
  {key:'origin',label:'产地'}, {key:'variety',label:'品种'}, {key:'process',label:'处理法'},
  {key:'roast_level',label:'烘焙度'}, {key:'storage_state',label:'保存方式'},
  {key:'flavor',label:'风味描述'}, {key:'brew_notes',label:'同批冲煮依据（选填）'},
  {key:'ag_basis',label:'AG 色标、整豆或粉色、估值依据（选填）'}
]
const labels = {total_grams:'总克数',remaining_grams:'剩余克数',price_total:'采购总价',ag_color:'AG 色值'}
const cardFields = ['id',...textFields.map(f => f.key),...Object.keys(labels),'ag_estimated','ag_source','roast_date']
function asForm(bean = {}) {
  const source = agSource(bean)
  const f = {ag_estimated:!['measured','label'].includes(source),ag_label:source==='label'}
  for (const k of cardFields) {
    if (k === 'id' || k === 'ag_estimated' || k === 'ag_source') continue
    f[k] = bean[k] == null || (k === 'ag_color' && source === 'missing') ? '' : String(bean[k])
  }
  return f
}
function checked(form, allowUnknownTotal) {
  const data = {}
  for (const f of textFields) data[f.key] = form[f.key].trim()
  if (!data.name) throw Error('请填写豆名')
  for (const [k,label] of Object.entries(labels)) {
    const raw = form[k].trim()
    if (!raw && (k === 'price_total' || k === 'total_grams' && allowUnknownTotal)) data[k] = null
    else if (!raw && k === 'ag_color') data[k] = 90
    else {
      if (!raw || !Number.isFinite(Number(raw)) || Number(raw) < 0) throw Error('请核对'+label)
      data[k] = Number(raw)
    }
  }
  if (data.total_grams != null && data.remaining_grams > data.total_grams) throw Error('剩余克数不能大于总克数')
  if (data.ag_color > 150) throw Error('AG 色值超出范围')
  data.ag_estimated = !form.ag_color.trim() || form.ag_estimated
  data.ag_source = form.ag_color.trim() ? (data.ag_estimated ? 'estimated' : form.ag_label ? 'label' : 'measured') : 'missing'
  data.roast_date = form.roast_date || ''
  return data
}
function chooseFile() {
  return new Promise((resolve,reject) => wx.chooseMessageFile({count:1,type:'file',extension:['json'],
    success:r => resolve(r.tempFiles[0]),fail:reject}))
}

Page({
  data:{textFields,processOptions,listMode:true,processKey:'all',sortOrder:'new',summary:'',beanList:[],query:'',history:false,stockCount:0,consumedCount:0,operator:false,editing:false,busy:false,recognizing:false,scanError:'',labelText:'',showText:false,photoDraft:false,form:asForm(),importList:[],selected:0,notice:'',error:''},
  onShow(){
    this.setData({listMode:readListMode()})
    clearInterval(this.inventoryTimer)
    this.inventoryTimer=setInterval(()=>{
      if (!this.data.editing && !this.data.busy) this.syncBeans()
    },30000)
    this.refresh().then(()=>this.syncBeans()).catch(e=>this.setData({error:e.message}))
  },
  onHide(){clearInterval(this.inventoryTimer)},
  onUnload(){clearInterval(this.inventoryTimer)},
  async syncBeans(resolve) {
    if (getApp().globalData.cloudEnv || this.data.syncing) return
    this.setData({syncing:true,error:'',syncLabel:'正在同步私人豆库…'})
    try {
      const result = await store.syncInventory(resolve?.choice ? resolve : undefined)
      this.setData({conflicts:result.conflicts,syncLabel:result.conflicts.length ? '有豆卡需要核对' :
        '已同步 · '+new Date(result.syncedAt).toLocaleTimeString()})
      await this.refresh()
    } catch (e) {this.setData({syncLabel:'本地已保留 · 云端同步未完成',error:e.errMsg || e.message})}
    finally {this.setData({syncing:false})}
  },
  resolveBean(e) {
    const item=this.data.conflicts[Number(e.currentTarget.dataset.index)]
    if (item.cloudOnly) {
      wx.showModal({title:'核对待同步变更',content:item.reason+'。保留云端库存并撤销这袋豆待同步的变更？',confirmText:'保留云端',success:r=>{
        if (r.confirm) this.syncBeans({...item,choice:'cloud'})
      }})
      return
    }
    wx.showActionSheet({itemList:['保留本机 · '+item.localGrams+' g',...(item.remoteRevision ? ['使用云端 · '+item.cloudGrams+' g'] : [])],success:r=>
      this.syncBeans({...item,choice:r.tapIndex===0?'local':'cloud'})})
  },
  async refresh() {
    const s = await store.state()
    this.beans = s.beans
    this.setData({operator:s.viewer.role === 'operator',privateMode:!getApp().globalData.cloudEnv})
    this.filter(this.data.query)
  },
  filter(q) {
    const needle = q.trim().toLowerCase()
    const beans = this.beans || []
    const consumedCount = beans.filter(b => b.remaining_grams === 0).length
    const day = bucketDay()
    const rows = beans.filter(b => (b.remaining_grams === 0) === this.data.history && matchesBean(b,needle,this.data.processKey))
    const sorted = byAge(rows,day,this.data.sortOrder)
    this.setData({consumedCount,stockCount:beans.length-consumedCount,summary:stockSummary(rows),
      beanList:sorted.map(b => ({...beanCard(b,day),storage:b.storage_state,remaining_grams:b.remaining_grams,
        agLabel:agSource(b) === 'missing' ? '未提供' : b.ag_color + (agSource(b) === 'measured' ? '（实测）' : agSource(b)==='label' ? '（袋标）' : '（估值或待核实）'),
        totalLabel:b.total_grams == null ? '未知' : b.total_grams + ' g'}))})
  },
  chooseLayout,toggleBeanDetails,
  chooseProcess(e) {
    this.setData({processKey:e.currentTarget.dataset.key})
    this.filter(this.data.query)
  },
  toggleSort() {
    this.setData({sortOrder:this.data.sortOrder==='new' ? 'old' : 'new'})
    this.filter(this.data.query)
  },
  clearFilters() {
    this.setData({processKey:'all',query:''})
    this.filter('')
  },
  search(e){ this.setData({query:e.detail.value}); this.filter(e.detail.value) },
  chooseList(e) {
    this.setData({history:e.currentTarget.dataset.scope === 'history'})
    this.filter(this.data.query)
  },
  async consumeBag(e) {
    if (this.data.busy || !this.data.operator) return
    const bean = this.beans.find(b => b.id === e.currentTarget.dataset.id)
    if (!bean || !(bean.remaining_grams > 0)) return
    this.setData({busy:true,error:'',notice:''})
    try {
      const answer = await new Promise((resolve,reject) => wx.showModal({confirmColor:'#49666b',title:'这袋豆子已用完？',
        content:'「'+bean.name+'」的剩余 '+bean.remaining_grams+' g 将归零，豆卡移入历史消耗。',
        confirmText:'移入历史',success:resolve,fail:reject}))
      if (!answer.confirm) return
      await store.saveBean({id:bean.id,remaining_grams:0,expected_updated_at:bean.updated_at})
      this.setData({notice:'「'+bean.name+'」已移入历史消耗。'})
      await this.refresh()
      if (this.data.privateMode) await this.syncBeans()
    } catch (err) {this.setData({error:err.message || err.errMsg || '保存失败，请刷新库存'})}
    finally {this.setData({busy:false})}
  },
  edit(e) {
    if (this.data.busy || !this.data.operator) return
    const id = e.currentTarget.dataset.id
    this.original = id ? this.beans.find(b => b.id === id) : null
    if (id && !this.original) return
    this.setData({editing:true,photoDraft:false,scanError:'',newBean:!this.original,form:asForm(this.original || {}),importList:[],notice:'',error:''})
    wx.pageScrollTo({scrollTop:0,duration:100})
  },
  toggleLabelText() {
    this.setData({showText:!this.data.showText,scanError:''})
    wx.pageScrollTo({scrollTop:0,duration:100})
  },
  confirmPhoto(e) {
    if (this.data.busy || !this.data.operator) return
    wx.showModal({title:'拍豆袋入库',content:'将一张包装标签照片发给 DeepSeek，核对后保存。',confirmText:'选择照片',
      success:r=>{
        if (!r.confirm) return
        this.setData({showText:false})
        wx.pageScrollTo({scrollTop:0,duration:100})
        this.scanBag(e)
      }})
  },
  inputLabelText(e) { this.setData({labelText:e.detail.value}) },
  async scanBag(e) {
    if (this.data.busy || !this.data.operator) return
    this.setData({busy:true,recognizing:true,scanError:'',error:'',notice:''})
    try {
      const fromText = e.currentTarget.dataset.source === 'text'
      const bean = fromText ? await recognizeText(this.data.labelText) : await recognize()
      this.original = null
      this.setData({editing:true,newBean:true,photoDraft:true,labelText:'',showText:false,form:asForm(bean),importList:[]})
      wx.pageScrollTo({scrollTop:0,duration:100})
    } catch(e) {
      const msg = e.errMsg || ''
      if (!/cancel/i.test(msg)) this.setData({scanError:e.message || (/auth|deny/i.test(msg) ? '请在微信设置允许相机或相册权限，或手动录入豆卡。' : '无法读取照片，请重新选图。')})
    } finally { this.setData({busy:false,recognizing:false}) }
  },
  update(e) {
    const field = e.currentTarget.dataset.field
    const value = e.detail.value
    if (field === 'ag_color' && !value) {
      this.setData({'form.ag_color':'','form.ag_estimated':true,'form.ag_label':false})
    } else this.setData({['form.'+field]:value})
  },
  chooseAgSource(e) {
    this.setData({'form.ag_estimated':e.detail.value === 'estimated','form.ag_label':e.detail.value === 'label'})
  },
  clearDate(){ this.setData({'form.roast_date':''}) },
  close(){ if (!this.data.busy) this.setData({editing:false,error:'',importList:[],selected:0}) },
  async save() {
    if (this.data.busy) return
    this.setData({busy:true,notice:'',error:''})
    try {
      const data = checked(this.data.form,this.original && this.original.total_grams == null)
      if (this.original) {
        const old = checked(asForm(this.original),true)
        const changed = {id:this.original.id,expected_updated_at:this.original.updated_at}
        for (const k of Object.keys(data)) if (data[k] !== old[k]) changed[k] = data[k]
        if (changed.ag_color !== undefined) changed.ag_source = data.ag_source
        await store.saveBean(changed)
      } else await store.saveBean(data)
      this.setData({editing:false,notice:'豆卡已保存'})
      await this.refresh()
      await this.syncBeans()
    } catch (e) { this.setData({error:e.message}) }
    finally { this.setData({busy:false}) }
  },
  async pick() {
    if (this.data.busy || !this.data.operator) return
    this.setData({busy:true,error:'',scanError:'',notice:'',importList:[],editing:false,showText:false})
    wx.pageScrollTo({scrollTop:0,duration:100})
    try {
      const file = await chooseFile()
      if (!file || file.size > 4*1024*1024) throw Error('请选择小于 4 MB 的豆卡 JSON')
      const doc = JSON.parse(wx.getFileSystemManager().readFileSync(file.path,'utf8'))
      if (!doc || doc.format !== 'brewflow.inventory.v1' || !Array.isArray(doc.beans)) throw Error('文件不是 BrewFlow 豆卡导出格式')
      const existing = new Set(this.beans.map(b => b.id))
      const records = new Map()
      for (const row of doc.beans) {
        if (!row || typeof row !== 'object' || !/^[1-9][0-9]*$/.test(String(row.id || ''))) throw Error('导入文件内豆卡编号无效')
        const id = String(row.id)
        if (records.has(id)) throw Error('文件中出现重复豆卡编号 '+id)
        const item = {}
        cardFields.forEach(k => { if (row[k] !== undefined) item[k] = row[k] })
        item.id = id
        records.set(id,item)
      }
      this.importRows = records
      const list = Array.from(records.values(),r => ({id:r.id,name:r.name || '未填写豆名',roaster:r.roaster || '',
        remaining:r.remaining_grams,exists:existing.has(r.id),checked:!existing.has(r.id)}))
      this.setData({importList:list,selected:list.filter(item => item.checked).length,notice:list.length ? '' : '文件里没有可导入的豆卡'})
    } catch (e) {
      if (!/cancel/i.test(String(e.errMsg || ''))) this.setData({error:e.message || e.errMsg || '读取失败'})
    } finally { this.setData({busy:false}) }
  },
  select(e) {
    const ids = new Set(e.detail.value)
    this.setData({importList:this.data.importList.map(item => ({...item,checked:!item.exists && ids.has(item.id)})),selected:ids.size})
  },
  async importBeans() {
    if (this.data.busy || !this.data.operator || !this.data.selected) return
    this.setData({busy:true,notice:'',error:''})
    const rows = this.data.importList.filter(item => item.checked && !item.exists)
    let count = 0
    try {
      for (const item of rows) {
        try { await store.importBean(this.importRows.get(item.id)) }
        catch (e) { throw Error(item.name+'（#'+item.id+'） '+e.message) }
        count++
      }
      this.setData({notice:'已处理 '+count+' 张豆卡；已有库存保留原值。',importList:[],selected:0})
    } catch (e) {
      this.setData({error:'已处理 '+count+' 张，随后停止。'+e.message})
    } finally {
      try {
        await this.refresh()
        const ids = new Set(this.beans.map(b => b.id))
        const list = this.data.importList.map(item => ({...item,exists:ids.has(item.id),checked:!ids.has(item.id) && item.checked}))
        this.setData({importList:list,selected:list.filter(item => item.checked).length})
      } catch (e) { this.setData({error:e.message}) }
      this.setData({busy:false})
    }
  }
})
