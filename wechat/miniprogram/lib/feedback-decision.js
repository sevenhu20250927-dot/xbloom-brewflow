// Cup-to-cup decisions use the reviewed payload that was actually brewed.
// The caller supplies linked cups for one taster, newest brew first.
const words = require('./selection-data')
const {choices} = require('./cup-feedback')
const skeletons = ['①','②','③','④','⑤','⑥','⑦']
const defectOrder = ['sour','thin','bitter','astringent','muddy']
const validSource = new Set(['measured','estimated','missing'])
const flow = (n) => Math.round(n * 100) / 100

function agSource(bean) {
  if (bean.ag_color == null || bean.ag_color === '' || !Number.isFinite(Number(bean.ag_color))) return 'missing'
  if (validSource.has(bean.ag_source)) return bean.ag_source
  return bean.ag_estimated === false ? 'measured' : 'estimated'
}

// The phone timestamps notifications since the first pour. A tail rate needs two cup
// readings in the final stage. Never bridge a missing second for a flow value.
function curveSnapshot(obs = {}, payload) {
  if (obs.machine_completion === 'manual') return null
  const samples = obs.samples || []
  const flags = new Set()
  let continuityGaps = 0
  if ((obs.events || []).some(e => e.type === 'error' || e.type === 'disconnected' || e.status === 'unconfirmed') ||
    obs.machine_completion === 'unconfirmed') flags.add('device_event')
  if (!samples.length && obs.machine_completion !== 'program_ended' && !flags.size) return null
  const finalStage = payload?.recipe?.pours?.length
  const buckets = []
  const isReading = value => Number.isFinite(value) && value >= 0 && value <= 2000
  for (const s of samples) {
    if (!s || !Number.isFinite(s.elapsedS) || s.elapsedS < 0 || (!isReading(s.cupG) && !isReading(s.waterMl))) continue
    const t = Math.floor(s.elapsedS)
    let bucket = buckets[buckets.length-1]
    if (bucket && t < bucket.t) { continuityGaps++; continue }
    if (!bucket || bucket.t !== t) { bucket = {t}; buckets.push(bucket) }
    if (isReading(s.cupG)) bucket.cup = s.cupG
    if (isReading(s.waterMl)) bucket.water = s.waterMl
    if (Number.isInteger(s.stage) && s.stage > 0) bucket.stage = s.stage
  }
  let peak = null, tailSum = 0, tailCount = 0, splits = 0, unexpectedSplit = false, observedStageIntervals = 0
  let stageRise = false, plateau = 0, lastWater = null, firstWater = null
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i], prev = buckets[i-1]
    if (b.water != null) {
      if (firstWater == null) firstWater = b.water
      if (lastWater != null && b.water < lastWater) flags.add('water_reset')
      lastWater = b.water
    }
    if (!prev) continue
    const adjacent = b.t === prev.t + 1
    if (!adjacent) continuityGaps++
    // BLE sends separate weight/water events. A missing second prevents a
    // derivative, but only the monitor's 30 s no-update interval invalidates a cup.
    if (b.t - prev.t > 30) flags.add('sampling_gap')
    if (adjacent && b.cup != null && prev.cup != null) {
      const rate = b.cup-prev.cup
      peak = peak == null ? rate : Math.max(peak,rate)
      if (b.stage === finalStage && prev.stage === finalStage && finalStage) {
        tailSum += rate; tailCount++
      }
    }
    if (!adjacent || !b.stage || b.stage !== prev.stage || prev.water == null || b.water == null || b.water < prev.water) {
      stageRise = false; plateau = 0
      continue
    }
    observedStageIntervals++
    if (b.water > prev.water) {
      // A pause between two distinct rising runs within one known stage.
      // Two contiguous flat intervals distinguish a stop from a single repeated reading.
      if (stageRise && plateau >= 2) {
        splits++
        const stageMl = payload?.recipe?.pours?.[b.stage-1]?.volume
        // Firmware splits pours over 127 ml; that pause belongs to the recipe.
        const canBeBypass = b.stage === finalStage && payload.bypassMl > 0
        if (stageMl > 0 && stageMl <= 127 && !canBeBypass) unexpectedSplit = true
      }
      stageRise = true; plateau = 0
    } else if (stageRise) plateau++
  }
  if ((!buckets.length && obs.machine_completion === 'program_ended') || (buckets.length && buckets[0].t > 30)) flags.add('sampling_gap')
  if (unexpectedSplit && !flags.has('water_reset')) flags.add('stage_split')
  const total = payload?.recipe?.grandWater
  // Telemetry does not separate bypass here. Compare with all requested water
  // and deduct the starting meter reading to avoid mistaking an offset for an overpour.
  if (total > 0 && !flags.has('water_reset') && lastWater-firstWater > (total+(payload.bypassMl || 0))*1.17) flags.add('excess_water')
  return {duration_s:buckets.length ? buckets[buckets.length-1].t : null,
    peak_flow_g_s:peak == null ? null : flow(peak), tail_flow_g_s:tailCount ? flow(tailSum/tailCount) : null,
    missing_intervals:continuityGaps, stage_splits:observedStageIntervals && !flags.has('water_reset') ? splits : null, flags:[...flags]}
}

