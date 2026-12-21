const BrewFlow = require('../../lib/flow-series')
const colors = {water:'#657b66',cup:'#965e55',flow:'#94aaad'}
const isWeight = n => Number.isFinite(n) && n >= 0 && n <= 2000
const clock = t => Math.floor(t/60) + ':' + ('0' + t%60).slice(-2)

// The production monitor keeps the last reading of each signal in each second.
// Compute the derivative only when two consecutive buckets both have cup weight.
function series(samples) {
  const rows = []
  let lastWater = null, waterReset = false
  for (const sample of samples || []) {
    if (!sample || !Number.isFinite(sample.elapsedS) || sample.elapsedS < 0) continue
    const t = Math.floor(sample.elapsedS)
    let row = rows[rows.length-1]
    if (row && t < row.t) continue
    if (!row || t !== row.t) {
      row = {t,water:null,cup:null,stage:null}
      rows.push(row)
    }
    if (isWeight(sample.waterMl)) {
      if (lastWater !== null && sample.waterMl < lastWater) waterReset = true
      if (!waterReset) { lastWater = sample.waterMl; row.water = sample.waterMl }
    }
    if (isWeight(sample.cupG)) row.cup = sample.cupG
    if (Number.isInteger(sample.stage) && sample.stage > 0) row.stage = sample.stage
  }
  return rows
}

function summary(rows) {
  let end = null, firstCup = null, lastCup = null
  for (const row of rows) {
    if (row.water !== null || row.cup !== null) end = row.t
    if (row.cup === null) continue
    if (!firstCup) firstCup = row
    lastCup = row
  }
  const validRate = firstCup && lastCup.t > firstCup.t && lastCup.cup >= firstCup.cup
  return {
    duration:end === null ? '—' : clock(end),
    meanRate:validRate ? ((lastCup.cup-firstCup.cup)/(lastCup.t-firstCup.t)).toFixed(2) : '—'
  }
}

function draw(ctx,width,height,rows) {
  const left = 31, right = width-30, top = 33, bottom = height-23
  const chart = BrewFlow.prepare(rows.map(row => [row.t,row.water,row.cup]), rows[rows.length-1].t)
  const {gramsMax:grams, flowMax:high, flowMin:low, xmax:end} = chart
  const x = t => left+(right-left)*t/end
  const y = (v,min,max) => bottom-(bottom-top)*(v-min)/(max-min)
  ctx.clearRect(0,0,width,height)
  ctx.font = '10px sans-serif'
  ctx.lineWidth = 1
  function label(text,x,y,align = 'left') {
    ctx.fillStyle = '#655f55'
    ctx.textAlign = align
    ctx.fillText(String(text),x,y)
  }
  label('g',left-5,12,'right')
  label('g/s',right+4,12)
  for (const frac of [0,.5,1]) {
    const h = y(frac,0,1)
    ctx.beginPath(); ctx.moveTo(left,h); ctx.lineTo(right,h)
    ctx.strokeStyle = '#ded6c8'; ctx.stroke()
    label(grams*frac,left-4,h+3,'right')
    label(low+(high-low)*frac,right+4,h+3)
  }
  const step = Math.max(15,Math.ceil(end/5/15)*15)
  for (let sec = 0; sec <= end; sec += step) label(clock(sec),x(sec),height-6,'center')
  if (low < 0) {
    const zero = y(0,low,high)
    ctx.beginPath(); ctx.moveTo(left,zero); ctx.lineTo(right,zero)
    ctx.strokeStyle = '#a9c5d2'; ctx.stroke()
    if ([top,(top+bottom)/2,bottom].every(tick => Math.abs(zero-tick)>12)) label('0',right+4,zero+3)
  }
  ctx.fillStyle = colors.flow
  BrewFlow.drawBars(chart.points, x, v => y(v,low,high), (left,top,w,h) => ctx.fillRect(left,top,w,h))
  let stage = 0
  ctx.setLineDash([2,4])
  for (const row of rows) {
    if (row.stage > stage) {
      stage = row.stage
      ctx.beginPath(); ctx.moveTo(x(row.t),top); ctx.lineTo(x(row.t),bottom)
      ctx.strokeStyle = '#b8a994'; ctx.stroke()
      label('段'+stage,Math.min(x(row.t)+2,right-16),top-5)
    }
  }
  // 分段标记用点线，两条数据曲线都用实线，缺测仍然断开。
  ctx.setLineDash([])
  for (const field of ['water','cup']) {
    const valueY = v => y(v,0,grams)
    let prev = null
    ctx.lineWidth = 2
    ctx.strokeStyle = colors[field]
    ctx.fillStyle = colors[field]
    ctx.beginPath()
    const dots = []
    let length = 0
    for (const row of rows) {
      if (row[field] === null) continue
      if (prev && row.t === prev.t + 1) {
        length++
        ctx.lineTo(x(row.t),valueY(row[field]))
      } else {
        if (length === 1) dots.push(prev)
        length = 1
        ctx.moveTo(x(row.t),valueY(row[field]))
      }
      prev = row
    }
    ctx.stroke()
    if (prev) dots.push(prev)
    for (const point of dots) {
      ctx.beginPath(); ctx.arc(x(point.t),valueY(point[field]),1.8,0,2*Math.PI); ctx.fill()
    }
  }
}

Component({
  properties:{ samples:{type:Array,value:[]}, showSummary:{type:Boolean,value:false} },
  observers:{ 'samples.**, showSummary'(){ this.schedule() } },
  data:{hasData:false,drawError:'',duration:'—',meanRate:'—'},
  lifetimes:{
    ready(){ this.alive = true; this.schedule(); this.measure() },
    detached(){ this.alive = false; clearTimeout(this.timer); this.timer = null }
  },
  pageLifetimes:{resize(){ this.measure() },show(){ this.measure() }},
  methods:{
    measure() {
      if (!this.alive) return
      this.createSelectorQuery().select('#chart').fields({node:true,size:true}).exec(res => {
        if (!this.alive) return
        const box = res && res[0]
        if (!box || !box.node) { this.setData({drawError:'当前微信环境无法显示曲线'}); return }
        if (!box.width || !box.height) return
        const dpr = (wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync()).pixelRatio || 1
        this.canvas = box.node
        this.canvas.width = Math.round(box.width*dpr)
        this.canvas.height = Math.round(box.height*dpr)
        this.ctx = box.node.getContext('2d')
        this.ctx.scale(dpr,dpr)
        this.width = box.width; this.height = box.height
        if (this.data.drawError) this.setData({drawError:''})
        this.schedule()
      })
    },
    schedule() {
      if (!this.alive || this.timer != null) return
      this.timer = setTimeout(() => {
        this.timer = null
        if (!this.alive) return
        const rows = series(this.data.samples)
        const hasData = rows.some(r => r.water !== null || r.cup !== null)
        const patch = {}
        if (hasData !== this.data.hasData) patch.hasData = hasData
        if (this.data.showSummary) {
          const {duration,meanRate} = summary(rows)
          if (duration !== this.data.duration || meanRate !== this.data.meanRate) Object.assign(patch,{duration,meanRate})
        }
        if (Object.keys(patch).length) this.setData(patch)
        if (!this.ctx) return
        if (hasData) draw(this.ctx,this.width,this.height,rows)
        else this.ctx.clearRect(0,0,this.width,this.height)
      },100)
    }
  }
})
