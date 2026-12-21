const {test, beforeEach, afterEach} = require('node:test')
const assert = require('node:assert/strict')
const ble = require('../miniprogram/lib/ble')
const store = require('../miniprogram/lib/store')

let definition
global.Page = value => { definition = value }
require('../miniprogram/pages/studio/index')
const studio = definition
require('../miniprogram/pages/settings/index')
const settings = definition
delete global.Page

const machine = {deviceId:'machine-a', name:'xBloom Studio'}
const other = {...machine, deviceId:'machine-b'}
function page(template, data = {}) {
  return {...template, baseRecipe:{id:1,payload:{doseGrams:15}}, setData(values) { Object.assign(this.data,values) },
    data:{...template.data, phase:'review', savedId:1, ...data}}
}
const choose = device => ({currentTarget:{dataset:{id:device.deviceId}}})
beforeEach(() => {
  const storage = new Map()
  global.wx = {getStorageSync:k=>storage.get(k), setStorageSync:(k,v)=>storage.set(k,v),
    removeStorageSync:k=>storage.delete(k)}
})
afterEach(() => { delete global.wx })

test('常亮从制作准备持续到结束，取消开始仍留在准备页，切回前台恢复',async t=>{
  const switches = []
  let confirmed = true
  wx.setKeepScreenOn = ({keepScreenOn,success})=>{switches.push(keepScreenOn);success()}
  wx.showModal = ({success})=>success({confirm:confirmed})
  t.mock.method(store,'beginBrew',async p=>({id:'sim-cup',mode:p.mode}))
  t.mock.method(store,'finishBrew',async ()=>{})
  for (const name of ['load','start','cancel']) t.mock.method(ble,name,async ()=>{})
  function ready(modeIndex) {
    const cup = page(studio,{phase:'prepare',connected:true,modeIndex,orderId:'sim-order',beanId:'sim-bean'})
    cup.recipe = {id:'sim-recipe',payload:{doseGrams:15}}
    return cup
  }
  const manual = ready(2)
  manual.onShow()
  confirmed = false
  await manual.startCup()
  assert.deepEqual(switches,[true])
  confirmed = true
  await manual.startCup()
  manual.onHide()
  manual.onShow()
  manual.onShow()
  await manual.finish('completed','模拟手冲完成',false,15)
  manual.onUnload()
  assert.deepEqual(switches,[true,false,true,false])

  switches.length=0
  const machine=ready(0)
  await machine.startCup()
  await machine.stopMachine()
  assert.equal(machine.data.result,'needs_review')
  assert.deepEqual(switches,[true])
  await machine.finish('failed','已确认中止',false,0)
  assert.deepEqual(switches,[true,false])

  switches.length=0
  const finished=ready(0)
  await finished.startCup()
  finished.onBle({status:'ended',reason:'program_end'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(finished.data.result,'completed')
  assert.deepEqual(switches,[true,false])
  assert.equal(finished.data.phase,'result')

  switches.length=0
  const unattended=ready(1)
  await unattended.startCup()
  unattended.onUnload()
  assert.deepEqual(switches,[true,false])
})

function runningCup() {
  const switches=[]
  wx.setKeepScreenOn=({keepScreenOn,success})=>{switches.push(keepScreenOn);success()}
  const cup=page(studio,{phase:'running',connected:true,orderId:'sim-order'})
  cup.active={id:'sim',mode:'xbloom',order_id:'sim-order'}
  cup.recipe=cup.baseRecipe
  cup.samples=[]
  cup.events=[]
  cup.packets=[]
  cup.onShow()
  return {cup,switches}
}

for (const [reason,message] of [
  ['no_water','缺水'],['no_beans','缺豆'],['disconnected','蓝牙'],
  ['no_update','进度'],['start_unconfirmed','启动'],['machine_idle','空闲']
]) {
  test('常亮保持到现场核对完成 · '+reason,async t=>{
    const save=t.mock.method(store,'finishBrew',async ()=>{})
    const {cup,switches}=runningCup()
    if (reason==='no_water') cup.onBle({type:'status',status:'no_water',message:'水箱缺水，请补水。'})
    cup.onBle({type:'status',status:reason==='machine_idle'?'ended':'unconfirmed',reason})
    cup.onBle({type:'disconnected',message:'连接已断开'})
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(cup.data.result,'needs_review')
    assert.ok(cup.data.status.includes(message),cup.data.status)
    assert.equal(save.mock.callCount(),1)
    assert.equal(save.mock.calls[0].arguments[0].consumption_g,null)
    assert.deepEqual(switches,[true])
    cup.onHide()
    cup.onShow()
    assert.deepEqual(switches,[true,false,true])
    await cup.reconcile({currentTarget:{dataset:{status:'completed'}}})
    assert.equal(cup.data.result,'completed')
    assert.deepEqual(switches,[true,false,true,false])
  })
}

test('常亮覆盖等待保存和重试保存，结束观察后仍需核对',async t=>{
  const save=t.mock.method(store,'finishBrew',async ()=>{})
  save.mock.mockImplementationOnce(async ()=>{throw Error('模拟保存失败')})
  wx.showModal=({success})=>success({confirm:true})
  const {cup,switches}=runningCup()
  await cup.endObservation()
  assert.match(cup.data.error,/模拟保存失败/)
  assert.deepEqual(switches,[true])
  cup.onHide()
  cup.onShow()
  await cup.retrySave()
  assert.equal(cup.data.result,'needs_review')
  assert.deepEqual(switches,[true,false,true])
  let saved
  save.mock.mockImplementationOnce(()=>new Promise(resolve=>{saved=resolve}))
  const writing=cup.finish('completed','已确认')
  assert.deepEqual(switches,[true,false,true])
  saved()
  await writing
  assert.deepEqual(switches,[true,false,true,false])
})

test('常亮在完成记录重试成功后释放，后台收到结果不点亮',async t=>{
  const save=t.mock.method(store,'finishBrew',async ()=>{})
  save.mock.mockImplementationOnce(async ()=>{throw Error('模拟保存超时')})
  const {cup,switches}=runningCup()
  cup.onBle({type:'status',status:'ended',reason:'program_end'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(cup.data.error,/模拟保存超时/)
  assert.deepEqual(switches,[true])
  await cup.retrySave()
  assert.equal(cup.data.result,'completed')
  assert.equal(save.mock.calls[0].arguments[0],save.mock.calls[1].arguments[0])
  assert.deepEqual(switches,[true,false])

  const background=runningCup()
  background.cup.onHide()
  background.cup.onBle({type:'disconnected'})
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(background.switches,[true,false])
  assert.equal(background.cup.data.result,'needs_review')
  background.cup.onShow()
  background.cup.onUnload()
  assert.deepEqual(background.switches,[true,false,true,false])
})

test('常亮随待核对记录恢复，已结算失败单保持关闭',async t=>{
  const switches=[]
  wx.setKeepScreenOn=({keepScreenOn,success})=>{switches.push(keepScreenOn);success()}
  t.mock.method(store,'brewDetail',async ({id})=>({id,status:id,order_id:'order',recipe_id:1}))
  for (const id of ['brewing','needs_review','failed']) {
    const cup=page(studio,{phase:'pick'})
    cup.snapshot={orders:[{id:'order',status:'failed',brew_id:'failed'}],recipes:[cup.baseRecipe],beans:[]}
    await cup.recoverBrew(id)
    assert.equal(cup.data.result,id==='failed'?'failed':'needs_review')
    cup.onUnload()
  }
  assert.deepEqual(switches,[true,false,true,false])
})

test('常亮申请没有回调时有限重试，迟到回调不覆盖重试结果',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[]
  wx.setKeepScreenOn=options=>calls.push(options)
  const cup=page(studio,{phase:'prepare',connected:true})
  cup.onShow()
  t.mock.timers.tick(3000)
  t.mock.timers.tick(500)
  calls[1].success()
  calls[0].fail()
  t.mock.timers.tick(5000)
  assert.equal(cup.screenAwake,true)
  cup.onUnload()
  calls[2].success()
  assert.deepEqual(calls.map(c=>c.keepScreenOn),[true,true,false])
})

test('常亮覆盖接受配方、润纸和放粉等待，按原配方重试也重新开启',async t=>{
  const switches=[]
  wx.setKeepScreenOn=({keepScreenOn,success})=>{switches.push(keepScreenOn);success()}
  wx.showModal=({success})=>success({confirm:true})
  const cup=page(studio,{connected:true,rinse:true,rinseEdit:'50'})
  const rinse=t.mock.method(ble,'rinse',async ()=>{})
  await cup.accept()
  assert.deepEqual(switches,[true])
  await cup.runRinse()
  assert.equal(rinse.mock.callCount(),1)
  assert.equal(cup.data.rinseDone,true)
  assert.deepEqual(switches,[true])
  cup.onHide()
  cup.onShow()
  cup.onUnload()
  assert.deepEqual(switches,[true,false,true,false])

  const retry=page(studio,{phase:'result',result:'failed',failedOrder:true})
  retry.active={id:'cup',order_id:'order',recipe_id:1,bean_id:'bean',mode:'xbloom'}
  t.mock.method(store,'state',async ()=>({
    orders:[{id:'order',status:'failed',brew_id:'cup'}],
    beans:[{id:'bean',remaining_grams:30}],recipes:[{...retry.baseRecipe,mode:'xbloom'}]
  }))
  await retry.prepareFailedRetry()
  assert.equal(retry.data.phase,'prepare',retry.data.error)
  assert.equal(switches.at(-1),true)
  retry.onUnload()
  assert.equal(switches.at(-1),false)
})

test('常亮切回前台重新申请，忽略上次开启和关闭的迟到回调',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const calls=[]
  wx.setKeepScreenOn=options=>calls.push(options)
  const cup=page(studio,{phase:'prepare',connected:true})
  cup.onShow()
  assert.equal(cup.screenAwake,false)
  cup.onHide()
  cup.onShow()
  calls[2].success()
  calls[1].success()
  calls[0].fail()
  t.mock.timers.tick(3000)
  assert.equal(cup.screenAwake,true)
  cup.onHide()
  calls[3].fail()
  cup.onShow()
  assert.deepEqual(calls.map(c=>c.keepScreenOn),[true,false,true,false,true])
  cup.onUnload()
  calls[4].success()
  calls[5].success()
  assert.equal(cup.screenAwake,false)
})

test('常亮失败可恢复，退出时撤销待重试的申请',t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const switches=[]
  wx.setKeepScreenOn=({keepScreenOn,success,fail})=>{
    switches.push(keepScreenOn)
    if (keepScreenOn && switches.length!==2) fail()
    else success()
  }
  const cup=page(studio,{phase:'prepare',connected:true})
  cup.onShow()
  t.mock.timers.tick(500)
  assert.equal(cup.screenAwake,true)
  cup.onHide()
  cup.onShow()
  cup.onUnload()
  t.mock.timers.tick(3000)
  assert.deepEqual(switches,[true,true,false,true,false])
})

test('微信拒绝常亮时仅重试两次，接口抛错仍可冲煮并保存当杯',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const toasts=[]
  let attempts=0
  wx.setKeepScreenOn = ({fail})=>{
    if (++attempts===1) throw Error('模拟常亮接口异常')
    fail()
  }
  wx.showToast = ({title})=>toasts.push(title)
  wx.showModal = ({success})=>success({confirm:true})
  const begin=t.mock.method(store,'beginBrew',async ()=>({id:'sim',mode:'xbloom'}))
  const save=t.mock.method(store,'finishBrew',async ()=>{})
  t.mock.method(ble,'load',async ()=>{})
  const start=t.mock.method(ble,'start',async ()=>{})
  const cup=page(studio,{phase:'prepare',connected:true,orderId:'sim',beanId:'sim'})
  cup.recipe={id:'sim',payload:{doseGrams:15}}
  await cup.startCup()
  assert.equal(cup.data.phase,'running')
  assert.deepEqual(toasts,[])
  t.mock.timers.tick(500)
  t.mock.timers.tick(1000)
  t.mock.timers.tick(3000)
  assert.equal(attempts,3)
  assert.equal(begin.mock.callCount(),1)
  assert.equal(start.mock.callCount(),1)
  assert.deepEqual(toasts,['未能开启屏幕常亮'])
  await cup.finish('completed','模拟完成',false,15)
  assert.equal(cup.data.result,'completed')
  assert.equal(save.mock.callCount(),1)
})

