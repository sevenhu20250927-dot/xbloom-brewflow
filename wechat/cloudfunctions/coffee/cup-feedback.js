// The record form and both storage paths share the same vocabulary.
const choices = {
  concentration:{strong:'偏浓',just:'刚好',weak:'偏淡'},
  verdict:{good:'满意',ok:'还行（微调配方）',bad:'不满意（考虑换骨架）'},
  defects:{sour:'酸',thin:'薄',bitter:'苦',astringent:'涩',muddy:'杂'},
  positive:{sweet:'甜',clean:'干净',body:'醇厚',finish:'回甘'},
  improvement:{better:'有改善',same:'差不多',worse:'更明显'},
  drainage:{clear:'排水顺畅',slow:'积水或滞流'},
  cooling:{better:'更好喝',same:'差不多',worse_overall:'更难喝',
    sweeter:'甜感更明显',weak:'还是偏弱',rougher:'苦涩或杂味更明显',worse:'放凉后更苦',muddy:'放凉后更杂'},
  direction:{more:'想多萃一点',less:'想少萃一点'}
}
const position = {mouth:'入口就有，咽下后减轻',both:'入口有，咽下后也明显',unknown:'分不清'}
const tastingOptions = {
  sour:{mouth_sharp:'入口尖酸',whole_nosweet:'整杯只有酸，甜感少',after:'咽下后才明显酸',
    warm_sweet:'酸明显，放温后有甜感',unknown:position.unknown},
  thin:{empty:'喝的时候空薄',finish:'咽下后余韵短',unknown:position.unknown},
  bitter:{mouth:'入口更苦',finish:'咽下后才苦',both:'前后都苦',unknown:position.unknown},
  astringent:{mouth:'入口就发紧',after:'咽下后才发干',both:position.both,unknown:position.unknown},
  muddy:{mouth:position.mouth,stale:'咽下后才明显',both:position.both,unknown:position.unknown}
}
const tastingGuide = {
  sour:'等咖啡温一点再尝。留意是入口酸得扎、整杯酸多甜少，还是咽下后酸味才明显。按最困扰你的情况选。',
  bitter:'含一小口再咽下。含着更苦选「入口更苦」，咽下后才出现苦味选「咽下后才苦」，两处都明显选「前后都苦」。',
  astringent:'像喝浓茶后舌面发紧、嘴里发干。留意是入口就紧，还是咽下后才干。',
  muddy:'留意有没有一股闷杂味盖住原本的香甜。咽下后停几秒，分不清出现位置也可以照实记录。',
  thin:'含着就觉得空，选「喝的时候空薄」。入口有味道，咽下去后喜欢的味道很快消失，选「咽下后余韵短」。'
}
const scenarios = {
  sour:{sharp:'又尖又刺，舌侧发麻',nosweet:'只有酸没有甜，后面空落落',green:'像青草、生豆，冲鼻子',sharp_nosweet:'酸得尖，也不够甜'},
  thin:{all:'从第一口到尾都是水',tail:'前面有味道，越喝越水',empty:'不水，但空、没东西',finish:'前中段好，吞咽后余韵短'},
  bitter:{burnt:'一入口就焦苦，有烟熏味',rising:'越喝越苦，舌根发苦',late:'喝完才苦，凉了更苦（旧记录）',finish:'前中段好，喝完才苦',cool:'放凉后变苦，位置不确定',woody:'像木头、纸板、泡久了的茶'},
  astringent:{tight:'入口就发紧，舌面收',dry:'喝完才干，想喝水',gritty:'有粉感、颗粒感'},
  muddy:{murky:'口感浑浊，余韵拖沓不干净',off:'有杂味、闷味，说不清是什么',stale:'尾段发杂，越喝越不干净'}
}
const has = (obj, key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(obj,key)
function check(ok, message) { if (!ok) throw Error(message) }
function validateFeedback(input) {
  const {concentration,verdict,defects,defect_detail} = input
  check(has(choices.concentration,concentration),'请选择浓度')
  check(has(choices.verdict,verdict),'请选择总评')
  check(Array.isArray(defects) && defects.every(d=>has(choices.defects,d)) &&
    new Set(defects).size === defects.length,'请选择有效的感受')
  check(verdict === 'good' ? defects.length === 0 : defects.length > 0 || concentration !== 'just',
    verdict === 'good' ? '满意杯不能同时带有毛病' : '请选择至少一种不满意的感受')
  check(defect_detail && typeof defect_detail === 'object' && !Array.isArray(defect_detail) &&
    Object.keys(defect_detail).length === defects.length,'请为每种感受选一个最像的描述')
  const ordered = Object.keys(choices.defects).filter(d=>defects.includes(d))
  const detail = {}
  check(input.note == null || typeof input.note === 'string' && input.note.length <= 2000,'备注最多 2000 字')
  const note = (input.note || '').trim()
  for (const defect of ordered) {
    const value = defect_detail[defect]
    check(has(defect_detail,defect) && (value === 'other' || has(scenarios[defect],value) ||
      has(tastingOptions[defect] || {},value)),'请核对「'+choices.defects[defect]+'」的描述')
    check(value !== 'other' || note,'请在备注里写下与选项不同的感受')
    detail[defect] = value
  }
  const fields = {concentration,verdict,defects:ordered,defect_detail:detail,note}
  if (input.finish_goal === true && detail.muddy) fields.finish_goal = true
  if (input.positive != null && input.positive !== '') {
    check(verdict === 'good' && has(choices.positive,input.positive),'请选择满意杯的正向感受')
    fields.positive = input.positive
  }
  if (input.direction != null && input.direction !== '') {
    check(verdict === 'ok' && has(choices.direction,input.direction),'请选择还行杯的调整方向')
    fields.direction = input.direction
  }
  if (input.improvement != null && input.improvement !== '') {
    check(verdict === 'ok' && has(choices.improvement,input.improvement),'请选择与上杯比较的感受')
    fields.improvement = input.improvement
  }
  for (const field of ['drainage','cooling']) {
    if (!input[field]) continue
    check(has(choices[field],input[field]),'请核对排水和冷热表现')
    fields[field]=input[field]
  }
  return fields
}
module.exports = {choices,scenarios,tastingOptions,tastingGuide,validateFeedback}
