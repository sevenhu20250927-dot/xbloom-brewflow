const config = require('../config')
const {baseline} = require('./knowledge-edition')
const cacheKey = 'brew-knowledge:'+config.cloudEnv+':'+baseline.release

async function request(action, fields = {}) {
  let result
  try {
    const reply = await wx.cloud.callFunction({name:'brewKnowledge',config:{env:config.cloudEnv},data:{...fields,action}})
    result = reply.result
  } catch (err) {
    const detail = [err?.errCode,err?.errMsg,err?.message].join(' ')
    if (/-505005\b|-501000\b|FUNCTIONS_NOT_FOUND|FunctionName parameter could not be found/i.test(detail)) {
      throw Error('当前云环境缺少经验库服务（brewKnowledge）。请联系管理员部署后重试。')
    }
    if (/network|timeout|网络|超时/i.test(detail)) throw Error('经验库连接超时或网络不可用，请联网后重试。')
    throw Error('经验库云服务暂时不可用，请稍后重试。')
  }
  if (!result || result.error) throw Error(result?.error || '经验库服务未响应')
  return result
}
function valid(value) {
  return Number.isSafeInteger(value?.revision) && value.revision >= 0 && typeof value.content === 'string' && !!value.content.trim()
}
async function forPlanning() {
  let cached
  try { cached = wx.getStorageSync(cacheKey) } catch (_) { /* storage is optional */ }
  try {
    const {edition} = await request('read')
    if (!valid(edition) || !edition.release) throw Error('经验库版本无效')
    try { wx.setStorageSync(cacheKey,edition) } catch (_) { /* use fetched edition */ }
    return edition
  } catch (_) {
    return {...(valid(cached) ? cached : baseline),offline:true}
  }
}
module.exports = {request,forPlanning}