test('manual selection saves after handshake; a new preparation connects once and never starts water or grinding', async t => {
  const connect = t.mock.method(ble,'connect',async () => ({waterOk:true}))
  const scan = t.mock.method(ble,'scan',async () => [])
  const commands = ['load','start','rinse'].map(k=>t.mock.method(ble,k,async () => {}))
  const first = page(studio,{devices:[machine]})
  await first.accept()
  assert.equal(connect.mock.callCount(),0)
  await first.connect(choose(machine))
  assert.deepEqual(ble.rememberedDevice(),machine)
  const second = page(studio)
  await second.accept()
  second.onShow()
  assert.equal(second.data.connected,true)
  assert.deepEqual(connect.mock.calls.map(c=>c.arguments[0]),[machine.deviceId,machine.deviceId])
  assert.equal(scan.mock.callCount(),0)
  assert.ok(commands.every(c=>c.mock.callCount() === 0))
})

for (const sameDevice of [true,false]) {
  test('when direct connection fails, rediscovery requires the same ID · '+sameDevice, async t => {
    ble.rememberDevice(machine)
    const connect = t.mock.method(ble,'connect',async () => ({waterOk:true}))
    connect.mock.mockImplementationOnce(async () => {throw Error('createBLEConnection failed')})
    t.mock.method(ble,'scan',async () => sameDevice ? [other,machine] : [other])
    const next = page(studio)
    await next.accept()
    assert.equal(next.data.connected,sameDevice)
    assert.equal(connect.mock.callCount(),sameDevice ? 2 : 1)
    assert.ok(connect.mock.calls.every(c=>c.arguments[0] === machine.deviceId))
    if (!sameDevice) {
      assert.match(next.data.status,/手动选择/)
      assert.deepEqual(next.data.devices,[other])
    }
    assert.deepEqual(ble.rememberedDevice(),machine)
  })
}

