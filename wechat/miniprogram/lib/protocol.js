// xBloom Studio frame layout shared with xbloom_bridge/protocol.py.
const SERVICE = '0000e0ff-3c17-d293-8e48-14fe2e4da212'
const WRITE = '0000ffe1-0000-1000-8000-00805f9b34fb'
const NOTIFY = '0000ffe2-0000-1000-8000-00805f9b34fb'
const states = {1:'idle',12:'no_water',15:'no_beans',16:'brewing',29:'loading',
  30:'awaiting_confirm',31:'armed',34:'starting',35:'brewing',36:'ready',
  37:'slots_saved',59:'brewing',65:'complete',67:'saving_slots'}
// These four-byte grinder reports have not been calibrated to panel settings.
const deviceReports = {
  8011: ['machine_awake', 0],
  40502: ['coffee_starting', 0],
  40505: ['grinder_gear_report', 4],
  40507: ['grinder_stopped', 0],
  40526: ['current_grinder_report', 4],
}

function crc(bytes) {
  let sum = 0
  for (const byte of bytes) {
    sum ^= byte
    for (let i = 0; i < 8; i++) sum = (sum >>> 1) ^ (sum & 1 ? 0x8408 : 0)
  }
  return sum
}

function command(code, payload = []) {
  const out = new Uint8Array(12 + payload.length)
  const view = new DataView(out.buffer)
  out.set([0x58,1,1])
  view.setUint16(3,code,true)
  view.setUint32(5,out.length,true)
  out[9] = 1
  out.set(payload,10)
  view.setUint16(out.length - 2,crc(out.subarray(0,-2)),true)
  return out.buffer
}

function fields(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !required.every(k => Object.prototype.hasOwnProperty.call(value,k)) ||
      !Object.keys(value).every(k => required.includes(k) || optional.includes(k))) {
    throw Error('配方字段不符合 xBloom 格式')
  }
}
function integer(value, min, max, name) {
  if (!Number.isInteger(value) || value < min || value > max) throw Error(name + '超出设备范围，须为 '+min+'–'+max+' 的整数')
  return value
}

function firmwareWater(ratio, dose) {
  return Math.trunc(Math.fround(Math.fround(ratio / 10) * dose))
}

function allowedBrewVolumes(dose) {
  const volumes = []
  for (let ratio = 1; ratio <= 255; ratio++) {
    const water = dose * ratio / 10
    if (Number.isInteger(water) && water <= 500 && firmwareWater(ratio,dose) === water) volumes.push(water)
  }
  return volumes
}

function frames(payload, mode = 'xbloom') {
  if (!['xbloom','grind_own'].includes(mode)) throw Error('该方式不支持机器启动')
  fields(payload,['cupType','doseGrams','recipe'],['bypassMl','bypassTempC'])
  if (payload.cupType !== 'xdripper') throw Error('设备配方需要 xdripper')
  const dose = integer(payload.doseGrams,5,18,'粉量')
  let bypass = 0, temp = 0
  if ('bypassMl' in payload || 'bypassTempC' in payload) {
    bypass = integer(payload.bypassMl,0,500,'旁通水')
    temp = integer(payload.bypassTempC,bypass ? 40 : 0,bypass ? 95 : 0,'旁通水温')
  }
  const r = payload.recipe
  fields(r,['grinderSize','rpm','grandWater','pours'])
  integer(r.grinderSize,1,80,'研磨度')
  integer(r.rpm,60,120,'转速')
  if (r.rpm % 10 !== 0) throw Error('转速需要为 10 的倍数')
  integer(r.grandWater,1,500,'过粉水')
  if (!Array.isArray(r.pours) || !r.pours.length || r.pours.length > 9) throw Error('需要 1 至 9 段注水')
  const stages = []
  let total = 0
  r.pours.forEach((p,index) => {
    fields(p,['volume','temperature','flowRate','pattern','pausing','vibBefore','vibAfter'])
    let ml = integer(p.volume,1,500,'段水量')
    total += ml
    if (![20,98].includes(p.temperature)) integer(p.temperature,40,95,'段水温')
    integer(p.pattern,0,2,'轨迹')
    integer(p.pausing,0,59,'停顿')
    if (![3,3.1,3.2,3.3,3.4,3.5].includes(p.flowRate)) throw Error('流速无效')
    if (typeof p.vibBefore !== 'boolean' || typeof p.vibAfter !== 'boolean') throw Error('振动开关无效')
    const vibration = Number(p.vibBefore) + 2 * Number(p.vibAfter)
    while (ml > 127) {
      stages.push(127,p.temperature,p.pattern,vibration)
      ml -= 127
    }
    stages.push(ml,p.temperature,p.pattern,vibration,(-p.pausing) & 255,0,index ? 0 : r.rpm,Math.round(p.flowRate * 10))
  })
  if (total !== r.grandWater || total + bypass > 500) throw Error('注水总量与段水量不符或超过 500 ml')
  const ratio = integer(total * 10 / dose,1,255,'精确粉水比')
  if (firmwareWater(ratio,dose) !== total) throw Error('固件无法精确执行该水量')
  const settings = new DataView(new ArrayBuffer(12))
  settings.setFloat32(0,bypass,true)
  settings.setFloat32(4,temp,true)
  settings.setInt32(8,dose,true)
  const cup = new DataView(new ArrayBuffer(8))
  cup.setFloat32(0,110,true)
  cup.setFloat32(4,90,true)
  const own = mode === 'grind_own'
  return [command(8102,new Uint8Array(settings.buffer)),command(8104,new Uint8Array(cup.buffer)),
    command(own ? 8004 : 8001,[stages.length,...stages,own ? 0xfe : r.grinderSize,ratio])]
}

