// Synthetic wire frames with valid CRCs; these tests need neither wx nor a device.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { receiver } = require('../miniprogram/lib/protocol')

test('wake, grinder and program events stay distinct from water, pours and completion', () => {
  const cases = [
    ['5802074b1f0c000000c1fc83', 'machine_awake'],
    ['580207369e0c000000c176bd', 'coffee_starting'],
    ['580207399e10000000c152000000752b', 'grinder_gear_report'],
    ['5802074e9e10000000c153000000e2c9', 'current_grinder_report'],
    ['5802073b9e0c000000c13993', 'grinder_stopped'],
    ['5802073f9e0c000000c14ffc', 'stop_report'],
    ['580207459e0c000000c15404', 'unknown'],
  ]
  const receive = receiver()
  const wire = Buffer.from(cases.map(([hex]) => hex).join(''), 'hex')
  const events = [...receive(wire.subarray(0, 8)), ...receive(wire.subarray(8))]
  assert.deepEqual(events.map(e => [e.rawHex, e.kind]), cases)
  assert.ok(events.every(e => !('waterMl' in e) && !('stage' in e) && !('grindReported' in e)))
  assert.equal(receive(Buffer.from('5802074b9e10000000c100401c45131d','hex'))[0].waterMl, 2.5)
  assert.equal(receive(Buffer.from('5802073e9e10000000c100000000f367','hex'))[0].stage, 1)
  assert.equal(receive(Buffer.from('580207409e0c000000c1f7f4','hex'))[0].kind, 'program_end')
})

test('unexpected lengths, marker and lookalike water codes stay diagnostic', () => {
  const receive = receiver()
  for (const hex of [
    '5802074b1f10000000c1000000002cbc', // wake with four bytes
    '580207369e0d000000c178e8ed',       // start with an extra byte
    '580207369e0c000000c2ed8f',         // different marker
    '5802074e9e0c000000c1d672',         // missing grinder payload
    '5802074bef10000000c1000000004631', // another 0x4b low byte
    '5802074b9e0d000000c1784cdf',       // truncated water reading
  ]) {
    const [event] = receive(Buffer.from(hex, 'hex'))
    assert.equal(event.kind, 'unknown', hex)
    assert.equal(event.rawHex, hex)
  }
  assert.equal(receive(Buffer.from('580207571f0d000000c10fa6a1','hex'))[0].state, 'no_beans')
  assert.equal(receive(Buffer.from('5802074a9e10000000c1000000006c67','hex'))[0].kind, 'water_warning')
})
