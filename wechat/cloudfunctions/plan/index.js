const cloud = require('wx-server-sdk')
const crypto = require('crypto')
const https = require('https')

cloud.init({env:cloud.DYNAMIC_CURRENT_ENV})
const database = cloud.database({throwOnNotFound:false})
const jobs = database.collection('coffee_records')
const maxRuntimeMs = 300000

function expose(job) {
  if (job.status === 'running' && Date.now() - job.started_ms > maxRuntimeMs + 5000) {
    return {id:job.id,status:'failed',error:'云函数未在时限内登记结果，请查看该次云函数日志；是否已计费未知。'}
  }
  const result = {id:job.id,status:job.status}
  if (job.result) result.result = job.result
  if (job.error) result.error = job.error
  if (job.usage) result.usage = job.usage
  if (job.model) result.model = job.model
  return result
}

// Only the official API is reachable. Secrets never go into the event, database or client.
function request(path, token, payload, maxMs) {
  return new Promise((resolve,reject) => {
    const body = payload ? Buffer.from(JSON.stringify(payload),'utf8') : null
    const headers = {Authorization:'Bearer '+token}
    if (body) {
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = body.length
    }
    const req = https.request({hostname:'api.deepseek.com',path,method:body ? 'POST' : 'GET',headers},res => {
      if (res.statusCode !== 200) {
        const hints = {400:'请求参数或模型配置不匹配',401:'请核对云端 API Key',402:'账户余额不足',403:'模型权限不足',429:'请求过于频繁'}
        res.resume()
        return reject(new Error('DeepSeek HTTP '+res.statusCode+'，'+(hints[res.statusCode] || '本次请求未取得有效结果')))
      }
      const chunks = []
      let size = 0
      res.on('data',chunk => {
        size += chunk.length
        if (size > 4 * 1024 * 1024) return req.destroy(new Error('响应过大'))
        chunks.push(chunk)
      })
      res.on('error',() => reject(new Error('DeepSeek 响应传输中断')))
      res.on('end',() => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch (_) { reject(new Error('DeepSeek 返回的数据格式无效')) }
      })
    })
    const timer = setTimeout(() => req.destroy(new Error('deadline')),maxMs)
    req.on('close',() => clearTimeout(timer))
    req.on('error',e => reject(new Error(e.message === 'deadline' ? 'DeepSeek 响应超时，计费状态未知' : 'DeepSeek 连接中断，计费状态未知')))
    req.end(body)
  })
}

async function generate(input) {
  const token = process.env.DEEPSEEK_API_KEY
  if (!token) throw new Error('请在 plan 云函数中配置 DEEPSEEK_API_KEY')
  const {prepare,validate} = require('./contract')
  const edition = input.task === 'recommendation' ? undefined : await require('./generated/knowledge-edition').current(database)
  const {messages,context} = prepare(input,edition)
  let model = (process.env.DEEPSEEK_MODEL || '').trim()
  if (!model) {
    const catalog = await request('/models',token,null,8000)
    const available = new Set((catalog.data || []).map(x => x.id))
    model = ['deepseek-flash','deepseek-v4-flash','deepseek-chat'].find(id => available.has(id))
    if (!model) throw new Error('账户模型列表中没有可识别的 Flash/Chat，请在云函数中设置 DEEPSEEK_MODEL')
  }
  const raw = await request('/chat/completions',token,{
    model,messages,response_format:{type:'json_object'},stream:false,...(input.task === 'recommendation' ? {} : {max_tokens:8192})
  },260000)
  const choice = raw.choices && raw.choices[0]
  if (choice?.finish_reason === 'length') throw Error('DeepSeek 回复达到输出长度上限，结果已截断。请重新生成，可要求理由简短。')
  if (!choice || choice.finish_reason !== 'stop' || !choice.message || typeof choice.message.content !== 'string' || !choice.message.content.trim()) {
    throw new Error('DeepSeek 未返回完整配方（'+(choice && choice.finish_reason || '空响应')+'）')
  }
  const result = validate(choice.message.content,context)
  const usage = {}
  for (const key of ['prompt_tokens','completion_tokens','total_tokens','prompt_cache_hit_tokens','prompt_cache_miss_tokens']) {
    if (raw.usage && Number.isSafeInteger(raw.usage[key])) usage[key] = raw.usage[key]
  }
  return {result,model:raw.model || model,usage}
}

