const {test, beforeEach, afterEach} = require('node:test')
const assert = require('node:assert/strict')
const ble = require('../miniprogram/lib/ble')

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
  return {...template, baseRecipe:{id:1}, setData(values) { Object.assign(this.data,values) },
    data:{...template.data, phase:'review', savedId:1, ...data}}
}
const choose = device => ({currentTarget:{dataset:{id:device.deviceId}}})
beforeEach(() => {
  const storage = new Map()
  global.wx = {getStorageSync:k=>storage.get(k), setStorageSync:(k,v)=>storage.set(k,v),
    removeStorageSync:k=>storage.delete(k)}
})
afterEach(() => { delete global.wx })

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