test('failed handshake preserves last machine; manual brew and clearing in settings skip reconnection', async t => {
  ble.rememberDevice(machine)
  const connect = t.mock.method(ble,'connect',async () => {throw Error('握手失败')})
  const first = page(studio,{devices:[other]})
  await first.connect(choose(other))
  assert.equal(first.data.connected,false)
  assert.deepEqual(ble.rememberedDevice(),machine)
  await page(studio,{modeIndex:2}).accept()
  const config = page(settings,{savedMachine:machine})
  config.forgetMachine()
  assert.equal(config.data.savedMachine,null)
  assert.equal(ble.rememberedDevice(),null)
  await page(studio).accept()
  assert.equal(connect.mock.callCount(),1)
})

test('adapter already opened + available allows real connect routine to reach device selection', async () => {
  let attempts = 0
  Object.assign(wx,{
    openBluetoothAdapter:({fail})=>fail({errMsg:'openBluetoothAdapter:fail already opened'}),
    getBluetoothAdapterState:({success})=>success({available:true}),
    onBLEConnectionStateChange(){},onBLECharacteristicValueChange(){},
    offBLEConnectionStateChange(){},offBLECharacteristicValueChange(){},
    createBLEConnection:({fail})=>{attempts++; fail({errMsg:'fixture offline'})},
    closeBLEConnection:({success})=>success({})
  })
  await assert.rejects(ble.connect(machine.deviceId),/fixture offline/)
  assert.equal(attempts,1)
})