function pick(row,keys) {
  const out = {}
  keys.forEach(key => { if (row[key] !== undefined) out[key] = row[key] })
  return out
}
async function findAll(filter,fields) {
  let after = null
  const result = []
  for (;;) {
    const query = after ? Object.assign({},filter,{_id:database.command.gt(after)}) : filter
    const page = jobs.where(query).orderBy('_id','asc').limit(100)
    const {data} = await (fields ? page.field(fields) : page).get()
    result.push(...data)
    if (data.length < 100) return result
    after = data[data.length-1]._id
  }
}
async function recommendationInput(personId) {
  // Bind the requesting member before reading any data or accepting any prompt.
  const [beans,reviews,pref] = await Promise.all([
    findAll({kind:'beans'}),
    findAll({kind:'feedback',person_id:personId}),
    jobs.doc('preferences-'+personId).get()
  ])
  if (pref.data?.archived || (typeof personId === 'string' && !pref.data)) throw Error('当前用户档案不可用')
  const {reviewFields,personalPreference}=require('./generated/plan-contract')
  const preference=personalPreference(pref.data,personId)
  // A brew exists before its review. Read these IDs after the reviews so a new cup
  // cannot appear between the exclusion scan and the feedback scan.
  const c40Brews=reviews.length ? await findAll({kind:'brews',mode:'c40'},{_id:true,id:true}) : []
  const c40Cups=new Set(c40Brews.map(b=>b.id))
  return {
    task:'recommendation',person_id:personId,
    candidates:beans.filter(b => b.remaining_grams >= 8).map(b => pick(b,[
      'id','name','roaster','origin','process','flavor','variety','roast_level','ag_color','ag_estimated','ag_source','remaining_grams'
    ])),
    feedback:reviews.filter(f=>!c40Cups.has(f.brew_id)).map(f => pick(f,reviewFields)),
    preference:Object.keys(preference).length ? preference : null
  }
}

exports.main = async event => {
  const identity = cloud.getWXContext().OPENID
  const owner = !identity ? null : identity === process.env.COFFEE_OPERATOR_OPENID ? 1 :
    identity === process.env.COFFEE_GUEST_OPENID ? 2 : null
  if (!owner) return {ok:false,message:'当前微信用户尚未获准访问此工作室'}
  const versioned=/^(v2|v2-pref|v2-c40|v2-external|v2-equipment)\/(submit|status)$/.exec(event.action)
  const submit = event.action === 'submit' || versioned?.[2]==='submit'
  const id = submit ? event.request_id : event.id
  if ((!submit && event.action !== 'status' && !versioned) || typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
    return {ok:false,message:'拟方请求或编号无效'}
  }
  const key = 'plan-'+(versioned ? versioned[1]+'-' : '')+owner+'-'+id
  const ref = jobs.doc(key)
  try {
    if (!submit) {
      const {data} = await ref.get()
      return data ? {ok:true,data:expose(data)} : {ok:false,code:'not_found',message:'云端尚未收到该拟方请求'}
    }
    if (!event.input || typeof event.input !== 'object') return {ok:false,message:'缺少拟方材料'}
    let input = event.input
    const recommend = input.task === 'recommendation'
    if (owner === 2 && !recommend) return {ok:false,message:'来客可以查看个人推荐，配方由制作人拟定'}
    if (recommend) {
      const raw = input.person_id ?? owner
      const target = ['1','2'].includes(String(raw)) ? Number(raw) : raw
      const validTarget = [1,2].includes(target) || typeof target === 'string' && /^u-[a-zA-Z0-9_-]{1,64}$/.test(target)
      if (!validTarget || owner === 2 && target !== owner) return {ok:false,message:'只能读取本人的推荐'}
      input = {task:'recommendation',person_id:target}
    }
    const signature = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const row = {kind:'plan_jobs',id,owner,status:'running',started_ms:Date.now(),signature}
    // add with an explicit _id claims the only model call for this submission.
    try {
      await jobs.add({data:Object.assign({_id:key},row)})
    } catch (err) {
      const existing = (await ref.get()).data
      if (!existing) throw err
      if (existing.signature !== signature) return {ok:false,message:'请求编号已用于不同的拟方材料'}
      return {ok:true,data:expose(existing)}
    }
    let patch
    try {
      if (recommend) input = await recommendationInput(input.person_id)
      const answer = await generate(input)
      patch = Object.assign({status:'succeeded'},answer)
    } catch (error) {
      patch = {status:'failed',error:String(error.message || '拟方失败').slice(0,1600)}
    }
    await ref.update({data:patch})
    return {ok:true,data:expose(Object.assign(row,patch))}
  } catch (_) {
    return {ok:false,message:'拟方任务存取失败，请用原请求编号查询，并核对 coffee_records 集合与云函数配置'}
  }
}
