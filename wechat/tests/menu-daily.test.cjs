const {test} = require('node:test')
const assert = require('node:assert/strict')
const {byAge,ageBand,ageOptions,matchesBean,beanCard,stockBar,processOptions} = require('../miniprogram/lib/menu-daily')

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

test('点单默认单列展示全部在库豆，与豆库共用布局，口味推荐仍可单独进入',t=>{
  const {Page,wx}=global
  t.after(()=>{global.Page=Page;global.wx=wx})
  const cache=new Map()
  global.wx={getStorageSync:key=>cache.get(key),setStorageSync:(key,value)=>cache.set(key,value),setNavigationBarTitle:()=>{}}
  let current
  global.Page=spec=>{current={...spec,data:{...spec.data},setData(values){Object.assign(this.data,values)}}}
  require('../miniprogram/pages/menu/index')
  const page=current
  page.loadMenu=()=>{}
  page.setData({people:[{id:1,name:'模拟用户'}]})
  page.onLoad()
  page.onShow()
  page.snapshot={preferences:[],orders:[],beans:[
    ...['a','b','c','d','e'].map(id=>bean(id,10)),bean('used',12,{remaining_grams:0})]}
  page.renderMenu()
  assert.equal(page.data.scope,'all')
  assert.equal(page.data.listMode,true)
  assert.deepEqual(ids(page.data.cards),['a','b','c','d','e'])
  const tap=layout=>({currentTarget:{dataset:{layout}}})
  const card={currentTarget:{dataset:{id:'b'}}}
  page.toggleBeanDetails(card)
  assert.equal(page.data.expandedBeanId,'b')
  page.toggleBeanDetails(card)
  assert.equal(page.data.expandedBeanId,null)
  page.setData({query:'豆',processKey:'washed'})
  page.chooseLayout(tap('grid'))
  assert.equal(page.data.listMode,false)
  page.toggleBeanDetails(card)
  assert.equal(page.data.expandedBeanId,null)
  assert.equal(page.data.query,'豆')
  assert.equal(page.data.processKey,'washed')
  require('../miniprogram/pages/inventory/index')
  const inventory=current
  inventory.refresh=async()=>{}
  inventory.syncBeans=async()=>{}
  inventory.onShow()
  inventory.onHide()
  assert.equal(inventory.data.listMode,false)
  inventory.chooseLayout(tap('list'))
  page.onShow()
  assert.equal(page.data.listMode,true)
  page.onLoad({scope:'taste'})
  assert.equal(page.data.scope,'taste')
})

test('复合处理法按特殊筛选，仍可搜完整工艺和产区',()=>{
  const b = {process:'厌氧日晒',desktop_details:{region:'班莎'}}
  assert.ok(matchesBean(b,'班莎','special'))
  assert.ok(matchesBean(b,'日晒','all'))
  assert.equal(matchesBean(b,'','natural'),false)
})

test('其他筛出未匹配和未填写的处理法，保留原工艺名',()=>{
  assert.ok(processOptions.some(item=>item.key==='other' && item.label==='其他'))
  const b = {process:'湿刨',roaster:'山谷'}
  assert.ok(matchesBean(b,'山谷','other'))
  assert.equal(beanCard(b,DAY).method,'湿刨')
  assert.ok(matchesBean({},'','other'))
  for (const process of ['水洗','日晒','蜜处理','厌氧日晒']) {
    assert.equal(matchesBean({process},'','other'),false)
  }
})

test('豆卡和点单筛选在烘后第 8、46、60 天同步换档',() => {
  assert.deepEqual(ageOptions.map(item=>item.label),['不限','0–7 天','8–45 天','46–59 天','60 天及以上','豆龄未知'])
  assert.equal(ageBand(null),ageOptions[5])
  for (const [age,tone,index] of [[0,'yellow',1],[7,'yellow',1],[8,'green',2],[45,'green',2],
    [46,'orange',3],[59,'orange',3],[60,'ochre',4],[120,'ochre',4]]) {
    assert.equal(ageBand(age),ageOptions[index])
    assert.deepEqual(beanCard(bean('a',age),DAY).ageBadge,{tone,label:'烘后 '+age+' 天'})
  }
  for (const date of ['', '2026-02-30', dateFor(-1)]) {
    assert.deepEqual(beanCard({roast_date:date},DAY).ageBadge,{tone:'unknown',label:'豆龄未知'})
  }
})

test('豆龄未知时保留余量文字，各豆龄均有配色',() => {
  const {ageBadge,stock} = beanCard(bean('x',null,{total_grams:null}),DAY)
  assert.equal(ageBadge.tone,'unknown')
  assert.equal(stock.label,'余 100 g','余量条文字始终存在')
  assert.equal(stock.known,false,'总克数未知不填进度')
  assert.equal(stock.percent,0,'未知比例必须留空而不是伪造')
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname,'../miniprogram/components/bean-catalog/index.wxss'),'utf8')
  for (const tone of ['yellow','green','orange','ochre','unknown']) {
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
