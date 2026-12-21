const storageKey = 'brewflow-personal-deepseek-v1'
const model = 'deepseek-flash'
function configured() {
  return wx.getStorageInfoSync().keys.includes(storageKey)
}
async function saveKey(value) {
  const key = String(value || '').trim()
  if (!key || /\s/.test(key)) throw Error('请填写完整的 API Key')
  await new Promise((resolve,reject) => wx.setStorage({key:storageKey,data:key,encrypt:true,success:resolve,
    fail:() => reject(Error('个人 Key 保存失败，请检查微信版本与本机存储。'))}))
}
async function removeKey() {
  await new Promise((resolve,reject) => wx.removeStorage({key:storageKey,success:resolve,
    fail:() => reject(Error('未能清除个人 Key，请重试。'))}))
}
async function complete(messages, {timeout = 60000,maxTokens} = {}) {
  if (!configured()) throw Error('请先在「AI 设置」保存你自己的 DeepSeek API Key。')
  const token = await new Promise((resolve,reject) => wx.getStorage({key:storageKey,encrypt:true,
    success:r => resolve(r.data),fail:() => reject(Error('无法读取个人 Key，请在 AI 设置中重新保存。'))}))
  if (typeof token !== 'string' || !token) throw Error('请重新保存个人 Key。')
  const response = await new Promise((resolve,reject) => wx.request({
    url:'https://api.deepseek.com/chat/completions',method:'POST',timeout,
    header:{'Content-Type':'application/json',Authorization:'Bearer '+token},
    data:{model,messages,stream:false,thinking:{type:'disabled'},response_format:{type:'json_object'},
      ...(maxTokens ? {max_tokens:maxTokens} : {})},
    success:resolve,fail:err => {
      const msg = err.errMsg || ''
      reject(Error(/domain|域名/i.test(msg) ? '微信未放行 api.deepseek.com，请管理员配置 request 合法域名。' :
        /timeout/i.test(msg) ? 'DeepSeek 在 '+(timeout/1000)+' 秒内没有返回，请稍后重试。' : '无法连接 DeepSeek，请检查网络和小程序的 request 合法域名。'))
    }
  }))
  const errors = {
    401:'DeepSeek 密钥验证失败（401）。密钥可能复制不完整、已被删除，或来自其他平台。请从 DeepSeek 开放平台复制完整的 API Key，到「AI 设置」重新保存后再试。',
    402:'DeepSeek API 账户余额不足（402）。请到 DeepSeek 开放平台检查余额，充值后重试。',
    429:'DeepSeek 请求过于频繁（429），请稍后重试。'
  }
  if (response.statusCode !== 200) {
    const code = String(response.data?.error?.code || '')
    const detail = /^[a-z0-9_-]{1,64}$/i.test(code) ? ' · '+code : ''
    const photo = messages.some(m => Array.isArray(m.content) && m.content.some(p => p.type === 'image_url'))
    const retry = photo && [400,413,415,422].includes(response.statusCode) ? '请裁剪标签重拍，或粘贴袋标文字识别。' : ''
    throw Error(errors[response.statusCode] || 'DeepSeek 未接受请求（HTTP '+response.statusCode+detail+'）。'+retry)
  }
  const body = response.data || {}, choice = body.choices && body.choices[0]
  if (!choice || choice.finish_reason !== 'stop' || !choice.message || typeof choice.message.content !== 'string' || !choice.message.content.trim()) {
    const error = Error(choice?.finish_reason === 'length' ?
      'DeepSeek 回复达到输出长度上限，结果已截断。请重新生成，可要求理由简短。' : 'DeepSeek 没有返回完整结果，请重试。')
    // 只带回实际收到的正文，网络对象、鉴权头和推理内容都不进入拟方历史。
    error.reply = {model:body.model || model,finish_reason:choice?.finish_reason}
    if (typeof choice?.message?.content === 'string') error.reply.raw_reply = choice.message.content
    throw error
  }
  return {content:choice.message.content,model:body.model || model,usage:body.usage || {}}
}
module.exports = {configured,saveKey,removeKey,complete,model}