// Keep the published rulebook's dedicated ice, dark, ferment and aged structures.
// Its ice skeleton is ⑥. A request for iced coffee takes priority over age.
function structure(bean,goal) {
  const age = (Number.isFinite(bean.roast_age_days) && bean.roast_age_days >= 90) || /陈豆方案|老豆方案/.test(goal)
  if (/冰冲|冰饮|冰咖啡|冰手冲|冰滤|iced/i.test(goal)) return {fixed:'⑥',aged:false}
  const flavor = [bean.flavor,bean.notes].filter(Boolean).join(' ')
  const process = String(bean.process || '').toLowerCase()
  const washed = /水洗|washed/i.test(process)
  const keep = washed && /浸渍|cm|co[2₂]|静置|樱桃|maceration|二氧化碳/.test(process)
  const ferment = words.HEAVY_FERMENT_MARK.some(k=>process.includes(k)) || /anaerobic|ferment|yeast|co₂|maceration/.test(process)
  const strong = words.VETO_STRONG.filter(k=>flavor.includes(k)).length
  const soft = words.VETO_SOFT.some(k=>flavor.includes(k))
  const darkRoast = /^(?:中(?:深)?烘(?:焙)?|深烘(?:焙)?|medium(?:[ -]dark)?|dark)(?: roast)?$/i.test(String(bean.roast_level || '').trim())
  if ((agSource(bean) === 'measured' && Number(bean.ag_color) < 75) || darkRoast) return {fixed:'⑦',aged:age}
  if (strong >= 2 || (ferment && (strong > 0 || (!keep && soft)))) return {fixed:'⑤',aged:age}
  return {fixed:keep || age ? '①' : null,aged:age}
}

function defectKey(f) {
  return defectOrder.filter(k => f?.defects?.includes(k)).join('+')
}
function snapshot(cup) {
  return cup?.brew?.observations?.curve_snapshot
}
function badEvidence(cup) {
  return cup?.brew?.status === 'completed' && !cup.brew.observations?.curve_local_only && cup.feedback?.verdict === 'bad' &&
    cup.feedback.concentration === 'just' && !snapshot(cup)?.flags?.length
}
function baselineRatio(recipe) {
  const p = recipe?.payload
  if (!(p?.recipe?.grandWater > 0 && p.doseGrams > 0)) return null
  return p.recipe.grandWater / p.doseGrams
}

const single = {
  sour:{sharp:['grind',-1],nosweet:['temperature',2],green:['temperature',2]},
  thin:{all:['grind',-1],tail:['distribution',5],empty:['temperature',2]},
  bitter:{burnt:['temperature',-2],rising:['grind',2],late:['tail_flow',-0.1]},
  astringent:{tight:['agitation',0],dry:['grind',2],gritty:['rpm',-10]},
  muddy:{murky:['grind',2],off:['temperature',-1],stale:['grind',2]}
}
const pairs = {
  'sour+thin':['grind',-1], 'bitter+astringent':['grind',2],
  'sour+bitter':['distribution',5], 'thin+bitter':['temperature',-2],
  'thin+astringent':['grind',1], 'sour+astringent':['rpm',-10]
}
const grindFirst = ['thin+astringent','sour+astringent']
function route(key) {
  if (!key || grindFirst.includes(key)) return null
  if (['sour','thin','sour+thin'].includes(key)) return '③'
  if (['bitter','astringent','muddy','bitter+astringent','sour+bitter','thin+bitter'].includes(key)) return '②'
  return null
}
function summary(cups) {
  const eligible = cups.filter(c=>c.brew.status === 'completed' && !c.brew.observations?.curve_local_only &&
    ['good','ok','bad'].includes(c.feedback?.verdict) && !snapshot(c)?.flags?.length)
  if (eligible.length < 3) return null
  const verdicts = {good:0,ok:0,bad:0}
  const defects = {sour:0,thin:0,bitter:0,astringent:0,muddy:0}
  const positives = {sweet:0,clean:0,body:0,finish:0}
  for (const c of eligible) {
    verdicts[c.feedback.verdict]++
    if (c.feedback.verdict === 'good' && Object.prototype.hasOwnProperty.call(positives,c.feedback.positive)) positives[c.feedback.positive]++
    if (c.feedback.concentration === 'just') for (const k of defectOrder) if (c.feedback.defects?.includes(k)) defects[k]++
  }
  return {cups:eligible.length,verdicts,defects,positives}
}

