const {gearOf} = require('./grinders')

const internalGrinder = {id:'xbloom-internal',name:'xBloom 内置磨',model:'xbloom'}
const defaultDrippers = [
  {id:'flat',name:'默认平底滤杯'},
  {id:'v60',name:'V60'},
  {id:'origami',name:'Origami'},
]

function dripperList(saved = []) {
  const rows = new Map(defaultDrippers.map(row=>[row.id,row]))
  for (const row of saved) rows.set(row.id,row)
  return Array.from(rows.values())
}

function grinderList(recipes = [], saved = []) {
  const rows = new Map([['primary-c40',{id:'primary-c40',model:'c40',name:'C40'}]])
  const seen = new Set()
  for (const recipe of recipes) {
    const gear = gearOf(recipe)
    if (!gear?.grinder_id || seen.has(gear.grinder_id)) continue
    seen.add(gear.grinder_id)
    rows.set(gear.grinder_id,{id:gear.grinder_id,model:gear.model || 'c40',name:gear.name,axle:gear.axle || ''})
  }
  for (const row of saved) rows.set(row.id,{...rows.get(row.id),...row})
  return Array.from(rows.values())
}
module.exports = {dripperList,grinderList,internalGrinder}
