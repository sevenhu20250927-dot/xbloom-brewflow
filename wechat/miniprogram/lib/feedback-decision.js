// Cup-to-cup decisions use the reviewed payload that was actually brewed.
// The caller supplies linked cups for one taster, newest brew first.
const {sensory} = require('./skeleton-selection')
const {choices} = require('./cup-feedback')
const {tail_muddy:tailMuddyRule} = require('./feedback-rules').rules
const skeletons = ['①','②','③','④','⑤','⑥','⑦']
const defectOrder = ['sour','thin','bitter','astringent','muddy']
const validSource = new Set(['measured','estimated','missing'])
const flow = (n) => Math.round(n * 100) / 100

function agSource(bean) {
  if (bean.ag_color == null || bean.ag_color === '' || !Number.isFinite(Number(bean.ag_color))) return 'missing'
  // Older inventories store label separately. Use one confirmed category for UI and planning.
  if (bean.ag_source==='label') return 'measured'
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
  const darkRoast = /^(?:中(?:深)?烘(?:焙)?|深烘(?:焙)?|medium(?:[ -]dark)?|dark)(?: roast)?$/i.test(String(bean.roast_level || '').trim())
  if ((agSource(bean)==='measured' && Number(bean.ag_color) < 75) || darkRoast) return {fixed:'⑦',aged:age}
  if (sensory(bean).body) return {fixed:'⑤',aged:age}
  return {fixed:age ? '①' : null,aged:age}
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
  if (nowCurve?.flags?.length) {
    return done('retry','abnormal_brew',{userMessage:'上一杯有设备或曲线异常，建议按原方复核后再评价。'})
  }
  if (fixed && fixed!=='⑤' && current && fixed !== current) {
    return done('switch','required_structure',{skeleton:fixed,reset_anchor:true})
  }
  if (aged && (baseRatio !== 13 || baseBypass !== 40)) return done('ratio','aged_water_structure',{axis:'water'})
  if (cup.brew.observations?.curve_local_only && ['bad','ok'].includes(f?.verdict)) {
    return done('keep','curve_on_original_device',{userMessage:'上杯曲线仅在原设备，先保留原方，按品评人工核对调整。'})
  }
  if (!f?.verdict) return done('keep',f ? 'legacy_feedback' : 'no_feedback')
  if (!['just','strong','weak'].includes(f.concentration)) return done('keep','incomplete_feedback')
  const note=String(f.note || f.text || '').split(/[，,。；;\n]/).filter(x=>!/没有|并非|不曾|如果|无(?:苦|涩|尾|堵|滞)/.test(x)).join('，')
  const whole=/全杯|整杯|从头到尾|入口就|贯穿/.test(note)
  const finish=/尾苦|尾杂|[尾后]段[^，]*[苦杂]|余韵[^，]*[苦杂]|(?:吞咽后|喝完|收尾)[^，]*苦/.test(note)
  if (f.concentration !== 'just') {
    if (aged || result.skeleton === '⑥') return done('stop','dedicated_water_structure',{userMessage:'本杯使用专用水量结构，请先核对过粉水与稀释量。'})
    if (!baseRatio) return done('stop','missing_water_baseline',{userMessage:'上一杯缺少可核对的过粉水量。'})
    const delta = f.concentration === 'strong' ? 1 : -1
    const target = baseRatio + delta
    if (target < 14 || target > 17) return done('stop','ratio_limit',{userMessage:'已经到达常规过粉比边界，请人工核对浓度。'})
    const slightTailBitter = f.concentration==='strong' && f.verdict==='ok' && !fixed && !whole &&
      defectKey(f)==='bitter' && ['rising','finish','other'].includes(f.defect_detail?.bitter) &&
      (finish || /喝到后面[^，]*苦|后半[^，]*苦/.test(note) || f.defect_detail?.bitter==='finish')
    const pours=cup.recipe.payload.recipe.pours
    const companion=slightTailBitter && pours.length>=4 && pours.slice(-2).some(p=>p.temperature>40 && p.temperature<=95)
      ? {axis:'finish_temperature',delta:-1} : null
    return done('ratio','concentration_'+f.concentration,{axis:'water',delta,target_ratio:target,companion,
      userMessage:'上杯'+choices.concentration[f.concentration]+'，过粉比从 1:'+baseRatio+' 调为 1:'+target+
        (companion?'，尾苦轻微，同时小幅降低最后一至两段水温。':'，沿用其余冲煮参数。')})
  }
  if (f.verdict === 'good') return done('keep','satisfied')
  const key = defectKey(f), detail = f.defect_detail || {}
  if (!key) return done('keep','unclear_defect',{userMessage:'这组感受还没有明确的换向依据，请先核对最明显的一项。'})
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
  const comparable=prior?.recipe?.payload?.doseGrams===cup.recipe.payload.doseGrams &&
    (prior?.brew.observations?.dripper||'')===(cup.brew.observations?.dripper||'') &&
    (prior?.brew.observations?.filter||'')===(cup.brew.observations?.filter||'')
  const repeated = comparable && prior?.brew.status==='completed' && f.verdict === 'ok' && prior?.feedback?.verdict === 'ok' &&
    prior.feedback.concentration === 'just' && ['same','worse'].includes(f.improvement) &&
    current && prior.recipe?.skeleton === current && !prior.brew.observations?.curve_local_only && !priorCurve?.flags?.length &&
    key === defectKey(prior.feedback) && key.split('+').every(k=>detail[k] === prior.feedback.defect_detail?.[k])
  const has=k=>key.split('+').includes(k)
  const under=has('sour') || has('thin')
  const over=has('bitter') || has('astringent') || has('muddy')
  const explicitTailMuddy=has(tailMuddyRule.trigger.defect) &&
    detail[tailMuddyRule.trigger.defect]===tailMuddyRule.trigger.detail
  const review=message=>done('keep','review_'+key,{userMessage:message})
  const r=cup.recipe.payload.recipe, pours=r.pours
  const previous=prior?.recipe?.payload?.recipe
  const severe=f.verdict==='bad' || repeated
  const short=detail.thin==='finish' || /余韵短|吞咽后.*消失|收尾弱|回甘短/.test(note)
  const blocked=f.drainage==='slow' || /堵塞|滞流|排水慢|积水|排空慢|堵了/.test(note)
  const drained=f.drainage==='clear' || /排水顺畅|排空正常|排水正常|排水有余量|下水顺畅/.test(note)
  const cleanerFinish=has('muddy') && f.finish_goal===true
  const repeatedOver=comparable && prior?.recipe?.skeleton==='③' && badEvidence(prior) &&
    prior.feedback.defects?.some(k=>['bitter','astringent','muddy'].includes(k))
  const eased=previous && (mode==='xbloom' && r.grinderSize>previous.grinderSize ||
    mode==='c40' && cup.brew.actual_clicks>prior.brew.actual_clicks ||
    pours.every((p,i)=>p.temperature<previous.pours[i]?.temperature) ||
    pours.reduce((n,p)=>n+p.pausing,0)<previous.pours.reduce((n,p)=>n+p.pausing,0))
  function changeStructure(target,why) {
    if (avoid.has(target)) return review('目标骨架已有失败记录，请先复核反证。')
    return done('switch','switch_'+key+'_'+target,{skeleton:target,reset_anchor:true,userMessage:why})
  }
  if (under && over || under && /尾涩|尾苦|涩重|苦涩/.test(note) || detail.astringent==='gritty' || /不均匀|通道效应|霉味|器具异味/.test(note))
    return review('先检查粉床均匀度、细粉、豆况及器具，暂不增加或削弱萃取。')
  if (severe && !fixed && current==='③' && repeatedOver && over && !finish &&
      (eased || blocked && /五段.*(?:积水|滞流|堵)/.test(note)) && !['late','finish','cool','stale','burnt'].some(k=>Object.values(detail).includes(k)))
    return changeStructure('①','五段降强度后仍明显过强或反复排水受阻，回四段对照。')
  const sweeterAsItCools=detail.sour==='warm_sweet' || f.cooling==='sweeter' || /放温后[^，]*甜/.test(note)
  const opensAsItCools=sweeterAsItCools || f.cooling==='better' || /凉了更好喝|凉后更好喝/.test(note)
  if (detail.sour==='after')
    return review('酸味在咽下后才明显。先核对前中段甜感和放凉后的变化，再决定是否调整尾段。')
  if (!fixed && !blocked && drained && key==='sour' && ['sharp','sharp_nosweet','mouth_sharp','warm_sweet'].includes(detail.sour) &&
      sweeterAsItCools && f.cooling!=='worse_overall' && pours.length>=4 &&
      pours.slice(0,2).some(p=>p.temperature>=40 && p.temperature<95) && !/苦涩|尾杂|尾涩|尾苦/.test(note)) {
    return done('tune','tune_early_temperature_more',{axis:'early_temperature',delta:1,
      diagnosis:'前段酸甜待验证',userMessage:'放温后甜感回来，先把可升温的前两段各提高 1℃，观察甜感是否更早出现。'})
  }
  if (blocked || opensAsItCools || detail.sour==='green')
    return review('先核对排空、豆况和冷热变化，避免盲目提高萃取。')
  if (detail.muddy==='off' && !finish && !whole) return review('杂闷来源未明，先检查储存、用水和器具。')
  if (detail.bitter!=='finish' && detail.muddy!=='stale' && (['worse','muddy','rougher','worse_overall'].includes(f.cooling) || ['late','cool'].includes(detail.bitter) || /凉后|放凉|变凉/.test(note)) && !finish && !short && !whole)
    return review('先区分冷却后的整杯变化和吞咽后的余韵，再核对浓度。')
  if (Object.values(detail).includes('other') && !finish && !short && !whole && !/欠萃|过萃/.test(note))
    return review('请核对感受的起始位置和持续范围。')
  const tail=!whole && (finish || short || detail.bitter==='finish' || explicitTailMuddy || cleanerFinish && drained)
  if (tail && (short && over || finish && under || has('astringent') || detail.thin==='all'))
    return review('收尾和整体表现有冲突，请核对入口甜感、尾涩与排空。')
  if (detail.thin==='tail' && !short && !whole) return review('请区分吞咽后余韵短和降温后整体转淡。')
  const sustained=f.cooling==='weak' || /中低温.*弱|持续欠萃|严重欠萃|明显欠萃|全程.*酸|磨细.*仍/.test(note)
  if (severe && !fixed && !tail && under && current==='①' && pours.length===4 && drained &&
      (sustained || has('sour') && has('thin')) && !/苦涩|尾杂|不干净/.test(note))
    return changeStructure('③','四段整体欠萃且排水有余量，改用五段观察甜感和结构。')

  const sign=under?1:-1
  const tune=(axis,delta,why,extra={})=>done('tune','tune_'+axis+'_'+(under?'more':'less'),{
    axis,delta,severity:severe?'pronounced':'minor',diagnosis:(tail?'尾段':'整体')+(under?'萃取偏少':'萃取偏多'),userMessage:why,...extra})
  if (tail) {
    const five=current==='③' && pours.length===5
    if (!five && (pours.length!==4 || current==='③')) return review('保留原结构，单独评估后段'+(under?'升温':'降温')+'，暂不套用四段温度。')
    if (comparable && prior?.recipe?.skeleton===current && prior.feedback?.verdict!=='good' &&
        previous?.pours?.length===pours.length && pours.slice(-2).every((p,i)=>(p.temperature-previous.pours[i+pours.length-2].temperature)*sign>0) &&
        defectKey(prior.feedback)===key && f.improvement!=='better')
      return review('上次已同向调整尾温但问题仍在，请复核豆况和排水。')
    if (under && short && drained && pours[pours.length-2].pausing<59) {
      return tune('tail_temperature',1,'前中段已成立，余韵偏短且排水顺畅。提高尾温，适度延长倒数第二段驻留。',{
        companion:{axis:'mid_pause',delta:1,stage:pours.length-2}
      })
    }
    if (!under && explicitTailMuddy) {
      const {axis,delta}=tailMuddyRule.adjustment
      return tune(axis,delta,tailMuddyRule.message,{...tailMuddyRule.adjustment,rule_id:tailMuddyRule.id})
    }
    return tune('tail_temperature',sign,under?'余韵短，核对前中段甜感后提高尾温。':'尾段降温，仅调整最后两段温度，核对余韵是否更清晰。')
  }
  if (detail.bitter==='burnt') return tune('temperature',-1,'先查烘焙和器具。确认有热刺激时整体降温，复核焦苦。')
  if (key==='astringent' && detail.astringent==='after') {
    const stage=pours.length-2
    if (drained && stage>0 && pours[stage].pausing>0)
      return tune('mid_pause',-1,'咽下后发干。先略缩倒数第二段驻留，观察收尾。',{stage})
    return review('咽下后发干，先核对中后段排水和尾流。')
  }
  const sustainedBitterness=key==='bitter' && detail.bitter==='both' && drained
  if (['sour','thin','sour+thin'].includes(key) && key.split('+').every(k=>detail[k]==='unknown'))
    return review('先记录感受，再区分整杯偏弱和咽下后的变化。')
  if (!whole && !sustainedBitterness && [detail.bitter,detail.astringent,detail.muddy].some(value=>value==='unknown' || value==='both'))
    return review('先记录已感受到的问题，结合浓淡和排水复核，等调方方向更清楚。')
  const mild=/轻微|略微|一丁点|差一点|一格太大|研磨已验证/.test(note)
  const limit=mode==='xbloom' && (under?r.grinderSize===1:r.grinderSize===80)
  if (mild || limit) return tune('pause',sign,(under?'延长':'缩短')+'段间驻留，核对水位与排空，保持注水流速。')
  if (mode!=='xbloom') {
    const clicks=cup.brew.actual_clicks
    const hint=Number.isInteger(clicks)?'上杯实际 '+clicks+' 格。':''
    return done('keep','external_grinder_'+key,{userMessage:hint+'请在自己的磨豆机'+(under?'略调细':'略调粗')+'，核对本杯已选刻度，保留注水程序。'})
  }
  if (current==='③' && !fixed && over && whole && f.verdict==='bad' && drained && !tail &&
      !['late','cool','finish','stale'].some(k=>Object.values(detail).includes(k)) &&
      pours.slice(1,-1).some(p=>p.pausing>0)) {
    return tune('grind',1,'五段整杯明显偏苦且排水顺畅，回粗研磨，并小幅缩短中后段驻留。',{
      companion:{axis:'mid_pause',delta:-1}
    })
  }
  const alternatives=[{axis:'pause',delta:sign}]
  if (current==='③' && over) alternatives.push({axis:'temperature',delta:sign})
  return tune('grind',-sign,(under?'整体偏弱，优先磨细，观察甜感与排水。':'整体偏强，优先回粗，观察苦涩与醇厚度。'),{alternatives})
}

module.exports = {feedbackDecision,curveSnapshot,agSource}