function feedbackDecision({cups = [],bean,mode,person_id,targetRatio,bypassMl = 0,goal = ''}) {
  const sameId = (a,b) => a != null && b != null && String(a) === String(b)
  const seen = new Set()
  const relevant = cups.filter(({brew:b,recipe:r,feedback:f})=>{
    if (!b?.id || seen.has(b.id) || !sameId(b.bean_id,bean.id) || (b.mode || r?.mode) !== mode ||
        (r && (r.id !== b.recipe_id || (r.bean_id != null && !sameId(r.bean_id,bean.id)) || (r.mode && r.mode !== mode)))) return false
    if (f && (f.brew_id !== b.id || (f.bean_id != null && !sameId(f.bean_id,bean.id)))) return false
    if (person_id != null && (f ? !sameId(f.person_id,person_id) && !(f.person_id == null && f.id === b.id+'-p'+person_id) : !sameId(b.person_id,person_id))) return false
    seen.add(b.id)
    return true
  })
  const [cup,prior] = relevant
  const f = cup?.feedback
  const current = skeletons.includes(cup?.recipe?.skeleton) ? cup.recipe.skeleton : null
  const {fixed,aged} = structure(bean,goal)
  const baseRatio = baselineRatio(cup?.recipe)
  const entryRatio = Number.isInteger(targetRatio) && targetRatio >= 14 && targetRatio <= 17 ? targetRatio : 16
  const baseBypass = cup?.recipe?.payload ? cup.recipe.payload.bypassMl || 0 : bypassMl
  const iced = fixed === '⑥'
  const changingServe = Boolean(cup && ((iced && current !== '⑥') || (!iced && current === '⑥')))
  const result = {action:'new', reason_code:'first_cup', source_brew_id:cup?.brew.id || null,
    skeleton:cup?.recipe?.payload ? current : fixed,axis:null, target_ratio:aged ? 13 : iced && (current !== '⑥' || !baseRatio) ? 10 : (changingServe ? entryRatio : baseRatio || entryRatio),
    bypass_ml:aged ? 40 : iced ? 0 : changingServe ? bypassMl : baseBypass, avoid_skeletons:[], summary:summary(relevant)}
  const done = (action,reason_code,extra) => ({...result,action,reason_code,...extra})
  if (!cup) return result
  if (cup.brew.status === 'needs_review') return done('stop','completion_unconfirmed',{userMessage:'请先到冲煮记录里点「核对本杯结果」，确认上一杯的实际情况后再拟方。'})
  if (changingServe) return done('new',iced ? 'iced_structure' : 'return_to_hot',{skeleton:fixed,reset_anchor:true})
  if (cup.brew.status !== 'completed' || !cup.recipe?.payload) return done('new','no_confirmed_recipe')
  const nowCurve = snapshot(cup)
  const priorCurve = snapshot(prior)
  if (f?.verdict === 'bad' && nowCurve?.flags?.length) {
    return done('retry','abnormal_brew',{userMessage:'上一杯有设备或曲线异常，建议按原方复核后再评价。'})
  }
  if (fixed && current && fixed !== current) {
    return done('switch','required_structure',{skeleton:fixed,reset_anchor:true})
  }
  if (aged && (baseRatio !== 13 || baseBypass !== 40)) return done('ratio','aged_water_structure',{axis:'water'})
  if (cup.brew.observations?.curve_local_only && ['bad','ok'].includes(f?.verdict)) {
    return done('keep','curve_on_original_device',{userMessage:'上杯曲线仅在原设备，先保留原方，按品评人工核对调整。'})
  }
  if (!f?.verdict) return done('keep',f ? 'legacy_feedback' : 'no_feedback')
  if (!['just','strong','weak'].includes(f.concentration)) return done('keep','incomplete_feedback')
  if (f.concentration !== 'just') {
    if (aged || result.skeleton === '⑥') return done('stop','dedicated_water_structure',{userMessage:'本杯使用专用水量结构，请先核对过粉水与稀释量。'})
    if (!baseRatio) return done('stop','missing_water_baseline',{userMessage:'上一杯缺少可核对的过粉水量。'})
    const delta = f.concentration === 'strong' ? 1 : -1
    const target = baseRatio + delta
    if (target < 14 || target > 17) return done('stop','ratio_limit',{userMessage:'已经到达常规过粉比边界，请人工核对浓度。'})
    return done('ratio','concentration_'+f.concentration,{axis:'water',delta,target_ratio:target,
      userMessage:'上杯'+choices.concentration[f.concentration]+'，过粉比从 1:'+baseRatio+' 调为 1:'+target+'，沿用其余冲煮参数。'})
  }
  if (f.verdict === 'good') return done('keep','satisfied')
  const key = defectKey(f), detail = f.defect_detail || {}
  if (!key || (!single[key] && !pairs[key])) return done('keep','unclear_defect',{userMessage:'这组感受还没有明确的换向依据，请先核对最明显的一项。'})
  if (detail.bitter === 'woody') return done('stop','woody',{userMessage:'已出现木质或纸板感，建议先检查豆况。'})
  if (detail.sour === 'green' && prior?.feedback?.defect_detail?.sour === 'green' &&
      cup.recipe.payload.recipe.pours?.[0]?.temperature > prior.recipe?.payload?.recipe?.pours?.[0]?.temperature) {
    return done('stop','green_persisted',{userMessage:'提高水温后仍有生青感，建议先检查豆况。'})
  }
  const avoid = new Set()
  for (let i=0;i<relevant.length-1;i++) {
    const [newer,older] = [relevant[i],relevant[i+1]]
    if (badEvidence(newer) && badEvidence(older) && skeletons.includes(older.recipe?.skeleton)) avoid.add(older.recipe.skeleton)
  }
  result.avoid_skeletons = [...avoid]
  if (badEvidence(cup) && badEvidence(prior) && current && prior.recipe?.skeleton && current !== prior.recipe.skeleton)
    return done('stop','failed_after_switch',{userMessage:'这支豆连续两杯评价不行，换骨架后仍未改善，建议停止试调。'})
  const repeated = f.verdict === 'ok' && prior?.feedback?.verdict === 'ok' &&
    prior.feedback.concentration === 'just' && ['same','worse'].includes(f.improvement) &&
    current && prior.recipe?.skeleton === current && !prior.brew.observations?.curve_local_only && !priorCurve?.flags?.length &&
    key === defectKey(prior.feedback) && key.split('+').every(k=>detail[k] === prior.feedback.defect_detail?.[k])
  const direction = f.verdict === 'ok' ? f.direction : null
  if (direction === 'less' || direction === 'more') {
    const expected = ['sour','thin','sour+thin'].includes(key) ? 'more' :
      ['bitter','astringent','muddy','bitter+astringent','thin+bitter'].includes(key) ? 'less' : null
    if (expected && direction !== expected) {
      return done('keep','review_direction_'+key,{userMessage:'本杯反馈和你选择的「'+(direction === 'more' ? '多萃' : '少萃')+'一点」指向不同；先保留原方，请在审核时决定优先调整哪一项。'})
    }
  }
  const target = route(key)
  if (target && (f.verdict === 'bad' || repeated) && !['green','burnt','gritty'].some(v=>Object.values(detail).includes(v))) {
    if (fixed && target !== fixed) return done('stop','dedicated_skeleton',{userMessage:'本豆使用专用骨架，先核对豆况和制作条件。'})
    if (current === target || avoid.has(target))
      return done('stop','no_repeat_'+target,{userMessage:'目标骨架已经试过，建议先核对豆况和水温。'})
    const symptoms=key.split('+').map(k=>choices.defects[k]).join('、')
    return done('switch','switch_'+key+'_'+target,{skeleton:target,reset_anchor:true,
      userMessage:(repeated ? '连续两杯' : '上杯')+'反馈「'+symptoms+'」'+(repeated ? '且未改善' : '，总评不行')+'，本杯改用'+target+'，重新确定研磨。'})
  }
  let change = pairs[key] || single[key]?.[detail[key]]
  if (direction === 'less' || direction === 'more') {
    if (!change) change = ['temperature',direction === 'more' ? 1 : -1]
    // For an expressed incremental preference, move one device step.
    if (['temperature','grind'].includes(change[0])) change = [change[0],Math.sign(change[1])]
  }
  if (!change) return done('keep','unclear_detail',{userMessage:'这项感受需要人工核对，再决定调什么。'})
  const [axis,delta] = change
  if (mode !== 'xbloom' && (axis === 'rpm' || axis === 'grind'))
    return done('keep','external_grinder_'+key,{userMessage:axis === 'rpm' ? '请在自己的磨豆机调整转速或筛粉，再按原冲煮配方比较。' :
      '请在自己的磨豆机'+(delta < 0 ? '略调细' : '略调粗')+'，再按原冲煮配方比较。'})
  return done('tune','tune_'+key+'_'+(detail[key] || 'pair'),{axis,delta})
}

module.exports = {feedbackDecision,curveSnapshot,agSource}
