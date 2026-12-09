const {frames,allowedBrewVolumes} = require('./protocol')

function allocation(weights, total) {
  const sum = weights.reduce((a,b)=>a+b,0)
  const exact = weights.map(w=>w*total/sum)
  const parts = exact.map(v=>Math.max(1,Math.floor(v)))
  let left = total-parts.reduce((a,b)=>a+b,0)
  // Give each remaining ml to the largest shortfall (stable on ties).
  while (left !== 0) {
    const step = Math.sign(left)
    let best = -1
    for (let i=0;i<parts.length;i++) {
      if (step<0 && parts[i]===1) continue
      if (best<0 || step*(exact[i]-parts[i])>step*(exact[best]-parts[best])) best=i
    }
    if (best<0) throw Error('粉量不足以保留原配方的段数。')
    parts[best]+=step
    left-=step
  }
  return parts
}

function executableWater(dose,ratio) {
  const target = dose * ratio
  return allowedBrewVolumes(dose).reduce((best,w)=>Math.abs(w-target)<Math.abs(best-target)?w:best)
}

function resize(payload,dose,ratio,bypass) {
  const copy = JSON.parse(JSON.stringify(payload))
  const water = executableWater(dose,ratio)
  const volumes = allocation(copy.recipe.pours.map(p=>p.volume),water)
  copy.doseGrams = dose
  copy.recipe.grandWater = water
  copy.recipe.pours.forEach((p,i)=>{p.volume=volumes[i]})
  if (bypass) {
    copy.bypassMl=bypass
    copy.bypassTempC=92
  } else {
    delete copy.bypassMl
    delete copy.bypassTempC
  }
  return copy
}

function startingPayload(bean,dose,water,rpm=90,skeleton='①',aged=false) {
  const washed = /水洗|washed/i.test(bean.process||'')
  const natural = !washed && /日晒|natural/i.test(bean.process||'')
  const dark = bean.ag_color != null && bean.ag_estimated === false && Number(bean.ag_color)<75
  let weights=[45,65,65,65], temps=dark?[90,88,87,85]:[93,92,92,90]
  let pauses=natural?[12,12,10,0]:[12,16,12,0]
  let grind=dark?55:washed?50:/蜜|honey/i.test(bean.process||'')?51:52
  if (skeleton==='③') {
    weights=[50,50,50,50,40]; temps=[93,92,92,92,90]; pauses=[14,18,15,13,0]; grind+=1
  } else if (skeleton==='②') {
    temps=[93,93,88,88]; pauses=[12,16,12,0]
  } else if (skeleton==='⑤') {
    weights=[3*dose,(water-3*dose)/2,(water-3*dose)/2]; temps=[91,91,90]; pauses=[45,12,0]; grind+=2
  } else if (skeleton==='⑥') {
    weights=[1,1,1]; temps=[92,92,91]; pauses=[25,12,0]; grind-=8
  } else if (skeleton==='⑦') {
    weights=[40,70,65,65]; temps=[90,88,87,85]; grind=55
  } else if (skeleton==='④') {
    weights=[40,70,65,65]; temps=[95,95,94,94]; pauses=[12,12,10,0]; grind+=3
  } else if (aged) {
    weights=[30,55,55,55]; pauses=natural?[15,10,8,0]:[15,14,10,0]
  }
  const volumes=allocation(weights,water)
  return {cupType:'xdripper',doseGrams:dose,recipe:{grinderSize:grind,rpm,grandWater:water,
    pours:volumes.map((volume,i)=>({volume,temperature:temps[i],flowRate:i?3.5:3,pattern:i===volumes.length-1?1:2,
      pausing:pauses[i],vibBefore:false,vibAfter:false}))}}
}

function adjustOne(payload,decision,mode) {
  const {axis,delta} = decision
  const r=payload.recipe, tail=r.pours[r.pours.length-1]
  if (['grind','rpm'].includes(axis) && mode!=='xbloom') {
    return '请在自己的磨豆机'+(axis==='grind' ? delta<0?'略调细':'略调粗' : '调整转速')+'，本杯冲煮参数沿用原方。'
  }
  const atLimit='原配方已经到达这项调整的设备边界，本杯保留原参数，供审核。'
  if (axis==='grind' || axis==='rpm') {
    const key=axis==='grind'?'grinderSize':'rpm'
    const value=Math.max(axis==='grind'?1:60,Math.min(axis==='grind'?80:120,r[key]+delta))
    if (value===r[key]) return atLimit
    r[key]=value
  } else if (axis==='temperature' || axis==='tail_temperature') {
    const pours=axis==='temperature'?r.pours:[tail]
    // A coordinated shift preserves the temperature curve, including dedicated 20/98 °C settings.
    const step=[delta,Math.sign(delta)].find(n=>pours.every(p=>{
      const t=p.temperature+n
      return t===20 || t===98 || (t>=40 && t<=95)
    }))
    if (step===undefined) return atLimit
    pours.forEach(p=>{p.temperature+=step})
  } else if (axis==='tail_flow') {
    const rate=Math.max(3,Math.min(3.5,Number((tail.flowRate+delta).toFixed(1))))
    if (rate===tail.flowRate) return atLimit
    tail.flowRate=rate
  } else if (axis==='agitation') {
    if (!r.pours.some(p=>p.vibBefore || p.vibAfter)) return '原方各段振动均已关闭。本杯保留原参数，请核对粉床扰动。'
    r.pours.forEach(p=>{p.vibBefore=false;p.vibAfter=false})
  }
  else if (axis==='distribution' && r.pours.length>1) {
    const amount = Math.min(delta,tail.volume-1)
    if (!amount) return atLimit
    r.pours[0].volume+=amount
    tail.volume-=amount
  } else if (axis==='pause' && r.pours.length>1) r.pours[r.pours.length-2].pausing+=delta
  frames(payload)
}

// The object returned by JSON.parse can have a different property order from our example.
function sameProgram(a,b) {
  return a.doseGrams===b.doseGrams && (a.bypassMl||0)===(b.bypassMl||0) &&
    ['rpm','grinderSize','grandWater'].every(k=>a.recipe[k]===b.recipe[k]) &&
    a.recipe.pours.length===b.recipe.pours.length &&
    a.recipe.pours.every((p,i)=>Object.keys(p).every(k=>p[k]===b.recipe.pours[i][k]))
}

module.exports={startingPayload,resize,executableWater,adjustOne,sameProgram}