for (const modeIndex of [0,1]) {
  test('润纸后装载失败保留原单，重发后可取消或确认启动 · '+modeIndex, async t=>{
    const cup = page(studio,{phase:'prepare',modeIndex,connected:true,orderId:'order',beanId:'bean',rinse:true,rinseDone:true})
    const payload = {doseGrams:15}
    cup.recipe = {id:'approved',payload}
    let confirmed = true
    wx.showModal = ({success})=>success({confirm:confirmed})
    const load = t.mock.method(ble,'load',async ()=>{})
    load.mock.mockImplementationOnce(async ()=>{throw Error('机器尚未回到空闲')})
    const start = t.mock.method(ble,'start',async ()=>{})
    const disarm = t.mock.method(ble,'cancel',async ()=>{})
    const begin = t.mock.method(store,'beginBrew',async ()=>({id:'cup'}))
    const finish = t.mock.method(store,'finishBrew',async ()=>{})
    await cup.startCup()
    assert.equal(cup.data.phase,'prepare')
    assert.equal(cup.data.retryLoad,true)
    assert.equal(cup.data.rinseDone,true)
    assert.equal(begin.mock.callCount(),0)
    assert.equal(finish.mock.callCount(),0)
    confirmed = false
    await cup.startCup()
    assert.equal(disarm.mock.callCount(),1)
    assert.equal(begin.mock.callCount(),0)
    assert.equal(start.mock.callCount(),0)
    confirmed = true
    await Promise.all([cup.startCup(),cup.startCup()])
    assert.equal(cup.data.phase,'running',cup.data.error)
    assert.equal(begin.mock.callCount(),1)
    assert.equal(begin.mock.calls[0].arguments[0].order_id,'order')
    assert.equal(begin.mock.calls[0].arguments[0].recipe_id,'approved')
    assert.ok(load.mock.calls.every(call=>call.arguments[0] === payload))
    assert.equal(start.mock.callCount(),1)
    assert.equal(finish.mock.callCount(),0)
  })
}

