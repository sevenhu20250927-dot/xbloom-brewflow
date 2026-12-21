// Single foreground xBloom session. Each physical command is written at most once.
const p = require('./protocol')
const delay = ms => new Promise(resolve => setTimeout(resolve,ms))
let session = null
let scanning = false
let closing = false
const rememberedKey = 'xbloom-last-machine-v1'

function rememberedDevice() {
  const device = wx.getStorageSync(rememberedKey)
  return typeof device?.deviceId === 'string' && device.deviceId ? device : null
}
function rememberDevice({deviceId,name}) {
  wx.setStorageSync(rememberedKey,{deviceId,name:name || 'xBloom'})
}
function forgetDevice() { wx.removeStorageSync(rememberedKey) }

function call(method, options = {}) {
  return new Promise((resolve,reject) => {
    // A phone can drop a BLE callback. A write deadline must never replay the command.
    const timer = setTimeout(() => reject(Error(method + ' 未返回回执，请核对设备')),20000)
    const done = fn => value => { clearTimeout(timer); fn(value) }
    try {
      wx[method]({...options,success:done(resolve),
        fail:done(e => reject(Error(method + '：' + (e.errMsg || e.errCode || '调用失败'))))})
    } catch (err) { clearTimeout(timer); reject(err) }
  })
}
async function openAdapter() {
  try { await call('openBluetoothAdapter') }
  catch (err) {
    if (!/already opened/i.test(err.message)) throw err
    const state = await call('getBluetoothAdapterState')
    if (!state.available) throw Error('蓝牙当前不可用，请检查系统蓝牙及微信的蓝牙权限。')
  }
}
function assertLive(s) {
  if (s !== session || s.closed) throw Error('蓝牙已断开，请重新连接并核对机器')
}
function emit(s,type,values) { s.onEvent({type,...values,at:Date.now()}) }
function status(s,value,message,extra = {}) { emit(s,'status',{status:value,message,...extra}) }
const lowWaterMessage = '水箱缺水，请补水。'
const refilledMessage = '水位已恢复，正在等待机器回到空闲。'
const reportLabels = {
  machine_awake: '机器已唤醒',
  coffee_starting: '机器已开始执行程序，等待注水',
  grinder_gear_report: '收到研磨档位回报',
  current_grinder_report: '收到当前研磨档位回报',
  grinding: '机器正在研磨',
  grinder_stopped: '研磨已停止',
  stop_report: '收到停止回报，等待程序结束信号',
}

async function scan() {
  if (scanning || closing || session) throw Error('请先结束当前蓝牙会话')
  scanning = true
  let discovering = false
  const devices = new Map()
  const observe = event => (event.devices || []).forEach(d => {
    const name = d.localName || d.name || ''
    if (/xbloom/i.test(name) || (d.advertisServiceUUIDs || []).some(u => u.toLowerCase() === p.SERVICE)) {
      devices.set(d.deviceId,{deviceId:d.deviceId,name:name || 'xBloom Studio',RSSI:d.RSSI})
    }
  })
  try {
    await openAdapter()
    wx.onBluetoothDeviceFound(observe)
    await call('startBluetoothDevicesDiscovery',{allowDuplicatesKey:false})
    discovering = true
    await delay(4000)
    observe(await call('getBluetoothDevices'))
    return Array.from(devices.values()).sort((a,b) => b.RSSI - a.RSSI)
  } finally {
    if (discovering) await call('stopBluetoothDevicesDiscovery').catch(() => {})
    wx.offBluetoothDeviceFound(observe)
    scanning = false
  }
}