function rinsePayload(ml) {
  integer(ml,1,500,'润纸水量')
  for (let dose = 5; dose <= 18; dose++) {
    const ratio = ml * 10 / dose
    if (!Number.isInteger(ratio) || ratio > 255 || Math.trunc(Math.fround(Math.fround(ratio / 10)*dose)) !== ml) continue
    return {cupType:'xdripper',doseGrams:dose,recipe:{grinderSize:1,rpm:60,grandWater:ml,
      pours:[{volume:ml,temperature:92,flowRate:3,pattern:2,pausing:0,vibBefore:false,vibAfter:false}]}}
  }
  throw Error('该润纸水量无法精确编码，建议 50 ml')
}

function hex(bytes) {
  return Array.from(bytes, b => ('0' + b.toString(16)).slice(-2)).join('')
}

function decode(bytes) {
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  const code = view.getUint16(3,true)
  const data = bytes.slice(10,-2)
  const ev = {kind:'unknown',code,rawHex:hex(bytes)}
  if (bytes[9] !== 0xc1) return ev
  const report = deviceReports[code]
  if (report) return data.length === report[1] ? {...ev,kind:report[0]} : ev
  if (bytes[3] === 0x57 && data.length) {
    return {...ev,kind:'state',state:states[data[0]] || 'unknown_' + data[0]}
  }
  if (bytes[3] === 0x49 && data.length >= 29) {
    const firmware = String.fromCharCode(...data.slice(19,29)).replace(/\0/g,'').trim()
    const waterOk = data.length >= 37 && data[36] === 0 && [0,1].includes(data[33]) ? !!data[33] : null
    const grind = data.length >= 38 ? data[37] - 30 : null
    return {...ev,kind:'info',firmware,waterOk,grindReported:grind >= 1 && grind <= 80 ? grind : null}
  }
  if ((code === 40523 || bytes[3] === 0x15) && data.length >= 4) {
    const water = code === 40523
    const number = view.getFloat32(10,true) * (water ? 0.001 : 1)
    if (Number.isFinite(number) && number >= 0 && number <= 2000) {
      return {...ev,kind:'sample',[water ? 'waterMl' : 'cupG']:number}
    }
  }
  if (code === 40510 && data.length === 4) return {...ev,kind:'pour',stage:view.getUint32(10,true)+1}
  if (code === 40506) return {...ev,kind:'grinding'}
  if (code === 40511 || code === 40519) return {...ev,kind:'stop_report'}
  if (code === 40512) return {...ev,kind:'program_end'}
  if (code === 40522 && data.length === 4) {
    const level = view.getUint32(10,true)
    if (level === 0 || level === 1) return {...ev,kind:'water_level',waterOk:level === 1}
  }
  return {...ev,emptyReply:data.length === 0}
}

// Recover the next valid CRC frame, including fragmented and coalesced notifications.
function receiver() {
  let pending = []
  return buffer => {
    pending = pending.concat(Array.from(new Uint8Array(buffer)))
    const result = []
    let i = 0, partial = -1
    while (i + 2 < pending.length) {
      if (pending[i] !== 0x58 || pending[i+1] !== 2 || pending[i+2] !== 7) { i++; continue }
      if (pending.length - i < 9) { if (partial < 0) partial = i; break }
      const n = pending[i+5] + 256 * pending[i+6] + 65536 * pending[i+7] + 16777216 * pending[i+8]
      if (n < 12 || n > 4096) { i++; continue }
      if (i + n > pending.length) { if (partial < 0) partial = i; i++; continue }
      const data = Uint8Array.from(pending.slice(i,i+n))
      if (crc(data.subarray(0,-2)) !== data[n-2] + 256 * data[n-1]) { i++; continue }
      result.push(decode(data))
      partial = -1
      i += n
    }
    pending = pending.slice(partial >= 0 ? partial : i)
    return result
  }
}
module.exports = {SERVICE,WRITE,NOTIFY,command,frames,allowedBrewVolumes,rinsePayload,receiver,hex}
