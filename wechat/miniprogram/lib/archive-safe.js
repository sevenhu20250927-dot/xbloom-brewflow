// Shared with privateArchive. Cup traces use their own narrow schema. Never
// upload the WeChat storage bank, request headers, pairing or API settings.
const fields = {
  beans:'id name roaster origin process variety roast_date storage_state brew_notes flavor roast_level ag_color ag_estimated ag_source ag_basis remaining_grams total_grams price_total desktop_details created_at updated_at retired notes',
  orders:'id bean_id person_id mode status revision note brew_id created_at updated_at',
  open_orders:'id order_id',
  order_requests:'id order_id bean_id mode',
  recipes:'id bean_id mode title payload skeleton reason_code c40 grinder rationale risks evidence goal source provenance parent_id created_at',
  brews:'id bean_id recipe_id order_id person_id mode status retry_of actual_clicks actual_setting selection_id observations consumption_g created_at finished_at',
  feedback:'id bean_id brew_id person_id score scale score_scale text next_idea concentration verdict defects defect_detail note positive direction improvement drainage cooling finish_goal revision created_at updated_at',
  experiences:'id bean_id brew_id text created_at updated_at revision',
  preferences:'id person_id name preference_text recipe_prompt target_ratio bypass_ml bypass_percent archived created_at updated_at',
  equipment:'id model name axle recipe_prompt archived',
  bean_versions:'id bean_id source snapshot created_at',
  feedback_versions:'id feedback_id brew_id person_id revision snapshot created_at',
  plan_versions:'id order_id order_revision bean_id person_id parent_version_id origin status created_at input knowledge model raw_reply finish_reason draft error failure_stage recipe_id change source_brew_id target_skeleton rule_id',
  plan_selections:'id version_id recipe_id order_id order_revision bean_id created_at'
}
fields.grinders = fields.drippers = fields.equipment
const unsafeKey = /^(?:__proto__|prototype|constructor|account|_?openid|unionid|headers?|authorization|api[_-]?key|.*(?:token|secret|password)|samples|events|packets|trace[_-]?refs|curve[_-]?(?:snapshot|local_only)|(?:brewer|device|bluetooth)[_-]?id|raw[_-]?(?:hex|frame|packet)|ble|telemetry|request_headers|history|messages|x-cloudbase-context|peak_flow_g_s|tail_flow_g_s|stage_splits|missing_intervals|reasoning_content|.*api[_-]?key)$/i
const hidden = '〔含本机数据，未上传〕'
function historicExcerpt(ref) {
  const omitted='〔原文无法安全拆分，见关联杯次或品评〕'
  const [kind,id]=ref.source.split(':')
  try {
    const row=JSON.parse(ref.excerpt)
    if (!row || row.id!==id) return omitted
    return JSON.stringify(archiveValue(kind==='brew' ? 'brews' : 'feedback',row))
  } catch (_) { return omitted }
}
function cleanText(s) {
  // References can contain a sliced JSON document, even when no field of
  // that name appears in the outer object. Do not copy broken fragments.
  if (/(?:curve[_-]?snapshot|peak_flow_g_s|tail_flow_g_s|trace[_-]?refs|brewer[_-]?id|device[_-]?id|raw[_-]?(?:hex|packet|frame)|x-cloudbase-context|["'](?:events|samples|packets|headers|authorization|api[_-]?key)["']\s*:|api[_-]?key\s*[:=])/i.test(s.replace(/\\/g,''))) return hidden
  return s.replace(/\b(?:sk-[a-z0-9_-]{8,}|Bearer\s+[a-z0-9_=.\/-]{6,})/gi,'〔密钥已略〕')
}
function clean(value) {
  if (typeof value === 'string') return cleanText(value)
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(clean)
  const out = {}
  for (const [k,v] of Object.entries(value)) {
    if (v === undefined || unsafeKey.test(k) || /[.$]/.test(k)) continue
    if (k === 'excerpt' && /^(brew|feedback):/.test(value.source)) out[k] = historicExcerpt(value)
    else if (/^(?:id|[a-z_]+_id)$/.test(k) && typeof v==='string' && /^[a-zA-Z0-9_-]{1,256}$/.test(v)) out[k]=v
    else out[k] = clean(v)
  }
  return out
}
function pick(value,keys) {
  const out = {}
  for (const k of keys.split(' ')) if (Object.prototype.hasOwnProperty.call(value,k) && value[k] !== undefined) out[k] = value[k]
  return out
}
const traceStreams = ['samples','events','packets']
function frameHex(value,code) {
  // Only received xBloom frames. The info notification (0x49) contains
  // the serial number, including when it triggered a water-level event.
  if (typeof value !== 'string' || value.length<24 || value.length>8192 ||
    !/^580207(?:[0-9a-f]{2})+$/i.test(value)) return
  const byte=i=>parseInt(value.slice(i*2,i*2+2),16)
  if (byte(3)===0x49 || byte(3)+byte(4)*256!==code || byte(7) || byte(8) ||
      byte(5)+byte(6)*256!==value.length/2) return
  return value
}
function cleanPoints(stream,points) {
  const result=[]
  if (!traceStreams.includes(stream) || !Array.isArray(points)) return result
  for (const p of points) {
    if (!p || typeof p!=='object') continue
    if (stream==='samples') {
      if (!Number.isFinite(p.elapsedS) || p.elapsedS<0) continue
      const row={elapsedS:p.elapsedS}
      for (const k of ['cupG','waterMl','stage']) if (Number.isFinite(p[k])) row[k]=p[k]
      if (Object.keys(row).length>1) result.push(row)
      continue
    }
    const row={}
    if (Number.isFinite(p.at)) row.at=p.at
    if (p.code===null || Number.isInteger(p.code)) row.code=p.code
    const raw=frameHex(p.rawHex,row.code)
    if (raw) row.rawHex=raw
    if (stream==='packets') {
      if (!raw || row.at==null) continue
    } else {
      if (typeof p.type!=='string' || !p.type) continue
      for (const k of ['type','status','reason','message']) {
        if (typeof p[k]==='string') row[k]=cleanText(p[k]).slice(0,k==='message'?400:80)
      }
    }
    result.push(row)
  }
  return result
}
function curveSummary(value) {
  const flags=['device_event','water_reset','sampling_gap','stage_split','excess_water']
  if (!Array.isArray(value?.flags) || !value.flags.every(flag=>flags.includes(flag))) return
  const result={flags:value.flags}
  for (const k of ['duration_s','peak_flow_g_s','tail_flow_g_s','missing_intervals','stage_splits']) {
    if (value[k]===null || Number.isFinite(value[k])) result[k]=value[k]
  }
  return result
}
function archiveValue(table,value) {
  const base = table.replace(/^(c40|external)_(?=recipes$|brews$|feedback$|experiences$)/,'')
  if (!Object.prototype.hasOwnProperty.call(fields,base) || !value || typeof value !== 'object') throw Error('档案类型无效')
  const out = pick(value,fields[base])
  if (out.observations) out.observations = pick(out.observations,'dripper filter consumption_source machine_completion note elapsed_s')
  if (out.snapshot) out.snapshot = archiveValue(base === 'bean_versions' ? 'beans' : 'feedback',out.snapshot)
  if (out.desktop_details) out.desktop_details = pick(out.desktop_details,'country region producer lot_info roaster_recommendation estate plot batch')
  if (out.input?.bean) out.input = {...out.input,bean:archiveValue('beans',out.input.bean)}
  if (typeof out.raw_reply==='string' && cleanText(out.raw_reply)===hidden) {
    try {
      const parsed=JSON.parse(out.raw_reply)
      out.raw_reply=JSON.stringify({...pick(parsed,'skeleton payload'),omission:hidden})
    } catch (_) { out.raw_reply=hidden }
  }
  const result=clean(out)
  if (base==='brews' && result.observations) {
    const summary=curveSummary(value.observations?.curve_snapshot)
    if (summary) result.observations.curve_snapshot=summary
  }
  return result
}
const planKeys = ['id','order_id','order_revision','bean_id','person_id','parent_version_id','origin','created_at']
const snapshots = new Set(['bean_versions','feedback_versions','plan_selections'])
function canReplace(table,old,next) {
  if (snapshots.has(table)) return false
  // Older phones strip these fields on restore. Only an explicit clear may erase an observation.
  if (/(^|_)feedback$/.test(table)) return ['drainage','cooling'].every(k=>!old[k] || next[k]!==undefined)
  if (table === 'plan_versions') {
    return old.status === 'pending' && next.status !== 'pending' && planKeys.every(k=>old[k] === next[k])
  }
  if (table === 'brews' || table.endsWith('_brews')) {
    if (!['order_id','bean_id','recipe_id','selection_id','person_id','mode','retry_of','created_at'].every(k=>old[k] === next[k])) return false
    // finishBrew permits the first measured dose after a result was recorded without grams.
    if (['completed','failed'].includes(old.status)) return old.status === next.status &&
      old.consumption_g == null && Number.isFinite(next.consumption_g) && next.consumption_g >= 0
    return old.status !== 'needs_review' || next.status !== 'brewing'
  }
  return table !== 'orders' || !['completed','cancelled'].includes(old.status)
}

module.exports = {archiveValue,canReplace,planKeys,traceStreams,cleanPoints}