function finish(s,reason,confirmed) {
  const run = s.run
  if (!run || run.ended) return
  run.ended = true
  clearInterval(run.timer)
  if (run.rinse && confirmed) confirmed = run.waterGain >= run.target * 0.90
  run.confirmed = confirmed
  run.reason = reason
  s.armed = false
  const state = confirmed ? (run.rinse ? 'rinse_done' : 'ended') : 'unconfirmed'
  const message = confirmed ? (run.rinse ? '已观察到放水及设备停止，请倒掉润纸水。' : '机器已结束本次程序，曲线已封存。')
    : s.fault || s.waterBlock || '本次操作结果未确认，请查看机器；不会自动重试。'
  if (!s.closed) status(s,state,message,{reason,waterGain:run.waterGain,lowWater:!!run.lowWater})
  if (run.ondone) run.ondone()
}
function closeSession(s,message) {
  if (s.closed) return
  finish(s,'disconnected',false)
  s.closed = true
  if (s.wait) s.wait.fail(Error(message))
  wx.offBLECharacteristicValueChange(s.onValue)
  wx.offBLEConnectionStateChange(s.onConnection)
  emit(s,'disconnected',{message})
  if (session === s) session = null
}
function observeWater(s,e) {
  // A low tank reading can precede more pours and a normal program end.
  // Keep observing this cup, including the operator's ability to stop it.
  const run = s.run
  if (run && !run.ended && !run.rinse && e.state !== 'no_water' && typeof e.waterOk === 'boolean') {
    const low = !e.waterOk
    if (low !== !!run.lowWater) {
      run.lowWater = low
      emit(s,'diagnostic',{status:low ? 'water_low' : 'water_recovered',
        message:low ? '水箱水位偏低' : '水箱水位已恢复',code:e.code,rawHex:e.rawHex})
    }
    return
  }
  if (e.state === 'no_water' || e.waterOk === false) {
    s.lastLow = s.seq
    s.armed = false
    s.waterBlock = lowWaterMessage
    status(s,'no_water',lowWaterMessage,{code:e.code,rawHex:e.rawHex})
    if (s.ready && s.wait) s.wait.fail(Error(lowWaterMessage))
    finish(s,'no_water',false)
    return
  }
  if (!s.waterBlock) return
  if (e.waterOk === true && s.waterBlock !== refilledMessage) {
    s.waterBlock = refilledMessage
    status(s,'water_refilled',refilledMessage,{code:e.code,rawHex:e.rawHex})
  }
  if (s.waterBlock === refilledMessage && s.state === 'idle' && s.lastIdle > s.lastLow) {
    s.waterBlock = ''
    status(s,'water_ready','水位已恢复，机器已空闲。',{code:e.code,rawHex:e.rawHex})
  }
}
function observe(s,e) {
  s.seq++
  if (e.kind === 'unknown' && e.emptyReply && s.sentCodes.has(e.code)) return
  const now = Date.now()
  if (e.kind === 'state') {
    s.state = e.state
    if (e.state === 'idle') s.lastIdle = s.seq
    emit(s,'state',{state:e.state,code:e.code})
  }
  observeWater(s,e)
  if (e.state === 'no_beans') {
    const fault = '机器报缺豆，请检查豆仓。'
    emit(s,'error',{status:'no_beans',message:fault,code:e.code,rawHex:e.rawHex})
    s.armed = false
    s.fault = fault
    if (s.wait) s.wait.fail(Error(fault))
    finish(s,'no_beans',false)
  }
  // Keep transition evidence that can arrive before the OS write callback returns.
  if (e.kind !== 'sample' && e.kind !== 'unknown') {
    s.history.push({seq:s.seq,e})
    if (s.history.length > 128) s.history.shift()
  }
  if (s.wait && s.wait.match(e)) s.wait.ok(e)
  const run = s.run
  if (reportLabels[e.kind]) {
    const values = {code:e.code,rawHex:e.rawHex,status:e.kind,message:reportLabels[e.kind]}
    const progress = run && !run.ended && !run.origin &&
      (e.kind === 'grinding' || e.kind === 'grinder_stopped' || e.kind === 'coffee_starting')
    emit(s,progress ? 'status' : 'diagnostic',values)
  }
  if (run && !run.ended) {
    if (e.kind === 'state' && e.state !== run.state) {
      run.state = e.state
      run.updated = now
    }
    if (e.kind === 'grinding' && !run.grinding) { run.grinding = true; run.planned = now + 30000 }
    if (e.kind === 'pour' && e.stage > run.stage && e.stage <= run.pours.length) {
      run.origin = run.origin || now
      run.stage = e.stage
      run.updated = now
      const part = run.pours[e.stage-1]
      run.planned = now + 1000*(part.volume/part.flowRate + part.pausing)
      status(s,'pouring','正在第 ' + e.stage + ' 段注水',{stage:e.stage,code:e.code})
    }
    if (e.kind === 'sample') {
      run.read = now
      if (run.origin) {
        if ('waterMl' in e) {
          if (run.waterFirst === null) run.waterFirst = e.waterMl
          if (e.waterMl < run.waterFirst) run.waterFirst = e.waterMl
          run.waterGain = Math.max(run.waterGain,e.waterMl-run.waterFirst)
        }
        const field = 'cupG' in e ? 'cupG' : 'waterMl'
        const value = Math.round(e[field]*10)/10
        const previous = run.previousCup
        const jump = field === 'cupG' && previous && now-previous.time <= 2000 && e.cupG-previous.value > 8
        if (field === 'cupG') run.previousCup = {time:now,value:e.cupG}
        if (!jump && value > run.high[field]) { run.high[field] = value; run.updated = now }
        emit(s,'sample',{[field]:value,elapsedS:(now-run.origin)/1000,stage:run.stage})
      }
    }
    if (run.origin && !run.cancelling && (e.kind === 'program_end' || e.state === 'idle')) {
      finish(s,e.kind === 'program_end' ? 'program_end' : 'machine_idle',true)
    }
  }
  if ('waterMl' in e) { s.water = e.waterMl; s.waterAt = now }
  if (e.kind === 'unknown') {
    s.lastUnknown = {seq:s.seq,code:e.code}
    emit(s,'diagnostic',
      {status:'unknown',message:'未解释的设备回复',code:e.code,rawHex:e.rawHex})
  }
}

