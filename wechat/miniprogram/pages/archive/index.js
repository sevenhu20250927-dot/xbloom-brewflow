const store = require('../../lib/store')
const {pageOf,chartPage} = require('../records/index.trace.js')
const {choices} = require('../../lib/cup-feedback')
const labels = {orders:'订单',plan_versions:'拟方',plan_selections:'采用',recipes:'审核配方',brews:'杯次',
  bean_versions:'豆卡',feedback:'当前品评',feedback_versions:'品评修订',experiences:'本杯经验',
  grinders:'磨豆机',drippers:'滤杯',equipment:'内置磨',preferences:'个人偏好',order_requests:'点单请求',open_orders:'待处理索引'}
const origins = {ai:'AI',rule:'本地规则',manual:'手调',reuse:'复用'}
const modes = {xbloom:'xBloom 全机',grind_own:'自行研磨',c40:'C40 手磨',external:'其他自研磨',manual:'全手冲'}
const statuses = {ordered:'待制作',cancelled:'已取消',brewing:'制作中',needs_review:'待现场核对',
  completed:'已完成',failed:'失败',pending:'等待结果',succeeded:'拟方成功'}
const beans = {legacy:'最早可恢复版本',inventory:'库存同步',edit:'录入或编辑'}
const when = time => time ? new Date(time).toLocaleString() : ''
const keyOf = row => row.table+':'+row.id
const tabNames = ['订单','豆卡','全部记录']
const streams = {samples:'原始采样',events:'设备事件',packets:'蓝牙接收帧'}
const noTrace = {trace:null,log:null,samples:[],sampleRange:null}
const empty = {busy:false,error:'',users:[],target:'',items:[],tab:0,query:'',more:false,previous:false,
  beanId:'',group:null,raw:null,...noTrace}

function addRows(map,rows) {
  for (const row of rows) {
    const key = keyOf(row)
    if (!map.has(key) || row.revision > map.get(key).revision) {
      map.set(key,{...row,type:row.table.replace(/^(c40|external)_/,'')})
    }
  }
}

function card(row, group, names) {
  const {id,type,value:v} = row
  const content = v.snapshot || v
  const tags = [statuses[v.status] || v.status]
  if (type === 'orders') tags.push(modes[v.mode] || v.mode,v.person_id != null && '品饮人 '+v.person_id)
  if (type === 'recipes' && row.link) tags.push('按编号查看原方')
  let note = content.note || content.text || ''
  if (type === 'bean_versions') tags.push(beans[v.source])
  if (type === 'plan_versions') {
    tags.unshift(origins[v.origin], v.model)
    if (group && v.status === 'succeeded') {
      const selection = group.filter(r => r.type === 'plan_selections' && r.value.version_id === id)
      const brewed = selection.some(s => group.some(r => r.type === 'brews' && r.value.selection_id === s.id))
      tags.push(brewed ? '已采用并开杯' : selection.length ? '已采用' : '未采用')
    }
    note = [v.parent_version_id && '上版 '+v.parent_version_id,v.failure_stage,v.error].filter(Boolean).join(' · ')
  }
  if (type === 'plan_selections') note = '拟方 '+v.version_id+' → 配方 '+v.recipe_id
  if (type === 'brews') {
    tags.push(modes[v.mode] || v.mode,v.consumption_g != null && v.consumption_g+' g',!v.selection_id && '早期草稿未留存')
    note = [v.retry_of && '重做自 '+v.retry_of,v.observations?.machine_completion === 'unconfirmed' && '机器结束未确认',
      v.observations?.note].filter(Boolean).join(' · ')
  }
  if (['feedback','feedback_versions'].includes(type)) {
    tags.push(content.person_id != null && '品饮人 '+content.person_id,content.revision != null && '第 '+content.revision+' 版',
      content.score != null && '原评分 '+content.score,content.score_scale || content.scale,choices.verdict[content.verdict])
  }
  const title = v.input?.bean?.name || content.name || v.title || names.get(content.bean_id) || content.bean_id
  return {key:keyOf(row),title:[labels[type],title].filter(Boolean).join(' · '),id,
    meta:[when(v.created_at || v.updated_at),...tags].filter(Boolean).join(' · '),note:String(note).slice(0,150)}
}

