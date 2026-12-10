// C40 records predate model selection and carry clicks and axle in recipe.c40.
const labels = {c40:'C40', zp6:'ZP6', df64_lsv3:'DF64 + LSV3'}
function modelForName(name) {
  const compact = name.replace(/\s+/g,'').toLowerCase()
  return Object.keys(labels).find(id=>labels[id].replace(/\s+/g,'').toLowerCase()===compact) || 'custom'
}
function gearOf(recipe) {
  return recipe?.grinder || recipe?.c40 || null
}
function dial(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length>24) throw Error('请按刻度盘填写研磨度（最多 24 字）。')
  return value.trim()
}
function checkDialGear(gear) {
  if (!['zp6','df64_lsv3','custom'].includes(gear?.model)) throw Error('请选择这杯使用的磨豆机。')
  return {model:gear.model,setting:dial(gear.setting)}
}
function description(gear) {
  if (gear.model==='custom') return gear.name
  const model = labels[gear.model || 'c40']
  const name = gear.name && gear.name !== model ? model+' · '+gear.name : model
  return gear.model ? name : name+' · '+(gear.axle==='red_clix'?'Red Clix 红轴':'标准轴')
}
function planned(gear) {
  return gear.model ? gear.setting : gear.clicks+' 格'
}
function actual(gear,value) {
  if (gear.model) return dial(value)
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value)<1) throw Error('C40 实际格数须为正整数')
  return Number(value)
}
function actualLabel(gear,value) {
  return value==null ? '' : String(value)+(gear.model?'':' 格')
}
module.exports = {modelForName,gearOf,dial,checkDialGear,description,planned,actual,actualLabel}