test('启动回执丢失保留待核对记录，无法从该杯重发',async t=>{
  const cup = page(studio,{phase:'prepare',modeIndex:0,connected:true,orderId:'order'})
  cup.recipe = {id:'approved',payload:{doseGrams:15}}
  wx.showModal = ({success})=>success({confirm:true})
  const begin = t.mock.method(store,'beginBrew',async ()=>({id:'cup'}))
  const finish = t.mock.method(store,'finishBrew',async ()=>{})
  t.mock.method(ble,'load',async ()=>{})
  const start = t.mock.method(ble,'start',async ()=>{throw Error('启动回执丢失')})
  await cup.startCup()
  await cup.startCup()
  assert.equal(begin.mock.callCount(),1)
  assert.equal(start.mock.callCount(),1)
  assert.equal(cup.data.result,'needs_review')
  assert.equal(cup.data.retryLoad,false)
  assert.equal(finish.mock.callCount(),1)
  assert.equal(finish.mock.calls[0].arguments[0].consumption_g,null)
})

function simulatedBrewer(t, onPour) {
  const protocol = require('../miniprogram/lib/protocol')
  const commands = []
  const deviceId = machine.deviceId
  let notify
  const deliver = event=>notify({deviceId,serviceId:protocol.SERVICE,characteristicId:protocol.NOTIFY,value:event})
  const decode = protocol.receiver()
  t.mock.method(protocol,'receiver',()=>value=>Buffer.isBuffer(value) ? decode(value) : [value])
  Object.assign(wx,{
    openBluetoothAdapter:o=>o.success({}), createBLEConnection:o=>o.success({}),
    closeBLEConnection:o=>o.success({}), getBLEMTU:o=>o.success({mtu:256}),
    getBLEDeviceServices:o=>o.success({services:[{uuid:protocol.SERVICE}]}),
    getBLEDeviceCharacteristics:o=>o.success({characteristics:[{uuid:protocol.WRITE},{uuid:protocol.NOTIFY,properties:{notify:true}}]}),
    notifyBLECharacteristicValueChange:o=>o.success({}), onBLECharacteristicValueChange:f=>{notify=f},
    onBLEConnectionStateChange:()=>{},offBLEConnectionStateChange:()=>{},offBLECharacteristicValueChange:()=>{},
    writeBLECharacteristicValue:o=>{
      const code = new DataView(o.value).getUint16(3,true)
      commands.push(code)
      if (code === 8100) {
        deliver({kind:'info',waterOk:true})
        deliver({kind:'state',state:'idle'})
      }
      if (code === 8001 || code === 8004) deliver({kind:'state',state:'armed'})
      if (code === 0x9e47) deliver({kind:'state',state:'idle'})
      if (code === 8002) {
        deliver({kind:'state',state:'brewing'})
        deliver({kind:'pour',stage:1})
        deliver({kind:'sample',waterMl:0})
        if (onPour) onPour(deliver)
      }
      o.success({})
    },
  })
  return {commands,deviceId,deliver,protocol}
}