function waitFor(s,since,match,expected,ms = 10000) {
  assertLive(s)
  if (s.fault || (s.ready && s.waterBlock)) throw Error(s.fault || s.waterBlock)
  const seen = s.history.find(row => row.seq > since && match(row.e))
  if (seen) return Promise.resolve(seen.e)
  return new Promise((resolve,reject) => {
    const done = fn => v => { clearTimeout(timer); s.wait = null; fn(v) }
    const timer = setTimeout(() => {
      const detail = s.lastUnknown && s.lastUnknown.seq > since ? '（设备另有回包 '+s.lastUnknown.code+'）' : ''
      s.wait.fail(Error('未收到'+expected+detail+'，请核对机器面板。'))
    },ms)
    s.wait = {match,ok:done(resolve),fail:done(reject)}
  })
}
function ensureSize(s,frames) {
  const largest = Math.max(...frames.map(f=>f.byteLength))
  if (largest > s.maxWrite) throw Error('当前蓝牙数据长度不足以写入完整配方（需要 '+largest+' 字节，可用 '+s.maxWrite+' 字节）')
}
async function send(s,value) {
  assertLive(s)
  if (s.fault || (s.ready && s.waterBlock)) throw Error(s.fault || s.waterBlock)
  ensureSize(s,[value])
  try {
    s.sentCodes.add(new DataView(value).getUint16(3,true))
    await call('writeBLECharacteristicValue',{deviceId:s.id,serviceId:s.service,
      characteristicId:s.write,value,writeType:'writeNoResponse'})
    assertLive(s)
  } catch (err) {
    s.armed = false
    s.uncertain = true
    throw Error('写入结果未确认，请查看机器并重新连接：'+err.message)
  }
}

