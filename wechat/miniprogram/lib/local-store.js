// The cloud function includes an identical copy of this domain module since
// DevTools uploads the mini program and each function as separate packages.
const {validateFeedback} = require('./cup-feedback')
const {bypassSetting} = require('./bypass-preference')
const mills = require('./grinders')
const {grinderList,dripperList,internalGrinder} = require('./equipment')
const tables = ['beans', 'orders', 'recipes', 'brews', 'feedback', 'experiences', 'preferences']
const defaultName = 'xbloomUser'

function check(condition, message) {
  if (!condition) throw new Error(message)
}
function text(value, max = 300) {
  check(value == null || typeof value === 'string', '请填写文字')
  const result = (value || '').trim()
  check(result.length <= max, '文字太长')
  return result
}
function number(value, name, max = 1000000) {
  check((typeof value === 'number' || typeof value === 'string' && value.trim()) &&
    Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= max, name + '无效')
  return Number(value)
}
function id(value) {
  const s = String(value == null ? '' : value)
  check(/^[a-zA-Z0-9_-]{1,100}$/.test(s), '无效的记录编号')
  return s
}
function mode(value, allowExternal = false) {
  check((allowExternal && ['external','c40'].includes(value)) || ['xbloom', 'grind_own', 'manual'].includes(value), '制作方式无效')
  return value
}
function c40Settings(value) {
  check(value && typeof value.grinder_id === 'string' && value.grinder_id.trim(),'请选择这杯使用的 C40')
  const name = text(value.name,40)
  check(name,'请填写 C40 名称')
  check(['standard','red_clix'].includes(value.axle),'C40 调节轴无效')
  check(Number.isSafeInteger(value.clicks) && value.clicks > 0,'C40 配方格数须为正整数')
  return {grinder_id:value.grinder_id.trim(),name,axle:value.axle,clicks:value.clicks}
}
function dialSettings(value) {
  const scale = mills.checkDialGear(value)
  const name = text(value.name,40)
  check(name,'请填写磨豆机名称')
  return {grinder_id:id(value.grinder_id), name, ...scale}
}
async function person(db, viewer, value, allowArchived = false) {
  const raw = value == null ? viewer.person_id : value
  const owner = ['1','2'].includes(String(raw)) ? Number(raw) : id(raw)
  check(viewer.role === 'operator' || owner === viewer.person_id, '只能操作本人记录')
  const profile = await db.get('preferences',String(owner))
  check(owner === 1 || owner === 2 || profile, '品饮人无效')
  check(allowArchived || !profile?.archived, '该用户已删除')
  return owner
}
function operator(viewer) {
  check(viewer.role === 'operator', '此操作仅制作人可用')
}
function fields(src, keys) {
  const out = {}
  keys.forEach(key => { if (src[key] !== undefined) out[key] = src[key] })
  return out
}
function publicBean(bean) {
  return fields(bean, ['id','name','roaster','origin','process','flavor','roast_date','ag_color',
    'ag_estimated','ag_source','remaining_grams','variety','roast_level','storage_state','created_at','updated_at'])
}
// Old clients only know the unprefixed tables. The new view joins both sets
// for reads and keeps each cup's feedback and experience beside that cup.
function withGearTables(db, kind) {
  const separate = ['recipes','brews','feedback','experiences']
  const prefix = kind+'_'
  return {
    ...db,
    async all(key) {
      if (!separate.includes(key)) return db.all(key)
      const [old,extra] = await Promise.all([db.all(key),db.all(prefix+key)])
      return old.concat(extra)
    },
    async get(key,id) {
      const old = await db.get(key,id)
      return !old && separate.includes(key) ? db.get(prefix+key,id) : old
    },
    async put(key,row) {
      let target = key
      if ((key === 'recipes' || key === 'brews') && row.mode === kind) target = prefix+key
      if ((key === 'feedback' || key === 'experiences') && await db.get(prefix+'brews',row.brew_id)) target = prefix+key
      return db.put(target,row)
    }
  }
}
function withC40(db, includeExternal = false) {
  const view = withGearTables(db,'c40')
  return {...(includeExternal ? withGearTables(view,'external') : view),c40_supported:true}
}
async function state(db, viewer) {
  const all = await Promise.all(tables.map(key => db.all(key)))
  const s = { viewer }
  if (db.c40_supported) s.c40_supported = true
  tables.forEach((key,i) => { s[key] = all[i].sort((a,b) => String(b.created_at || '').localeCompare(String(a.created_at || ''))) })
  const names = new Map([[1, defaultName]])
  const secondName = viewer.scope === 'cloud' ? '湧哥' : '品饮人 2'
  if (viewer.scope === 'cloud' || [...s.orders,...s.feedback,...s.brews].some(row => row.person_id === 2)) names.set(2,secondName)
  for (const profile of s.preferences) {
    names.set(profile.person_id, profile.name || (profile.person_id === 2 ? secondName : defaultName))
  }
  const archived = new Set(s.preferences.filter(p => p.archived).map(p => p.person_id))
  s.people = Array.from(names, ([id,name]) => ({id,name,archived:archived.has(id)}))
  if (viewer.role === 'operator' && archived.has(viewer.person_id)) {
    s.viewer = {...viewer,person_id:s.people.find(p => !p.archived)?.id || null}
  }
  s.brews = s.brews.map(b => {
    const {samples, events, trace_refs, ...summary} = b.observations || {}
    return Object.assign({},b,{observations:summary})
  })
  if (viewer.role === 'operator') {
    if (db.c40_supported) {
      s.grinders = await db.all('grinders')
      s.drippers = await db.all('drippers')
      const internal = await db.get('equipment',internalGrinder.id)
      if (internal) s.internalGrinder = internal
    }
    return s
  }
  s.people = s.people.filter(p => p.id === viewer.person_id)
  s.beans = s.beans.map(publicBean)
  s.orders = s.orders.filter(o => o.person_id === viewer.person_id)
  const ownOrders = new Set(s.orders.map(o => o.id))
  s.brews = s.brews.filter(b => ownOrders.has(b.order_id)).map(b => fields(b, [
    'id','order_id','bean_id','recipe_id','mode','status','created_at','finished_at'
  ]))
  const visibleCups = new Set(s.brews.map(b => b.id))
  s.feedback = s.feedback.filter(f => f.person_id === viewer.person_id && visibleCups.has(f.brew_id))
  s.preferences = s.preferences.filter(p => p.person_id === viewer.person_id)
  s.recipes = []
  s.experiences = []
  return s
}
function tastingGrind(brew,recipe) {
  const gear = mills.gearOf(recipe)
  if (gear) {
    const reading = mills.actualLabel(gear,brew.actual_setting ?? brew.actual_clicks)
    return reading ? mills.description(gear)+' · 实际 '+reading : ''
  }
  const setting = recipe?.payload?.recipe?.grinderSize
  return brew.mode === 'xbloom' && setting != null ? 'xBloom 内置磨 · 配方 '+setting+' 档' : ''
}
async function required(db, key, value) {
  const row = await db.get(key, id(value))
  check(row, '关联记录不存在')
  return row
}
function requestKey(p) {
  const key = id(p.request_id)
  check(key.length <= 64,'请求编号过长')
  return key
}
async function pendingOrder(db, owner, use, beanId) {
  const entry = await db.get('open_orders',owner+'-'+use+'-'+beanId)
  const order = entry && await db.get('orders',entry.order_id)
  return order && order.person_id === owner && order.mode === use && order.bean_id === beanId &&
    ['ordered','brewing','needs_review'].includes(order.status) ? order : null
}
async function apply(db, action, p, viewer) {
  check(p && typeof p === 'object' && !Array.isArray(p), '请求无效')
  const now = new Date().toISOString()
  if (action === 'saveEquipment') {
    operator(viewer)
    check(['grinders','drippers'].includes(p.kind),'器材类型无效')
    const key = id(p.id)
    const prompt = p.recipe_prompt === undefined ? undefined : text(p.recipe_prompt,500)
    const promptEdit = prompt === undefined ? {} : {recipe_prompt:prompt}
    if (p.kind === 'grinders' && key === internalGrinder.id) {
      check(prompt !== undefined && !p.create && p.archived === undefined,'内置磨仅支持编辑拟方提示词')
      return db.put('equipment',{...internalGrinder,...promptEdit})
    }
    const saved = await db.all(p.kind)
    const rows = p.kind === 'drippers' ? dripperList(saved) : grinderList(await db.all('recipes'),saved)
    const row = rows.find(item=>item.id===key)
    if (p.create) {
      check(p.kind === 'drippers','请从添加磨豆机入口保存')
      const name = text(p.name,40)
      check(name,'请填写滤杯名称')
      if (row) { check(row.name === name && (prompt === undefined || prompt === (row.recipe_prompt || '')),'编号已被使用，请重新添加'); return row }
      check(!rows.some(item=>item.name===name),'已有同名滤杯，请查看器材清单')
      return db.put(p.kind,{id:key,name,...promptEdit})
    }
    check(row,'找不到这件器材')
    // Axle and clicks belong to the cup. Catalogue edits keep the mill's identity.
    const item = p.kind === 'grinders'
      ? {id:row.id,model:row.model,name:row.name,...(row.recipe_prompt ? {recipe_prompt:row.recipe_prompt} : {}),...(row.archived ? {archived:true} : {})}
      : row
    if (p.archived !== undefined) {
      check(typeof p.archived === 'boolean','器材状态无效')
      check(!(p.kind === 'drippers' && p.archived && !rows.some(item=>item.id!==key && !item.archived)),'请至少保留一款可选滤杯')
      return db.put(p.kind,{...item,archived:p.archived})
    }
    const name = text(p.name,40)
    check(name,'请填写器材名称')
    if (p.kind === 'drippers') check(!rows.some(item=>item.id!==key && item.name===name),'已有同名滤杯')
    return db.put(p.kind,{...item,name,...promptEdit})
  }
  if (action === 'addGrinder') {
    operator(viewer)
    const name = text(p.name,40)
    check(name,'请填写磨豆机名称')
    const model = p.c40 === true ? 'c40' : mills.modelForName(name)
    const key = requestKey(p)
    check(key !== internalGrinder.id,'磨豆机编号已占用')
    const prompt = p.recipe_prompt === undefined ? undefined : text(p.recipe_prompt,500)
    const existing = await db.get('grinders',key)
    if (existing) {
      check(existing.name===name && existing.model===model && (prompt === undefined || prompt === (existing.recipe_prompt || '')),'这次添加已保存，请重新打开磨豆机列表')
      return existing
    }
    return db.put('grinders',{id:key,model,name,...(prompt ? {recipe_prompt:prompt} : {})})
  }
  if (action === 'saveBean' || action === 'importBean') {
    operator(viewer)
    const externalId = action === 'importBean' ? id(p.id) : null
    if (externalId) {
      const previousImport = await db.get('beans',externalId)
      if (previousImport) return previousImport
    }
    const prev = !externalId && p.id ? await required(db, 'beans', p.id) : null
    if (prev && p.expected_updated_at !== undefined) {
      check(prev.updated_at === p.expected_updated_at,'这支豆刚有变更，请刷新库存后再保存')
    }
    const a = Object.assign({}, prev || {}, p)
    const name = text(a.name)
    check(name, '请填写豆名')
    const unknownTotal = a.total_grams === null && (externalId !== null || prev && prev.total_grams === null)
    const total = unknownTotal ? null : number(a.total_grams, '总克数')
    const remaining = number(a.remaining_grams, '剩余克数', total == null ? 1000000 : total)
    const agProvided = a.ag_color != null && a.ag_color !== ''
    const ag = agProvided ? number(a.ag_color, 'AG 色值', 150) : 90
    const receivedSource = p.ag_source !== undefined
    if (receivedSource) {
      check(['measured','label','estimated','missing'].includes(p.ag_source),'AG 来源无效')
      check(p.ag_source === 'missing' || agProvided,'请填写确认的 AG 色值')
    }
    const sameValue = prev && Number(prev.ag_color) === ag && agProvided
    const keepSource = sameValue && (p.ag_estimated === undefined || p.ag_estimated === prev.ag_estimated)
    let source = p.ag_source
    if (!receivedSource) {
      if (!agProvided) source = 'missing'
      else if (keepSource && prev.ag_source) source = prev.ag_source
      else source = a.ag_estimated === false ? 'measured' : 'estimated'
    }
    const bean = {...(prev || {}), id: prev ? prev.id : externalId || db.newId(), name, total_grams: total, remaining_grams: remaining,
      ag_color: source === 'missing' ? 90 : ag, ag_estimated: !['measured','label'].includes(source), ag_source:source, created_at: prev ? prev.created_at : now, updated_at: now}
    for (const k of ['roaster','origin','process','flavor','roast_date','variety','roast_level','storage_state']) bean[k] = text(a[k], 1200)
    for (const k of ['brew_notes','ag_basis']) if (p[k] !== undefined) bean[k] = text(p[k], 1200)
    if (a.price_total != null && a.price_total !== '') bean.price_total = number(a.price_total, '总价')
    return db.put('beans',bean)
  }
  if (action === 'createOrder') {
    const owner = await person(db,viewer,p.person_id)
    const k = requestKey(p)
    const orderId = 'p' + owner + '-' + k
    const beanId = id(p.bean_id)
    const use = mode(p.mode)
    const alias = await db.get('order_requests',orderId)
    const old = await db.get('orders',alias ? alias.order_id : orderId)
    if (old) {
      const receipt = alias?.bean_id ? alias : await db.get('order_requests',old.id) || old
      check(receipt.bean_id === beanId && receipt.mode === use,'请求编号已用于其他订单')
      check(viewer.role === 'operator' || old.person_id === viewer.person_id,'订单归属已变更，请刷新豆单')
      return old
    }
    const bean = await required(db,'beans',beanId)
    check(bean.remaining_grams >= 8,'余量不足一份 8 g，请先核对库存')
    const pendingKey = owner+'-'+use+'-'+beanId
    const pending = await pendingOrder(db,owner,use,beanId)
    if (pending) {
      await db.put('order_requests',{id:orderId,order_id:pending.id,bean_id:beanId,mode:use})
      return pending
    }
    await db.put('open_orders',{id:pendingKey,order_id:orderId})
    return db.put('orders',{id:orderId, bean_id:beanId, person_id:owner, mode:use, status:'ordered',created_at:now})
  }
  if (action === 'updateOrder') {
    operator(viewer)
    const order = await required(db,'orders',p.id)
    check(order.status === 'ordered','只能编辑待制作订单')
    const revision = order.revision || 0
    check(p.expected_revision === revision,'订单已变更，请重新打开编辑')
    const owner = await person(db,viewer,p.person_id)
    const bean = await required(db,'beans',p.bean_id)
    const use = mode(p.mode)
    const note = text(p.note,500)
    check(bean.remaining_grams >= 8,'余量不足一份 8 g，请更换豆子')
    const pending = await pendingOrder(db,owner,use,bean.id)
    check(!pending || pending.id === order.id,'这位点单人已有相同豆子和制作方式的订单')
    // Preserve the first create request even if the order changes beans or moves to another person.
    if (!revision) await db.put('order_requests',{id:order.id,order_id:order.id,bean_id:order.bean_id,mode:order.mode})
    await db.put('open_orders',{id:owner+'-'+use+'-'+bean.id,order_id:order.id})
    return db.put('orders',{...order,bean_id:bean.id,person_id:owner,mode:use,note,revision:revision+1})
  }
  if (action === 'cancelOrder') {
    const o = await required(db,'orders',p.id)
    await person(db,viewer,o.person_id,true)
    check(['ordered','cancelled'].includes(o.status),'订单已经开始制作')
    if (o.status === 'cancelled') return o
    check(p.expected_revision == null || p.expected_revision === (o.revision || 0),'订单已变更，请重新核对')
    return db.put('orders',Object.assign({},o,{status:'cancelled'}))
  }
  if (action === 'saveRecipe') {
    operator(viewer)
    const bean = await required(db,'beans',p.bean_id)
    const use = mode(p.mode,true)
    check(use === 'c40' || p.c40 === undefined,'请在 C40 入口保存手磨设置')
    check(use === 'external' || p.grinder === undefined,'请在自研磨入口选择磨豆机')
    check(p.actual_setting === undefined && p.actual_clicks === undefined && p.brewer_id === undefined,'实际格数和冲煮机在开始本杯时记录')
    const c40 = use === 'c40' ? c40Settings(p.c40) : null
    const gear = c40 || (use === 'external' ? dialSettings(p.grinder) : null)
    const gearKey = c40 ? 'c40' : 'grinder'
    if (gear) {
      const order = await required(db,'orders',p.order_id)
      check(order.bean_id === bean.id && order.status === 'ordered' &&
        (order.revision || 0) === p.expected_order_revision,'订单已变化，请返回重新核对本杯')
    }
    check(p.payload && typeof p.payload === 'object' && !Array.isArray(p.payload),'缺少配方')
    const title = text(p.title)
    check(title,'请填写配方名称')
    const parent = p.parent_id ? await required(db, 'recipes', p.parent_id) : null
    check(!parent || parent.bean_id === bean.id && parent.mode === use,'母配方与本杯不符')
    const rid = p.request_id ? requestKey(p) : db.newId()
    const skeleton = text(p.skeleton,8)
    if (skeleton) check(['①','②','③','④','⑤','⑥','⑦'].includes(skeleton),'冲煮骨架编号无效')
    const reason = text(p.reason_code,160)
    const existing = await db.get('recipes',rid)
    if (existing) {
      check(existing.bean_id === bean.id && existing.mode === use && existing.title === title &&
        JSON.stringify(existing.payload) === JSON.stringify(p.payload) &&
        (!gear || Object.keys(gear).every(k => existing[gearKey]?.[k] === gear[k])) &&
        (p.skeleton === undefined || (existing.skeleton || '') === skeleton) &&
        (p.reason_code === undefined || (existing.reason_code || '') === reason),'请求编号已用于其他配方')
      return existing
    }
    return db.put('recipes', {...(skeleton ? {skeleton} : {}),...(reason ? {reason_code:reason} : {}),...(gear ? {[gearKey]:gear} : {}),id:rid, bean_id:bean.id, mode:use, title, payload:p.payload,
      rationale:p.rationale || [], risks:p.risks || [], evidence:p.evidence || [], goal:text(p.goal,4000),
      source:text(typeof p.source === 'string' ? p.source : (p.provider || ''),320),
      provenance:text(p.provenance,1600), parent_id:parent ? parent.id : null, created_at:now})
  }
  if (action === 'voidFailedOrder') {
    operator(viewer)
    const failed = await required(db,'brews',p.failed_brew_id)
    const order = await required(db,'orders',failed.order_id)
    check(failed.status === 'failed' && order.brew_id === failed.id,'这份订单已有其他杯次，请刷新记录')
    if (order.status === 'cancelled') return order
    check(order.status === 'failed','只能作废已确认制作失败的订单')
    return db.put('orders',{...order,status:'cancelled'})
  }
  if (action === 'beginBrew' || action === 'retryFailedBrew') {
    operator(viewer)
    const retryOf = action === 'retryFailedBrew' ? id(p.failed_brew_id) : null
    if (retryOf) check(p.order_id,'重试须关联原订单')
    const brewId = requestKey(p)
    const existing = await db.get('brews',brewId)
    const beanId = id(p.bean_id), recipeId = id(p.recipe_id)
    const orderId = p.order_id == null || p.order_id === '' ? null : id(p.order_id)
    const use = mode(p.mode,true)
    const tracked = use === 'c40' || use === 'external'
    check(use === 'external' || (p.grinder === undefined && p.actual_setting === undefined),'请在自研磨入口记录刻度')
    check((tracked || p.brewer_id === undefined) && (use === 'c40' || (p.c40 === undefined && p.actual_clicks === undefined)),
      '请在 C40 入口记录手磨格数和冲煮机')
    let actual
    if (tracked) {
      check(orderId,'自研磨制作须关联当杯订单')
      if (use === 'c40') check(Number.isSafeInteger(p.actual_clicks) && p.actual_clicks > 0,'C40 实际格数须为正整数')
      check(typeof p.brewer_id === 'string' && p.brewer_id.trim(),'请连接当杯使用的 xBloom')
      actual = {...(use==='c40' ? {actual_clicks:p.actual_clicks} : {actual_setting:mills.dial(p.actual_setting)}),brewer_id:p.brewer_id.trim()}
    }
    if (existing) {
      check(existing.bean_id === beanId && existing.recipe_id === recipeId && existing.order_id === orderId &&
        (!actual || Object.keys(actual).every(k => existing[k] === actual[k])) &&
        (existing.retry_of || null) === retryOf && existing.mode === use,'请求编号已用于其他杯次')
      if (retryOf) {
        const order = await required(db,'orders',orderId)
        check(existing.status === 'brewing' && order.status === 'brewing' && order.brew_id === existing.id,'本次重试已处理，请查看冲煮记录')
      }
      return existing
    }
    const bean = await required(db,'beans',beanId)
    const r = await required(db,'recipes',recipeId)
    check(r.bean_id === beanId && r.mode === use,'配方、豆子或制作方式不符')
    if (use === 'c40') c40Settings(r.c40)
    if (use === 'external') dialSettings(r.grinder)
    const dose = r.payload && r.payload.doseGrams
    check(Number.isInteger(dose) && dose >= 8 && dose <= 18,'本杯粉量须为 8–18 g，请重新选方')
    check(bean.remaining_grams >= dose,'库存不足本杯粉量，请重新选方')
    let owner
    if (orderId) {
      const o = await required(db,'orders',orderId)
      check(o.bean_id === beanId && (o.mode === use || tracked),'订单与本杯制作方式或豆子不符')
      if (retryOf) {
        const failed = await required(db,'brews',retryOf)
        check(o.status === 'failed' && o.brew_id === failed.id && failed.status === 'failed' &&
          failed.order_id === o.id && failed.recipe_id === recipeId && failed.mode === use,'原单或配方已变化，请重新查看失败记录')
        const pending = await pendingOrder(db,o.person_id,o.mode,beanId)
        check(!pending,'这位点单人已有同豆同方式的待处理订单，请先处理那一单')
        await db.put('open_orders',{id:o.person_id+'-'+o.mode+'-'+beanId,order_id:o.id})
      } else check(o.status === 'ordered','订单已开始制作')
      check((p.expected_revision || 0) === (o.revision || 0),'订单已修改，请重新接单并审核配方')
      owner = o.person_id
      await db.put('orders',Object.assign({},o,{status:'brewing',brew_id:brewId}))
    } else owner = await person(db,viewer,p.person_id)
    return db.put('brews',{id:brewId, bean_id:beanId, recipe_id:recipeId, order_id:orderId, person_id:owner,
      ...(retryOf ? {retry_of:retryOf} : {}),...actual,mode:use,status:'brewing',observations:{},consumption_g:null,created_at:now})
  }
  if (action === 'finishBrew') {
    operator(viewer)
    const b = await required(db,'brews',p.id)
    check(['completed','failed','needs_review'].includes(p.status),'未知的杯次结果')
    const grams = p.consumption_g == null || p.consumption_g === '' ? null : number(p.consumption_g,'实际耗豆')
    if (['completed','failed'].includes(b.status)) {
      check(b.status === p.status,'本杯已经结算，不能重复更改结果')
      if (grams === null || b.consumption_g === grams) return b
      check(b.consumption_g === null,'本杯耗豆已结算，不能重复改扣')
    }
    const obs = Object.assign({}, b.observations || {}, p.observations || {})
    check(obs && typeof obs === 'object' && !Array.isArray(obs), '过程记录无效')
    const order = b.order_id ? await required(db,'orders',b.order_id) : null
    if (p.status !== 'needs_review' && grams !== null && grams > 0) {
      const bean = await required(db,'beans',b.bean_id)
      check(bean.remaining_grams >= grams,'库存不足以扣除实际耗豆，请核对')
      await db.put('beans',Object.assign({},bean,{remaining_grams:Math.round((bean.remaining_grams-grams)*1000)/1000,updated_at:now}))
    }
    // An older failed cup may still receive its first known consumption after a retry or void.
    if (order && !['completed','failed'].includes(b.status) && (!order.brew_id || order.brew_id === b.id)) {
      await db.put('orders',Object.assign({},order,{status:p.status}))
    }
    return db.put('brews',Object.assign({},b,{status:p.status,observations:obs,
      consumption_g:p.status === 'needs_review' ? null : grams, finished_at:now}))
  }
  if (action === 'saveFeedback') {
    const owner = await person(db,viewer,p.person_id)
    const b = await required(db,'brews',p.brew_id)
    if (viewer.role !== 'operator') {
      const o = await required(db,'orders',b.order_id)
      check(o.person_id === owner,'只能反馈自己的杯次')
    }
    check(b.status === 'completed' || b.status === 'needs_review','本杯尚未出杯或制作失败')
    const fk = b.id+'-p'+owner
    const old = await db.get('feedback',fk)
    if (!p.verdict && !p.concentration && ('score' in p || 'text' in p || 'next_idea' in p)) {
      throw Error('品饮表已升级，请更新小程序后再保存。旧记录仍可查看。')
    }
    const observations = fields(old || {},['drainage','cooling'])
    const feedback = validateFeedback({...observations,...p})
    const revision = old?.revision || 0
    if (old?.verdict && JSON.stringify(validateFeedback(old)) === JSON.stringify(feedback)) return old
    check(p.expected_revision === revision,'这条品饮已变更，请重新读取后保存')
    // A blank selection is deliberate. Older forms omit the two fields.
    for (const k of Object.keys(observations)) if (!feedback[k]) feedback[k] = ''
    // Legacy notes stay verbatim even when the person adds a structured assessment.
    const legacy = fields(old || {},['score','text','next_idea'])
    return db.put('feedback',{...legacy,...feedback,id:fk,brew_id:b.id,bean_id:b.bean_id,person_id:owner,
      revision:revision+1,created_at:old?.created_at || now,updated_at:now})
  }
  if (action === 'createProfile' || action === 'savePreference') {
    const creating = action === 'createProfile'
    if (creating) operator(viewer)
    const owner = creating ? 'u-'+requestKey(p) : await person(db,viewer,p.person_id)
    const prev = await db.get('preferences',String(owner))
    const name = p.name === undefined ? prev?.name : text(p.name,40)
    if (creating || p.name !== undefined) check(name,'请填写昵称')
    if (p.preference_text !== undefined) {
      check(text(p.preference_text,2000) === (prev?.preference_text || '').trim(),
        '旧口味文字已只读，请更新小程序后设置过粉比和旁通')
    }
    const ratio = p.target_ratio
    const bypass = bypassSetting(p)
    const changesBypass = Object.keys(bypass).length > 0
    const prompt = p.recipe_prompt === undefined ? undefined : text(p.recipe_prompt,500)
    if (ratio !== undefined) check([14,15,16,17].includes(ratio),'过粉比只能选择 1:14 到 1:17')
    if (creating && prev) {
      check(!prev.archived && prev.name === name && (ratio===undefined || prev.target_ratio===ratio) &&
        Object.entries(bypass).every(([key,value])=>prev[key]===value) &&
        (prompt===undefined || (prev.recipe_prompt || '')===prompt),'该创建请求已经使用')
      return prev
    }
    const profile = {...prev,id:String(owner),person_id:owner,updated_at:now}
    if (name) profile.name = name
    if (ratio !== undefined) profile.target_ratio = ratio
    if (changesBypass) {
      delete profile.bypass_ml
      delete profile.bypass_percent
      Object.assign(profile,bypass)
    }
    if (prompt !== undefined) profile.recipe_prompt = prompt
    return db.put('preferences',profile)
  }
  if (action === 'removeProfile') {
    operator(viewer)
    const owner = await person(db,viewer,p.person_id,true)
    const prev = await db.get('preferences',String(owner))
    return db.put('preferences',{...prev,id:String(owner),person_id:owner,archived:true,updated_at:now})
  }
  if (action === 'saveExperience') {
    operator(viewer)
    const b = await required(db,'brews',p.brew_id)
    const note = text(p.text,4000)
    check(note,'请填写经验')
    return db.put('experiences',{id:db.newId(),bean_id:b.bean_id,brew_id:b.id,text:note,created_at:now})
  }
  throw new Error('未知操作')
}
module.exports = {tables, state, apply, c40Settings, dialSettings, tastingGrind, withC40}