test('私人杯次逐帧保存同秒采样和结束回报，信息帧不进入报文或诊断原文',async t=>{
  // 合成 CRC 帧。info 与短信息帧均用 deadbeef 作为可检测的虚构标识。
  const sample='5802074b9e10000000c100401c45131d'
  const end='580207409e0c000000c1f7f4'
  const echo='580207421f0c000000c1c5c2'
  const info='580207499e32000000c1deadbeef'+'00'.repeat(34)+'393b'
  const shortInfo='580207499e10000000c1deadbeefca80'
  const {commands,deviceId,deliver}=simulatedBrewer(t,send=>send(Buffer.from(echo,'hex')))
  const save=t.mock.method(store,'finishBrew',async ()=>{})
  t.mock.method(store,'beginBrew',async ()=>({id:'sim-cup',mode:'xbloom'}))
  wx.showModal=({success})=>success({confirm:true})
  const cup=page(studio,{phase:'prepare',orderId:'order',beanId:'bean',connected:true})
  cup.snapshot={viewer:{scope:'local',account:'sim-user'}}
  cup.recipe={id:'recipe',payload:require('../miniprogram/lib/plan-contract').startingPayload({},15,240)}
  try {
    await ble.connect(deviceId,e=>cup.onBle(e))
    deliver(Buffer.from(sample,'hex'))
    await cup.startCup()
    assert.equal(cup.data.phase,'running',cup.data.error)
    deliver(Buffer.from(info+shortInfo,'hex'))
    const wire=Buffer.from(sample+sample+end+sample,'hex')
    deliver(wire.subarray(0,8))
    deliver(wire.subarray(8))
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(save.mock.callCount(),1)
    const {status,observations}=save.mock.calls[0].arguments[0]
    assert.equal(status,'completed')
    assert.deepEqual(commands,[8100,8102,8104,8001,8002])
    const {packets,samples,events}=observations
    assert.deepEqual(packets.map(p=>[p.code,p.rawHex]),[
      [8002,echo],[40523,sample],[40523,sample],[40512,end]
    ])
    assert.ok(packets.every(p=>Number.isSafeInteger(p.at)))
    assert.equal(new Set(packets.slice(1).map(p=>p.at)).size,1)
    assert.equal(samples.at(-1).waterMl,2.5)
    assert.equal(samples.filter(s=>s.waterMl===2.5).length,1)
    assert.equal(events.filter(e=>e.status==='water_low').length,1)
    assert.ok(!events.some(e=>e.type==='packet' || e.code===8002))
    assert.doesNotMatch(JSON.stringify(observations),/deadbeef|machine-a/)
  } finally { await ble.disconnect() }
})

test('旧待核对杯重新进入并确认时保留原始回包，保存重试沿用同一份记录',async t=>{
  const packets=[{at:1770000000123,code:40523,rawHex:'5802074b9e10000000c100401c45131d'}]
  t.mock.method(store,'brewDetail',async()=>({id:'sim',mode:'xbloom',recipe_id:1,status:'needs_review',
    observations:{packets,machine_completion:'unconfirmed'}}))
  const save=t.mock.method(store,'finishBrew',async()=>{})
  save.mock.mockImplementationOnce(async()=>{throw Error('模拟存储中断')})
  const cup=page(studio,{phase:'pick'})
  cup.snapshot={orders:[],recipes:[cup.baseRecipe],beans:[]}
  await cup.recoverBrew('sim')
  await cup.reconcile({currentTarget:{dataset:{status:'completed'}}})
  assert.match(cup.data.error,/模拟存储中断/)
  await cup.retrySave()
  assert.equal(cup.data.result,'completed')
  assert.equal(save.mock.calls[0].arguments[0],save.mock.calls[1].arguments[0])
  assert.deepEqual(save.mock.calls[1].arguments[0].observations.packets,packets)
})

