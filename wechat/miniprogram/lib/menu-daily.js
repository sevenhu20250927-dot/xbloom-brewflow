// 点单与豆库共用的排序、筛选与豆卡展示。纯函数，不依赖 wx，可离线测试。
const {roastAgeDays} = require('./plan-contract')

const MIN_GRAMS = 8        // 与 canOrder 同一个门槛

function byName(a,b) {
  return [a.roaster,a.name].join(' ').localeCompare([b.roaster,b.name].join(' '),'zh-CN')
}

// 按豆龄排序。order='old' 老豆在前，'new' 新豆在前。
// 没有烘焙日的豆子无法判断新老，两种方向都固定排在最后，避免倒序时把未知豆顶到最前。
function byAge(beans,day,order = 'old') {
  return beans.slice().sort((a,b) => {
    const aa = roastAgeDays(a.roast_date,day), bb = roastAgeDays(b.roast_date,day)
    if (aa === null && bb === null) return byName(a,b)
    if (aa === null) return 1
    if (bb === null) return -1
    if (aa !== bb) return order === 'new' ? aa-bb : bb-aa
    return byName(a,b)
  })
}

// 烘焙当天为第 0 天。豆卡和点单筛选共用分档，按上限依次匹配。
const ageBands = [
  {label:'0–7 天',tone:'yellow',max:7},
  {label:'8–45 天',tone:'green',max:45},
  {label:'46–59 天',tone:'orange',max:59},
  {label:'60 天及以上',tone:'ochre'},
]
const unknownAge = {label:'豆龄未知',tone:'unknown'}
const ageOptions = [{label:'不限'},...ageBands,unknownAge]
function ageBand(age) {
  return age === null ? unknownAge : ageBands.find(band=>band.max == null || age <= band.max)
}
function ageBadge(age) {
  if (age === null) return unknownAge
  return {tone:ageBand(age).tone,label:'烘后 '+age+' 天'}
}

// 余量条。总克数未知时不伪造比例，只回文字，页面据此不画进度条。
function stockBar(bean) {
  const remaining = Math.round((bean.remaining_grams || 0)*10)/10
  const total = bean.total_grams
  if (!(total > 0)) return {known:false,percent:0,label:'余 '+remaining+' g'}
  const percent = Math.max(0,Math.min(100,Math.round(remaining/total*100)))
  return {known:true,percent,label:'余 '+remaining+' g'}
}

const processes = [
  {key:'all',label:'全部'},
  {key:'washed',label:'水洗',pattern:/水洗|washed/i},
  {key:'natural',label:'日晒',pattern:/日晒|natural/i},
  {key:'honey',label:'蜜处理',pattern:/蜜处理|蜜處理|红蜜|黄蜜|黑蜜|白蜜|honey/i},
  {key:'special',label:'厌氧/特殊',pattern:/厌氧|特殊|浸渍|发酵|酵母|anaerobic|maceration|ferment/i}
]
const methods = processes.slice(1).reverse()
const processOptions = processes.map(({key,label})=>({key,label})).concat({key:'other',label:'其他'})
function category(bean) {
  const method = bean?.process || ''
  // 厌氧日晒等复合工艺归入特殊，保留豆卡上的完整处理法。
  return methods.find(item=>item.pattern.test(method)) || {key:'other',label:method}
}
function matchesBean(bean,query,processKey) {
  if (processKey !== 'all' && category(bean).key !== processKey) return false
  return !query || [bean.roaster,bean.name,bean.origin,bean.region,bean.desktop_details?.region,
    bean.process,bean.variety,bean.flavor].some(value=>String(value || '').toLowerCase().includes(query))
}
function beanCard(b,day) {
  const group = category(b)
  const origin = [b.origin,b.variety,b.roast_level,group.label !== b.process && b.process].filter(Boolean).join(' · ')
  const flavors = String(b.flavor || '').split(/[、,，;；/|·\n]+|\s+(?=[\u3400-\u9fff])/)
    .map(word=>word.trim()).filter(Boolean)
  return {id:b.id,roaster:b.roaster || '',title:b.name,origin,flavors:[...new Set(flavors)],group:group.key,method:group.label,
    ageBadge:ageBadge(roastAgeDays(b.roast_date,day)),stock:stockBar(b)}
}
function stockSummary(rows) {
  const grams = rows.reduce((sum,b)=>sum+Number(b.remaining_grams || 0),0)
  return rows.length+' 张豆卡 · 余 '+Math.round(grams*10)/10+' g'
}
const bucketDay = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0,10)
module.exports = {MIN_GRAMS,byAge,ageBand,ageOptions,stockBar,bucketDay,beanCard,stockSummary,matchesBean,processOptions,category}
