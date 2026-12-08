const contract = require('./generated/plan-contract')
module.exports = {prepare:contract.prepare, validate:contract.validate}