test('收到润纸程序结束时，装载下一杯须等到独立的空闲通知', async t=>{
  const {commands,deviceId,deliver,protocol} = simulatedBrewer(t,send=>{
    send({kind:'sample',waterMl:50})
    send({kind:'program_end'})
  })
  try {
    await ble.connect(deviceId)
    await ble.rinse(50)
    const afterRinse = commands.slice()
    const pending = ble.load(protocol.rinsePayload(50),'grind_own')
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(commands,afterRinse)
    deliver({kind:'state',state:'idle'})
    await pending
    assert.deepEqual(commands.slice(afterRinse.length),[8102,8104,8004])
    assert.equal(commands.filter(code=>code===8002).length,1)
  } finally { await ble.disconnect() }
})

for (const outcome of ['正常结束','中途补水','明确缺水','只回空闲','进度超时','手动停止']) {
  test('冲煮中低水位 · '+outcome, async t=>{
    const {commands,deviceId,deliver,protocol}=simulatedBrewer(t)
    const save=t.mock.method(store,'finishBrew',async ()=>{})
    const {cup,switches}=runningCup()
    const payload=protocol.rinsePayload(120)
    payload.doseGrams=15
    payload.recipe.pours=[...payload.recipe.pours,...payload.recipe.pours]
    payload.recipe.grandWater=240
    cup.recipe={id:'test',payload}
    try {
      await ble.connect(deviceId,e=>cup.onBle(e))
      await ble.load(payload,outcome==='中途补水' ? 'grind_own' : 'xbloom')
      if (outcome==='进度超时') t.mock.timers.enable({apis:['Date','setInterval'],now:Date.now()})
      await ble.start()
      const low={kind:'water_level',code:40522,waterOk:false,rawHex:'fixture'}
      deliver(low)
      deliver(low)
      assert.equal(cup.data.phase,'running')
      assert.equal(cup.data.waterNotice,'')
      assert.equal(cup.data.waterBlocked,false)
      assert.equal(cup.data.refillBeforeNext,false)
      assert.equal(save.mock.callCount(),0)
      assert.deepEqual(switches,[true])
      deliver({kind:'pour',stage:2})
      deliver({kind:'sample',waterMl:185})
      assert.equal(cup.samples.at(-1).stage,2)
      if (outcome==='中途补水') deliver({...low,waterOk:true})
      if (outcome==='明确缺水') deliver({kind:'state',state:'no_water'})
      if (outcome==='只回空闲') deliver({kind:'state',state:'idle'})
      if (outcome==='进度超时') t.mock.timers.tick(32000)
      if (outcome==='手动停止') {
        wx.showModal=({success})=>success({confirm:true})
        await cup.stopMachine()
        assert.equal(commands.at(-1),0x9e47)
      }
      // A late end after a fault must not reopen or settle the cup.
      deliver({kind:'program_end'})
      await new Promise(resolve=>setImmediate(resolve))
      const normal=['正常结束','中途补水'].includes(outcome)
      assert.equal(save.mock.callCount(),1)
      const saved=save.mock.calls[0].arguments[0]
      assert.equal(saved.status,normal ? 'completed' : 'needs_review')
      assert.equal(saved.consumption_g,normal ? 15 : null)
      assert.equal(saved.observations.events.filter(e=>e.status==='water_low').length,1)
      assert.equal(cup.data.refillBeforeNext,outcome==='正常结束')
      assert.deepEqual(switches,normal ? [true,false] : [true])
      assert.equal(commands.filter(code=>code===8002).length,1)
      if (outcome==='明确缺水') assert.match(cup.data.status,/缺水/)
      if (outcome==='进度超时') assert.match(cup.data.status,/进度.*水位/)
    } finally { await ble.disconnect() }
  })
}

