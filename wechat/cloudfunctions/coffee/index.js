const cloud = require('wx-server-sdk')
const crypto = require('crypto')
const domain = require('./domain')

cloud.init({env:cloud.DYNAMIC_CURRENT_ENV})
const database = cloud.database({throwOnNotFound:false})
const collection = 'coffee_records'

function viewerFor(openid) {
  if (!openid) throw new Error('需要微信身份')
  if (openid === process.env.COFFEE_OPERATOR_OPENID) return {scope:'cloud',role:'operator',person_id:1}
  if (openid === process.env.COFFEE_GUEST_OPENID) return {scope:'cloud',role:'guest',person_id:2}
  throw new Error('当前微信用户尚未获准访问此工作室')
}

function adapter(handle) {
  const rows = handle.collection(collection)
  const doc = (key,id) => rows.doc(key+'-'+id)
  function unpack(r) {
    if (!r) return null
    const {_id, _openid, kind, ...data} = r
    return data
  }
  return {
    newId:() => crypto.randomBytes(12).toString('hex'),
    async all(key) {
      let after = null
      const result = []
      for (;;) {
        const filter = after ? {kind:key,_id:database.command.gt(after)} : {kind:key}
        const page = await rows.where(filter).orderBy('_id','asc').limit(100).get()
        result.push(...page.data.map(unpack))
        if (page.data.length < 100) return result
        after = page.data[page.data.length-1]._id
      }
    },
    async get(key,id) {
      const result = await doc(key,id).get()
      return unpack(result.data)
    },
    async put(key,item) {
      await doc(key,item.id).set({data:Object.assign({kind:key},item)})
      return item
    }
  }
}
exports.main = async (event) => {
  try {
    const viewer = viewerFor(cloud.getWXContext().OPENID)
    const v2Writes = ['savePreference','createProfile','saveFeedback','saveRecipe','saveBean','importBean']
    const profileWrite=['v2-pref/savePreference','v2-pref/createProfile'].includes(event.action)
    const c40Write = ['v2-c40/saveRecipe','v2-c40/beginBrew'].includes(event.action)
    const externalWrite = ['v2-external/saveRecipe','v2-external/beginBrew'].includes(event.action)
    const equipmentWrite = ['v2-equipment/saveEquipment','v2-equipment/addGrinder'].includes(event.action)
    const action = equipmentWrite ? event.action.slice('v2-equipment/'.length) : externalWrite ? event.action.slice('v2-external/'.length) : c40Write ? event.action.slice('v2-c40/'.length) : profileWrite ? event.action.slice('v2-pref/'.length) :
      v2Writes.some(name => 'v2/'+name === event.action) ? event.action.slice(3) : event.action
    function view(handle) {
      const db = adapter(handle)
      return event.record_view === 'c40' || c40Write || externalWrite ? domain.withC40(db,event.external_grinders === true || externalWrite) : db
    }
    if (action === 'state') return {ok:true,data:await domain.state(view(database),viewer)}
    const p = event.data || {}
    if (['saveRecipe','beginBrew'].includes(action) && (c40Write !== (p.mode === 'c40') || externalWrite !== (p.mode === 'external'))) {
      throw Error('请使用与本杯制作方式对应的保存入口')
    }
    const db = view(database)
    if (action === 'brewDetail' || action === 'tracePart' || action === 'saveTracePart' || action === 'setTraceRefs') {
      if (!/^[a-zA-Z0-9_-]{1,100}$/.test(p.id)) throw new Error('杯次编号无效')
      const brew = await db.get('brews',p.id)
      if (!brew) throw new Error('本杯记录不存在')
      if (viewer.role !== 'operator') {
        const order = brew.order_id && await db.get('orders',brew.order_id)
        if (action !== 'brewDetail' || !order || order.person_id !== viewer.person_id) throw new Error('仅可查看自己的杯次')
        const {id,bean_id,order_id,mode,status,created_at,finished_at} = brew
        const tasting_grind = domain.tastingGrind(brew,await db.get('recipes',brew.recipe_id))
        return {ok:true,data:{id,bean_id,order_id,mode,status,created_at,finished_at,tasting_grind}}
      }
      if (action === 'brewDetail') return {ok:true,data:brew}
      const traceKey = hash => p.id + '-' + hash
      if (action === 'tracePart') {
        if (!/^[a-f0-9]{40}$/.test(p.hash)) throw new Error('曲线编号无效')
        const row = await db.get('traces',traceKey(p.hash))
        if (!row) throw new Error('曲线分段缺失')
        return {ok:true,data:row.points}
      }
      if (action === 'saveTracePart') {
        if (!Array.isArray(p.points) || p.points.length > 100) throw new Error('曲线分段格式无效')
        const bytes = JSON.stringify(p.points)
        if (Buffer.byteLength(bytes) > 256 * 1024) throw new Error('单个曲线分段过大')
        const hash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0,40)
        await db.put('traces',{id:traceKey(hash),points:p.points})
        return {ok:true,data:hash}
      }
      if (!['events','samples'].includes(p.stream) || !Array.isArray(p.refs) || !p.refs.length ||
          p.refs.length > 1000 || !p.refs.every(x => /^[a-f0-9]{40}$/.test(x))) throw new Error('曲线索引无效')
      await database.runTransaction(async tx => {
        const txdb = view(tx)
        const row = await txdb.get('brews',p.id)
        row.observations.trace_refs = Object.assign({},row.observations.trace_refs || {},{[p.stream]:p.refs})
        await txdb.put('brews',row)
      })
      return {ok:true,data:true}
    }
    if (action === 'finishBrew' && p.observations) {
      const {samples, events, trace_refs, ...summary} = p.observations
      p.observations = summary
    }
    const data = await database.runTransaction(transaction =>
      domain.apply(view(transaction),action,p,viewer))
    return {ok:true,data}
  } catch (error) {
    // SDK errors can contain environment IDs and internal stack details.
    return {ok:false,message:error.errCode || error.code ? '云端操作未成功，请刷新并查看云函数日志' : error.message}
  }
}
