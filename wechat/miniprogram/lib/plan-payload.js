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
  const method=require('./skeleton-selection').methodOf(bean)
  const washed = method==='水洗'
  const natural = method==='日晒'
  const dark = bean.ag_color != null && bean.ag_estimated === false && Number(bean.ag_color)<75
  let weights=[45,65,65,65], temps=dark?[90,88,87,85]:[93,92,92,90]
  let pauses=natural?[12,12,10,0]:[12,16,12,0]
  let grind=dark?55:washed?50:/蜜|honey/i.test(bean.process||'')?51:52
  if (skeleton==='③') {
    weights=[50,50,50,50,40]; temps=[93,92,92,92,90]; pauses=[14,18,15,13,0]; grind+=1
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
  // Offline starting point only. Scale contact relative to the current programme.
  if (washed && skeleton==='①' && !aged && bean.ag_estimated===false && bean.ag_color>=90 && bean.ag_color<95 &&
      !/堵塞|滞流|尾涩/.test(bean.brew_notes||'')) {
    // Use the comparable mid-pour rest as a scale. Less headroom at higher doses.
    const headroom=pauses[1]*Math.min(1,15/dose)
    const extra=Math.round(headroom*(bean.ag_color-90)/5)
    const middle=Math.round(extra/2)
    pauses[1]+=middle
    pauses[2]+=extra-middle
  }
  const volumes=allocation(weights,water)
  return {cupType:'xdripper',doseGrams:dose,recipe:{grinderSize:grind,rpm,grandWater:water,
    pours:volumes.map((volume,i)=>({volume,temperature:temps[i],flowRate:i?3.5:3,pattern:i===volumes.length-1?1:2,
      pausing:pauses[i],vibBefore:false,vibAfter:false}))}}
}

function adjustOne(payload,decision,mode) {
  const {axis,delta} = decision
  const r=payload.recipe
  if (['grind','rpm'].includes(axis) && mode!=='xbloom') {
    return '请在自己的磨豆机'+(axis==='grind' ? delta<0?'略调细':'略调粗' : '调整转速')+'，本杯冲煮参数沿用原方。'
  }
  const atLimit='原配方已经到达这项调整的设备边界，本杯保留原参数，供审核。'
  if (axis==='grind' || axis==='rpm') {
    const key=axis==='grind'?'grinderSize':'rpm'
    const value=Math.max(axis==='grind'?1:60,Math.min(axis==='grind'?80:120,r[key]+delta))
    if (value===r[key]) return atLimit
    r[key]=value
  } else if (axis==='tail_temperature' || axis==='temperature') {
    const stages=axis==='temperature'?r.pours:r.pours.slice(2)
    const shift=stages.map(p=>{
      const t=p.temperature
      if (t===20) return t
      const strength=decision.severity==='pronounced'?1:0.75
      const step=axis==='tail_temperature' && delta<0 ? Math.max(1,Math.round((t-75)*strength/3)) :
        axis==='temperature' && delta<0 ? Math.max(1,Math.round((t-80)*strength/4)) : 1
      return Math.max(40,Math.min(95,t+delta*step))
    })
    if (stages.some((p,i)=>(shift[i]-p.temperature)*delta<=0)) return atLimit
    stages.forEach((p,i)=>{p.temperature=shift[i]})
  } else if (axis==='finish_temperature') {
    const tail=r.pours.slice(-2)
    const available=tail.filter(p=>p.temperature>40 && p.temperature<=95)
    if (!available.length) return atLimit
    available.forEach(p=>{p.temperature=Math.min(95,p.temperature-1)})
  } else if (axis==='mid_pause') {
    const candidates=r.pours.slice(1,-1).filter((p,i)=>decision.stage==null || decision.stage===i+1)
    let changed=false
    for (const p of candidates) {
      if (delta<0 && !p.pausing || delta>0 && p.pausing===59) continue
      const step=Math.max(1,delta<0 ? Math.max(1,Math.round(p.pausing*0.15)) : Math.ceil(p.pausing*0.2))
      p.pausing=Math.max(0,Math.min(59,p.pausing+delta*step))
      changed=true
    }
    if (!changed) return atLimit
  } else if (axis==='pause') {
    const p=r.pours.slice(0,-1).find((p,i)=>i>0 && p.pausing+delta>=0 && p.pausing+delta<=59)
    if (!p) return atLimit
    p.pausing+=delta
  }
  frames(payload)
}

// Compare against the actual baseline. The planner chooses the size of one directed change.
function followsDirection(payload,base,route) {
  const copy=JSON.parse(JSON.stringify(payload))
  if (copy.recipe.pours.length!==base.recipe.pours.length) return false
  const adjustments=route.axis==='water'?[route.companion]:[route,route.companion].filter(Boolean)
  for (const {axis,delta,stage} of adjustments) {
    let changes=0
    function restore(obj,original,key,max=Infinity) {
      const change=obj[key]-original[key]
      if (!change) return true
      if (change*delta<=0 || Math.abs(change)>max) return false
      changes++
      obj[key]=original[key]
      return true
    }
    if (axis==='grind' && !restore(copy.recipe,base.recipe,'grinderSize')) return false
    const last=copy.recipe.pours.length-1
    for (const [i,p] of copy.recipe.pours.entries()) {
      const orig=base.recipe.pours[i]
      const eligiblePause=axis==='pause' && i<last || axis==='mid_pause' && i>0 && i<last && (stage==null || stage===i)
      if (eligiblePause && !restore(p,orig,'pausing')) return false
      const eligibleTemp=axis==='temperature' || axis==='tail_temperature' && i>=last-1 ||
        axis==='finish_temperature' && i>=last-1
      if (eligibleTemp && !restore(p,orig,'temperature',axis==='finish_temperature'?2:Infinity)) return false
    }
    if (!changes || axis==='tail_temperature' && changes!==2) return false
  }
  return sameProgram(copy,base)
}

function sameProgram(a,b) {
  return a.cupType===b.cupType && a.bypassTempC===b.bypassTempC && a.doseGrams===b.doseGrams && (a.bypassMl||0)===(b.bypassMl||0) &&
    ['rpm','grinderSize','grandWater'].every(k=>a.recipe[k]===b.recipe[k]) &&
    a.recipe.pours.length===b.recipe.pours.length &&
    a.recipe.pours.every((p,i)=>Object.keys(p).every(k=>p[k]===b.recipe.pours[i][k]))
}

module.exports={startingPayload,resize,executableWater,adjustOne,sameProgram,followsDirection}