test('第二杯收到未知回包仍等待握手，超时后可在原单重连', async t => {
  const protocol = require('../miniprogram/lib/protocol')
  const commands = []
  let notify, sendInfo = true, tankOk = true
  const deliver = value => notify({deviceId:machine.deviceId,serviceId:protocol.SERVICE,characteristicId:protocol.NOTIFY,value})
  const realReceiver = protocol.receiver
  t.mock.method(protocol,'receiver',()=>value=>[value])
  Object.assign(wx,{
    openBluetoothAdapter:o=>o.success({}),createBLEConnection:o=>o.success({}),
    closeBLEConnection:o=>o.success({}),getBLEMTU:o=>o.success({mtu:256}),getBLEDeviceServices:o=>o.success({services:[{uuid:protocol.SERVICE}]}),
    getBLEDeviceCharacteristics:o=>o.success({characteristics:[{uuid:protocol.WRITE},{uuid:protocol.NOTIFY,properties:{notify:true}}]}),
    notifyBLECharacteristicValueChange:o=>o.success({}),onBLECharacteristicValueChange:f=>{notify=f},
    offBLECharacteristicValueChange(){},onBLEConnectionStateChange(){},offBLEConnectionStateChange(){},
    writeBLECharacteristicValue:o=>{
      commands.push(new DataView(o.value).getUint16(3,true))
      deliver({kind:'unknown',code:49001,rawHex:'fixture'})
      if (commands.at(-1) === 8100 && sendInfo) deliver({kind:'info',waterOk:tankOk})
      if (commands.at(-1) === 8004) deliver({kind:'state',state:'armed'})
      o.success({})
    },
  })
  const first = page(studio,{phase:'prepare',devices:[machine]})
  const second = page(studio,{phase:'prepare',orderId:'second',devices:[machine]})
  try {
    await first.connect(choose(machine))
    assert.equal(first.data.connected,true)
    await ble.disconnect()
    sendInfo = false
    await second.autoConnect()
    assert.equal(second.data.connected,false)
    assert.equal(second.data.busy,'')
    assert.match(second.data.error,/握手回复.*49001/)
    sendInfo = true
    await second.connect(choose(machine))
    deliver({kind:'unknown',code:49001,rawHex:'fixture'})
    assert.equal(second.data.status,'已连接 '+machine.name)
    assert.equal(second.data.machineBlocked,false)
    await second.reconnect()
    assert.equal(second.data.connected,true)
    assert.equal(second.data.orderId,'second')
    assert.deepEqual(commands,[8100,8100,8100,8100])
    // Replay the four short notifications recorded during the November 5 refill.
    const decode = realReceiver()
    const replay = hex => deliver(decode(Buffer.from(hex,'hex'))[0])
    deliver({kind:'state',state:'idle'})
    replay('5802074a9e10000000c1000000006c67')
    assert.equal(second.data.waterBlocked,true)
    assert.match(second.data.waterNotice,/缺水/)
    deliver({kind:'info',waterOk:false})
    replay('580207571f10000000c10c000000a2b8')
    deliver({kind:'unknown',code:49001,rawHex:'fixture'})
    assert.match(second.data.waterNotice,/缺水/)
    await assert.rejects(ble.load(protocol.rinsePayload(50),'grind_own'),/缺水/)
    replay('5802074a9e10000000c101000000d77b')
    assert.match(second.data.waterNotice,/水位已恢复.*等待/)
    assert.equal(second.data.waterBlocked,true)
    await assert.rejects(ble.load(protocol.rinsePayload(50),'grind_own'),/等待/)
    replay('580207571f10000000c1010000002d33')
    assert.equal(second.data.waterBlocked,false)
    assert.equal(second.data.machineBlocked,false)
    assert.match(second.data.waterNotice,/机器已空闲/)
    assert.deepEqual(commands,[8100,8100,8100,8100])
    await ble.load(protocol.rinsePayload(50),'grind_own')
    assert.deepEqual(commands.slice(4),[8102,8104,8004])
    tankOk = false
    await second.reconnect()
    assert.equal(second.data.connected,true)
    assert.equal(second.data.waterBlocked,true)
    replay('580207571f10000000c1010000002d33')
    assert.equal(second.data.waterBlocked,true)
    replay('5802074a9e10000000c101000000d77b')
    assert.equal(second.data.waterBlocked,false)
    assert.equal(commands.includes(8002),false)
  } finally { await ble.disconnect() }
})
