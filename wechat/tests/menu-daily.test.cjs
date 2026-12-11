const {test} = require('node:test')
const assert = require('node:assert/strict')
const {byAge,randomPool,pickRandom,shelfBadge,stockBar,SHELF_DAYS,RANDOM_MAX_AGE} = require('../miniprogram/lib/menu-daily')

const DAY = '2026-12-11'
const dateFor = age => new Date(Date.parse(DAY)-age*86400000).toISOString().slice(0,10)
const bean = (id,age,extra = {}) => ({id,name:'豆'+id,roaster:'R',roast_date:age === null ? '' : dateFor(age),remaining_grams:100,total_grams:200,...extra})
const ids = rows => rows.map(b => b.id)

test('豆龄老的在前，新豆倒序，未知豆龄永远排最后',() => {
  const rows = [bean('c',10),bean('d',null),bean('a',101),bean('b',21)]
  assert.deepEqual(ids(byAge(rows,DAY,'old')),['a','b','c','d'])
  assert.deepEqual(ids(byAge(rows,DAY,'new')),['c','b','a','d'])
  assert.equal(byAge(rows,DAY,'old').length,4,'排序不得丢豆')
})

test('同豆龄退回烘焙商与豆名排序，且不改原数组',() => {
  const rows = [bean('b',20,{name:'乙'}),bean('a',20,{name:'甲'})]
  const sorted = byAge(rows,DAY,'old')
  assert.deepEqual(ids(sorted),['a','b'])
  assert.deepEqual(ids(rows),['b','a'],'原数组不能被原地排序')
})

test('随机池排除余量不足与超过 90 天的豆，未知豆龄保留',() => {
  const rows = [bean('fresh',21),bean('old',RANDOM_MAX_AGE+1),bean('edge',RANDOM_MAX_AGE),
    bean('unknown',null),bean('empty',10,{remaining_grams:5})]
  assert.deepEqual(ids(randomPool(rows,DAY)).sort(),['edge','fresh','unknown'])
})

test('随机不重复抽同一支，只剩一支时允许重复',() => {
  const rows = [bean('a',10),bean('b',20)]
  assert.equal(pickRandom(rows,DAY,'a',() => 0).id,'b')
  assert.equal(pickRandom(rows,DAY,'b',() => 0).id,'a')
  assert.equal(pickRandom([rows[0]],DAY,'a',() => 0).id,'a')
  assert.equal(pickRandom([],DAY,null),null)
  assert.equal(pickRandom([bean('x',200)],DAY,null),null,'全部超龄时返回 null')
})

test('赏味期 60 天四档：余量、临期、最后一天、已过、豆龄未知',() => {
  assert.equal(SHELF_DAYS,60)
  assert.deepEqual(shelfBadge(bean('a',21),DAY),{tone:'fresh',label:'赏味期 · 余 39 天'})
  assert.deepEqual(shelfBadge(bean('b',50),DAY),{tone:'soon',label:'临期 · 余 10 天'})
  assert.deepEqual(shelfBadge(bean('c',60),DAY),{tone:'soon',label:'赏味期最后一天'})
  assert.deepEqual(shelfBadge(bean('d',70),DAY),{tone:'over',label:'已过赏味期 10 天'})
  assert.deepEqual(shelfBadge(bean('e',null),DAY),{tone:'unknown',label:'豆龄未知'})
})

test('豆龄未知时胶囊与余量条仍有值，卡片结构不缺块',() => {
  const b = bean('x',null,{total_grams:null})
  const shelf = shelfBadge(b,DAY), stock = stockBar(b)
  assert.equal(shelf.tone,'unknown','未知豆龄也要返回胶囊，不能为 null')
  assert.ok(shelf.label,'胶囊必须有文案')
  assert.equal(stock.label,'余 100 g','余量条文字始终存在')
  assert.equal(stock.known,false,'总克数未知不填进度')
  assert.equal(stock.percent,0,'未知比例必须留空而不是伪造')
  // 四档 tone 都在 wxss 里有对应样式，避免新增档位漏配色
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname,'../miniprogram/pages/menu/index.wxss'),'utf8')
  for (const tone of ['fresh','soon','over','unknown']) {
    assert.ok(css.includes('.badge.'+tone),'wxss 缺少 .badge.'+tone)
  }
})

test('余量条按总克数算比例，总克数未知时不伪造进度',() => {
  assert.deepEqual(stockBar({remaining_grams:70,total_grams:200}),{known:true,percent:35,label:'余 70 g'})
  assert.deepEqual(stockBar({remaining_grams:70,total_grams:null}),{known:false,percent:0,label:'余 70 g'})
  assert.deepEqual(stockBar({remaining_grams:70,total_grams:0}),{known:false,percent:0,label:'余 70 g'})
  assert.equal(stockBar({remaining_grams:250,total_grams:200}).percent,100,'超出总克数时封顶')
  assert.equal(stockBar({remaining_grams:0,total_grams:200}).percent,0)
})