function originalParts(row,value) {
  const show = (title,data) => ({title,text:typeof data === 'string' ? data : JSON.stringify(data,null,2)})
  if (row.type === 'brews' && value.observations?.curve_snapshot) {
    const {curve_snapshot,...observations} = value.observations
    return [show('曲线判读摘要',curve_snapshot),show('杯次存档（其余字段）',{...value,observations})]
  }
  if (row.type !== 'plan_versions') return [show('存档原文',value)]
  const {input,raw_reply,draft,...metadata} = value
  const parts = [show('版本、来源与结果',metadata)]
  if (input) parts.push(show('当时的输入',input))
  if (raw_reply) parts.push(show('校验前收到的回复（留存部分）',raw_reply))
  if (draft) parts.push(show('审核草稿',draft))
  return parts
}

Page({
  data:{...empty,tabNames,review:false},
  onLoad(options = {}) { this.setData({review:options.review === '1'}) },
  onShow() { return this.start() },
  onHide() {
    this.session = null
    this.setData(empty)
  },
  onUnload() { this.session = null },
  start(target = '',tab = 0,beanId = '') {
    this.session = {owner:target ? {target} : {},after:0,cursors:[],rows:new Map()}
    this.setData({...empty,target,tab,beanId})
    return this.next()
  },
  chooseAccount(e) {
    const account = this.data.users[e.currentTarget.dataset.index]?.account
    if (account) return this.start(account)
  },
  chooseTab(e) { return this.start(this.data.target,Number(e.currentTarget.dataset.index)) },
  beanOrders() { return this.start(this.data.target,0,this.data.group.beanId) },
  async load(work,keepRaw=false) {
    const s = this.session
    if (!s || this.data.busy) return
    if (!keepRaw) s.trace = null
    this.setData({busy:true,error:'',...(keepRaw ? {} : {raw:null,...noTrace})})
    try { await work(s) }
    catch (err) {
      if (s !== this.session) return
      // 授权状态无法确认时，清掉已载入的其他账号数据。
      if (this.data.review) {
        this.session = null
        this.setData(empty)
      }
      this.setData({error:err.message || err.errMsg || '无法读取云档案，请重试。'})
    } finally { if (s === this.session) this.setData({busy:false}) }
  },
  next() { return this.page(false) },
  previous() { return this.page(true) },
  page(previous) {
    return this.load(async s => {
      if (this.data.review && !s.owner.target) {
        const page = await store.archiveUsers({after:s.after || ''})
        if (s !== this.session) return
        s.after = page.after
        this.setData({users:this.data.users.concat(page.users.map(u => ({...u,when:when(u.updatedAt)}))),more:!!s.after})
        return
      }
      const {tab,beanId} = this.data
      const kind = ['orders','beans'][tab]
      const after = previous ? s.cursors[s.cursors.length-2] : s.after
      const page = await store.archivePage({...s.owner,newest:true,after,...(kind ? {kind} : {}),...(beanId ? {beanId} : {})})
      if (s !== this.session) return
      if (previous) s.cursors.pop()
      else s.cursors.push(after)
      s.after = page.after
      s.rows.clear()
      addRows(s.rows,page.rows)
      this.setData({more:page.more,previous:s.cursors.length>1})
      this.catalog('')
      wx.pageScrollTo({scrollTop:0,duration:0})
    })
  },
  catalog(query) {
    const needle = query.trim().toLowerCase()
    const items = []
    const names = new Map()
    for (const row of this.session.rows.values()) {
      const item = card(row,null,names)
      if ([item.title,item.id,row.value.bean_id,row.value.order_id].join(' ').toLowerCase().includes(needle)) items.push(item)
    }
    this.session.trace = null
    this.setData({items,query,raw:null,group:null,...noTrace})
  },
  search(e) { this.catalog(e.detail.value) },
  back() {
    this.session.group = null
    this.session.trace = null
    this.setData({group:null,raw:null,error:'',...noTrace})
  },
  open(e) {
    const {key} = e.currentTarget.dataset
    if (this.data.group || this.data.tab === 2) return this.showRaw(key)
    return this.load(async s => {
      const picked = s.rows.get(key)
      const group = new Map()
      const read = async scope => {
        let after = 0
        while (s === this.session) {
          const page = await store.archivePage({...s.owner,...scope,after})
          addRows(group,page.rows)
          if (!page.more) return
          after = page.after
        }
      }
      if (picked.type === 'bean_versions') await read({beanId:picked.value.bean_id})
      else {
        await read({orderId:picked.id})
        const direct = Array.from(group.values())
        const beans = new Set(direct.map(r => r.value.bean_id).filter(Boolean))
        const cups = direct.filter(r => r.type === 'brews')
        await Promise.all([...Array.from(beans,beanId=>read({beanId})),...cups.map(r=>read({brewId:r.id}))])
        // 复用与实做可以引用同一份原方。点开引用时再按编号读取。
        for (const {value} of direct) {
          const id = value.recipe_id
          if (id && !group.has('recipes:'+id)) group.set('recipes:'+id,{table:'recipes',type:'recipes',id,link:true,
            value:{created_at:value.created_at,bean_id:value.bean_id}})
        }
      }
      if (s !== this.session) return
      if (!group.has(key)) throw Error('云端尚未返回这条记录，请刷新后重试。')
      s.group = group
      const rows = Array.from(group.values())
      rows.sort((a,b)=>String(a.value.created_at || '').localeCompare(b.value.created_at || '') || a.revision-b.revision)
      const names = new Map(rows.filter(r => r.type === 'bean_versions').map(r => [r.value.bean_id,r.value.snapshot.name]))
      const items = rows.map(row => card(row,rows,names))
      this.setData({group:{title:card(group.get(key),rows,names).title,id:picked.id,items,
        beanId:picked.type === 'bean_versions' ? picked.value.bean_id : ''}})
      wx.pageScrollTo({scrollTop:0,duration:0})
    })
  },
  showRaw(key) {
    if (key === this.data.raw?.key) {
      this.session.trace = null
      return this.setData({raw:null,...noTrace})
    }
    return this.load(async s => {
      const row = (s.group || s.rows).get(key)
      const value = s.owner.target || row.type === 'plan_versions' || row.link
        ? (await store.archiveDetail({...s.owner,table:row.table,id:row.id})).value
        : row.value
      if (s === this.session) this.setData({raw:{key,parts:originalParts(row,value),
        brewId:row.type === 'brews' ? row.id : '',table:row.table,manual:value.mode === 'manual'}})
    })
  },
  showTrace() {
    const brewId = this.data.raw?.brewId
    if (!brewId) return
    return this.load(async s => {
      const data = await store.archiveTrace({brewId,...s.owner})
      if (s !== this.session || this.data.raw?.brewId !== brewId) return
      s.trace = data
      const tabs = Object.keys(streams).map(kind=>({kind,name:streams[kind],count:data[kind].length}))
      this.setData({trace:{tabs,pending:!!data.pending,hasPackets:!!data.packets.length},
        log:null,...chartPage(data.samples)})
    },true)
  },
  hideTrace() {
    this.session.trace = null
    this.setData(noTrace)
  },
  tracePage(e) {
    const {kind} = e.currentTarget.dataset
    const offset = Number(e.currentTarget.dataset.offset || 0)
    const {table,brewId} = this.data.raw
    return this.load(async s => {
      // Seven 翻看已下载的原始帧时，也要重新确认本杯仍在授权范围内。
      if (s.owner.target) await store.archiveDetail({...s.owner,table,id:brewId})
      if (s !== this.session || !s.trace || this.data.raw?.brewId !== brewId) return
      if (kind === 'chart') return this.setData(chartPage(s.trace.samples,offset))
      const {items,...range} = pageOf(s.trace[kind],offset)
      this.setData({log:{kind,title:streams[kind],...range,text:JSON.stringify(items,null,2)}})
    },true)
  }
})