async function connect(deviceId,onEvent = () => {}) {
  if (!deviceId || session || scanning || closing) throw Error('当前无法建立新的蓝牙会话')
  const s = {id:deviceId,onEvent,seq:0,history:[],sentCodes:new Set(),maxWrite:20,closed:false,busy:true,armed:false,ready:false}
  session = s
  const decode = p.receiver()
  s.onValue = event => {
    if (s !== session || event.deviceId !== s.id || String(event.characteristicId).toLowerCase() !== p.NOTIFY ||
        String(event.serviceId).toLowerCase() !== p.SERVICE) return
    // 分包按最后一个通知到达的时刻记录。同一通知中的结束帧须先入档，再触发结算。
    const at = Date.now()
    for (const e of decode(event.value)) {
      // 0x49 的载荷包含序列号。短帧或异常标记可能被解为 unknown，诊断事件也须去掉原文。
      if (e.kind === 'info' || (e.code & 0xff) === 0x49) {
        observe(s,{...e,rawHex:undefined})
        continue
      }
      const run = s.run
      if (run?.onPacket && !run.ended && e.rawHex) run.onPacket({at,code:e.code,rawHex:e.rawHex})
      observe(s,e)
    }
  }
  s.onConnection = event => {
    if (event.deviceId === s.id && !event.connected) closeSession(s,'连接已断开，请核对面板。')
  }
  try {
    await openAdapter()
    assertLive(s)
    wx.onBLEConnectionStateChange(s.onConnection)
    wx.onBLECharacteristicValueChange(s.onValue)
    await call('createBLEConnection',{deviceId,timeout:15000})
    assertLive(s)
    const services = await call('getBLEDeviceServices',{deviceId})
    const service = services.services.find(x => x.uuid.toLowerCase() === p.SERVICE)
    if (!service) throw Error('设备未提供 xBloom 服务')
    s.service = service.uuid
    const {characteristics} = await call('getBLEDeviceCharacteristics',{deviceId,serviceId:s.service})
    const writer = characteristics.find(x => x.uuid.toLowerCase() === p.WRITE)
    const notify = characteristics.find(x => x.uuid.toLowerCase() === p.NOTIFY)
    if (!writer || !notify || !notify.properties.notify) throw Error('设备缺少写入或状态通知通道')
    s.write = writer.uuid
    await call('notifyBLECharacteristicValueChange',{deviceId,serviceId:s.service,characteristicId:notify.uuid,state:true})
    if (wx.setBLEMTU) await call('setBLEMTU',{deviceId,mtu:128}).catch(() => {})
    if (wx.getBLEMTU) {
      const r = await call('getBLEMTU',{deviceId,writeType:'writeNoResponse'}).catch(() => ({}))
      if (Number.isInteger(r.mtu) && r.mtu >= 23) s.maxWrite = r.mtu - 3
    }
    status(s,'handshaking','蓝牙已连接，正在等待机器握手。')
    await delay(2000)
    const since = s.seq
    await send(s,p.command(8100,[185,0,0,0,1,0,0,0]))
    const info = await waitFor(s,since,e => e.kind === 'info','机器握手回复',8000)
    s.ready = true
    status(s,'connected','机器已回复握手',{firmware:info.firmware,waterOk:info.waterOk,maxWrite:s.maxWrite})
    return info
  } catch (err) {
    try { await call('closeBLEConnection',{deviceId}) } catch (_) {}
    closeSession(s,err.message)
    throw err
  } finally { s.busy = false }
}

