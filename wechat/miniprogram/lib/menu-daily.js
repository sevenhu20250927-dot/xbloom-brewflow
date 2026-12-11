// 今日豆单的排序、随机推荐与卡片辅助信息。纯函数，不依赖 wx，可离线测试。
const {roastAgeDays} = require('./plan-contract')

const SHELF_DAYS = 60      // 赏味期总天数：烘焙日起 60 天
const FRESH_LIMIT = 14     // 剩余 ≤14 天进入「临期」
const RANDOM_MAX_AGE = 90  // 豆龄超过 90 天不主动推荐（与陈豆规则同一条线）
const MIN_GRAMS = 8        // 与 canOrder 同一个门槛

function byName(a,b) {
  return [a.roaster,a.name].join(' ').localeCompare([b.roaster,b.name].join(' '))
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

// 随机池：余量够一份、且豆龄不超过 90 天。
// 豆龄未知的豆子保留在池内——没有依据说它超过 90 天，排除它等于惩罚没填日期的豆。
function randomPool(beans,day) {
  return beans.filter(b => {
    if (!(b.remaining_grams >= MIN_GRAMS)) return false
    const age = roastAgeDays(b.roast_date,day)
    return age === null || age <= RANDOM_MAX_AGE
  })
}

// 抽一支。excludeId 用来避免连续两次抽到同一支；只剩一支时允许重复。
// rng 可注入，便于测试确定性。
function pickRandom(beans,day,excludeId,rng = Math.random) {
  const pool = randomPool(beans,day)
  if (!pool.length) return null
  const rest = pool.filter(b => String(b.id) !== String(excludeId))
  const list = rest.length ? rest : pool
  return list[Math.min(list.length-1,Math.floor(rng()*list.length))]
}

// 赏味期胶囊。没有烘焙日也返回胶囊，标成 unknown，让每张卡的视觉结构一致。
// 不伪造天数，也不用「豆龄未知」以外的推断文案。
function shelfBadge(bean,day) {
  const age = roastAgeDays(bean.roast_date,day)
  if (age === null) return {tone:'unknown',label:'豆龄未知'}
  const left = SHELF_DAYS-age
  if (left > FRESH_LIMIT) return {tone:'fresh',label:'赏味期 · 余 '+left+' 天'}
  if (left >= 1) return {tone:'soon',label:'临期 · 余 '+left+' 天'}
  if (left === 0) return {tone:'soon',label:'赏味期最后一天'}
  return {tone:'over',label:'已过赏味期 '+(-left)+' 天'}
}

// 余量条。总克数未知时不伪造比例，只回文字，页面据此不画进度条。
function stockBar(bean) {
  const remaining = Math.round((bean.remaining_grams || 0)*10)/10
  const total = bean.total_grams
  if (!(total > 0)) return {known:false,percent:0,label:'余 '+remaining+' g'}
  const percent = Math.max(0,Math.min(100,Math.round(remaining/total*100)))
  return {known:true,percent,label:'余 '+remaining+' g'}
}

module.exports = {SHELF_DAYS,FRESH_LIMIT,RANDOM_MAX_AGE,MIN_GRAMS,byAge,randomPool,pickRandom,shelfBadge,stockBar}
