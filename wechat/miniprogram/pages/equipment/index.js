const store = require('../../lib/store')
const {grinderList,dripperList,internalGrinder} = require('../../lib/equipment')

Page({
  data:{kind:'grinders',label:'磨豆机',rows:[],ready:false,busy:false,error:'',editing:'',name:'',c40:false},
  onLoad(options) {
    const drippers = options.kind === 'drippers'
    const label = drippers ? '滤杯' : '磨豆机'
    this.setData({kind:drippers ? 'drippers' : 'grinders',label})
    wx.setNavigationBarTitle({title:label+'管理'})
    this.reload()
  },
  async reload() {
    this.setData({ready:false,error:''})
    try {
      const state = await store.state()
      if (state.viewer.role !== 'operator') throw Error('器材清单由制作人管理。')
      const rows = this.data.kind === 'drippers' ? dripperList(state.drippers) : [state.internalGrinder || internalGrinder,...grinderList(state.recipes,state.grinders)]
      this.setData({rows,ready:true})
    } catch (err) { this.setData({error:err.message || '读取器材失败'}) }
  },
  edit(e) {
    const row = this.data.rows.find(item=>item.id===e.currentTarget.dataset.id)
    this.editId = row?.id || store.requestId()
    this.setData({editing:row ? 'edit' : 'add',name:row?.name || '',prompt:row?.recipe_prompt || '',internal:row?.model==='xbloom',c40:false,error:''})
  },
  closeEditor() { this.setData({editing:'',error:''}) },
  typeName(e) { this.setData({name:e.detail.value}) },
  typePrompt(e) { this.setData({prompt:e.detail.value}) },
  setC40(e) { this.setData({c40:e.detail.value}) },
  async change(e) {
    if (this.data.busy || !this.data.ready) return
    this.setData({busy:true,error:''})
    try {
      const {kind,editing,c40} = this.data
      const row = this.data.rows.find(item=>item.id===e.currentTarget.dataset.id)
      if (row) await store.saveEquipment({kind,id:row.id,archived:!row.archived})
      else if (editing) {
        const name = this.data.name.trim()
        if (!name) throw Error('请填写名称')
        const recipe_prompt = this.data.prompt.trim()
        if (editing === 'add' && kind === 'grinders') await store.addGrinder({request_id:this.editId,name,c40,recipe_prompt})
        else await store.saveEquipment({kind,id:this.editId,create:editing==='add',name,recipe_prompt})
      }
      this.setData({editing:''})
      await this.reload()
    } catch (err) { this.setData({error:err.message || '保存失败，请重试'}) }
    finally { this.setData({busy:false}) }
  },
})
