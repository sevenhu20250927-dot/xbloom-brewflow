// A profile stores either a percentage of total input water or a fixed volume.
function bypassSetting(fields) {
  const percent = fields.bypass_percent, ml = fields.bypass_ml
  if (percent !== undefined) {
    if (ml !== undefined) throw Error('旁通请选择比例或固定水量。')
    if (!Number.isFinite(percent) || percent <= 0 || percent >= 100) throw Error('旁通比例须大于 0% 且小于 100%。')
    return {bypass_percent:percent}
  }
  if (ml === undefined) return {}
  if (!Number.isInteger(ml) || ml < 0 || ml >= 500) throw Error('关闭旁通请设 0 ml，固定旁通请输入小于 500 ml 的整数。')
  return {bypass_ml:ml}
}

function bypassVolume(pref, bedWater) {
  const ml = pref.bypass_percent == null ? pref.bypass_ml || 0 :
    Math.round(bedWater * pref.bypass_percent / (100 - pref.bypass_percent))
  if (ml + bedWater > 500) throw Error('过粉水与旁通水合计超过 500 ml，请调低旁通或减少粉量。')
  if (pref.bypass_percent > 0 && ml === 0) throw Error('按此比例计算的旁通水不足 1 ml，请提高比例或关闭旁通。')
  return ml
}

module.exports = {bypassSetting,bypassVolume}