async function exclusive(fn) {
  const s = session
  if (!s || !s.ready || s.busy || s.closed) throw Error('设备未就绪或正在处理另一项操作')
  if (s.uncertain || s.fault || s.waterBlock) throw Error(s.fault || s.waterBlock || '机器状态未确认，请查看设备后重新连接')
  s.busy = true
  try { return await fn(s) } finally { s.busy = false }
}
async function stage(s,payload,mode,rinse = false) {
  const lowAtStart = s.lastLow
  const packets = p.frames(payload,mode)
  ensureSize(s,packets)
  if (s.armed || (s.run && !(s.run.ended && s.run.confirmed && s.run.rinse))) throw Error('本会话已有操作，请核对结果后重新连接')
  if (s.run?.rinse && s.state !== 'idle') {
    status(s,'waiting_idle','润纸已结束，正在等机器回到空闲。')
    await waitFor(s,s.seq,e => e.state === 'idle','机器空闲回报')
  } else if (!s.state || s.state === 'loading') await waitFor(s,s.seq,e => e.kind === 'state' && e.state !== 'loading','机器当前状态')
  if (s.state !== 'idle') throw Error('机器尚未回到空闲，请查看面板')
  let since
  try {
    for (const packet of packets) {
      if (s.lastLow !== lowAtStart) throw Error('装载期间机器报缺水，请核对后重新连接。')
      since = s.seq
      await send(s,packet)
      await delay(400)
    }
    await waitFor(s,since,e => e.state === 'armed','配方装载就绪回报')
    if (s.lastLow !== lowAtStart) throw Error('装载期间机器报缺水，请核对后重新连接。')
    if (s.state !== 'armed') throw Error('机器已离开装载就绪状态')
  } catch (err) {
    s.uncertain = true
    if (!s.closed && !s.fault) emit(s,'error',{message:'配方装载状态未确认，请查看面板后重新连接。'})
    throw err
  }
  s.armed = true
  s.pours = payload.recipe.pours.map(pour => ({...pour}))
  s.isRinse = rinse
  s.run = null
  status(s,'armed',rinse ? '润纸配方已装载' : '配方已装载，等待确认启动')
}
async function launch(s,onPacket) {
  if (!s.armed || s.run || s.state !== 'armed') throw Error('必须先在本连接内完成配方装载')
  s.armed = false
  const now = Date.now()
  const run = {rinse:s.isRinse,onPacket,stage:0,pours:s.pours,target:s.pours[0].volume,origin:null,
    waterFirst:s.water === 0 && now-s.waterAt < 1500 ? 0 : null,waterGain:0,
    updated:now,read:now,planned:now,high:{waterMl:-1,cupG:-1}}
  s.run = run
  run.timer = setInterval(() => {
    const time = Date.now()
    if (time-run.read > 30000 || time-Math.max(run.updated,run.planned) > 30000) finish(s,'no_update',false)
  },1000)
  const since = s.seq
  try {
    await send(s,p.command(8002))
    await waitFor(s,since,e => e.state === 'starting' || e.state === 'brewing','机器启动回报')
  } catch (err) {
    s.uncertain = true
    finish(s,'start_unconfirmed',false)
    throw err
  }
  if (!run.ended && !run.grinding && !run.stage) status(s,'running',s.isRinse ? '机器已开始润纸' : '机器已开始本杯制作')
  return run
}
const load = (payload,mode = 'xbloom') => exclusive(s => stage(s,payload,mode))
const start = onPacket => exclusive(async s => { await launch(s,onPacket) })
async function rinse(ml = 50) {
  const run = await exclusive(async s => {
    await stage(s,p.rinsePayload(ml),'grind_own',true)
    return launch(s)
  })
  if (!run.ended) await new Promise(resolve => { run.ondone = resolve })
  if (!run.confirmed) throw Error('未能用实际注水和停止信号确认润纸，请查看机器')
}
const cancel = () => exclusive(async s => {
  if (!s.armed && !(s.run && !s.run.ended)) throw Error('本会话无可取消的装载或运行')
  s.armed = false
  if (s.run) s.run.cancelling = true
  const since = s.seq
  try {
    await send(s,p.command(0x9e47))
    await waitFor(s,since,e => e.state === 'idle','机器空闲回报')
    finish(s,'cancelled',false)
    status(s,'cancelled','机器已回到空闲')
  } catch (err) { s.uncertain = true; throw err }
})
async function disconnect() {
  const s = session
  if (!s) return
  if (!s.ready && s.busy) throw Error('正在建立连接，请等待握手返回')
  closing = true
  // Invalidate command permissions before the asynchronous OS disconnect.
  try {
    closeSession(s,'已断开连接，断开不会取消机器动作。')
    await call('closeBLEConnection',{deviceId:s.id})
  } finally { closing = false }
}
module.exports = {scan,connect,load,start,cancel,disconnect,rinse,rememberedDevice,rememberDevice,forgetDevice}
