// v1.9.8 only gates the branch where v1.9.7 already ranks ③ ahead of ①.
const words = require('./selection-data')
const matches = (text, list) => list.filter(word => text.includes(word))
const patterns = Object.fromEntries(Object.entries(words.patterns).map(([key, re]) => [key, new RegExp(re)]))

function requestedSkeleton(note) {
  const request=(note||'').trim().replace(/[。！!]$/,'').trim()
  if (patterns.request.test(request)) return '①'
  if (patterns.request_more.test(request)) return '③'
  const match=/^(?:请)?(?:换成|换到|改为|改用|切换到|采用|使用|用)?\s*(?:骨架)?\s*([①-⑦]|冰饮|冰冲|[四五45]段)(?:骨架|框架)?$/.exec(request)
  if (!match) return null
  const target=match[1]
  if (target.length===1) return target
  if (target.startsWith('冰')) return '⑥'
  return /^[五5]/.test(target) ? '③' : '①'
}

function primarySkeleton(bean, target, process, washed, estimatedWashed) {
  const ag = Number(bean.ag_color)
  if (!Number.isFinite(ag) || ag < 90 || /冰|陈豆|老豆/.test(target) || bean.roast_age_days >= 90) return null
  const flavor = [bean.flavor,bean.notes].filter(Boolean).join(' ')
  if (washed && matches(process,words.WASHED_STRUCTURE_KEEP).length) return null
  const strong = matches(flavor,words.VETO_STRONG).length
  const soft = matches(flavor,words.VETO_SOFT).length
  const fermented = matches(process,words.HEAVY_FERMENT_MARK).length > 0
  if (strong >= 2 || (strong + soft > 0 && fermented)) return null
  const clean = !strong && !soft && !(washed && fermented) && matches(flavor,words.CLEAN_WORDS).length >= 2
  if (process.includes('日晒') || (process.includes('蜜') && !clean)) return ag >= 95 && clean ? '③' : null
  if (estimatedWashed && (!fermented || ag >= 95)) return '①'
  return clean || (washed && ag >= 95) ? '③' : null
}

function selection(bean, input, release) {
  const goal = [input.goal,input.revision?.note].filter(Boolean).join('。')
  let process = String(bean.process || '').toLowerCase()
  const washed = process.includes('水洗') || (release === 'v1.9.9' && patterns.washed.test(process))
  if (release === 'v1.9.9' && washed) {
    for (const [label,category] of words.WASHED_PROCESS_ALIASES) {
      if (new RegExp('(?:^|[^a-z])'+label).test(process)) process += ' ' + category
    }
  }
  const estimatedWashed = release === 'v1.9.9' && washed && bean.ag_estimated !== false
  const primary = primarySkeleton(bean,goal,process,washed,estimatedWashed)
  if (!primary) return null
  const needsMoreEvidence = primary === '①'
  const candidates = []
  function inspect(source, value, request=false) {
    let text = String(value || '')
    if (needsMoreEvidence) text = text.replace(/[^。！？!?；;\n]*[？?]/g,'')
    const rule = request ? (needsMoreEvidence ? patterns.request_more : patterns.request)
      : (needsMoreEvidence ? patterns.observation_more : patterns.observation)
    const fresh = !needsMoreEvidence && !request && bean.roast_age_days != null && bean.roast_age_days < 7
    for (const sentence of text.split(/[。！？!?；;\n]/)) {
      if (/如果|假如|可能|假设|若|担心|未确认|待验证/.test(sentence)) continue
      for (const part of sentence.split(/[，,]/)) {
        const quote = part.trim()
        if (rule.test(quote) || (fresh && patterns.fresh.test(quote))) {
          candidates.push({source,quote})
        }
      }
    }
  }
  inspect('request',input.revision?.note || input.goal,true)
  const brews = new Set(input.brews.filter(b=>b.bean_id===bean.id && b.status!=='cancelled').map(b=>b.id))
  for (const [kind,rows] of [['feedback',input.feedback],['experience',input.experiences]]) {
    for (const row of rows) {
      if (row.bean_id != null && row.bean_id !== bean.id) continue
      if (brews.has(row.brew_id)) inspect(kind+':'+row.id,row.text)
    }
  }
  return {primary,alternative:primary === '①' ? '③' : '①',candidates}
}

function verify(decision, result, refs) {
  if (!decision) return
  const count = result.payload.recipe.pours.length
  const matchesCount = (result.skeleton === '①' && count === 4) || (result.skeleton === '③' && count === 5)
  if (matchesCount && result.skeleton === decision.primary) return
  if (matchesCount && result.skeleton === decision.alternative && decision.candidates.some(c=>
    refs.some(ref=>ref.source===c.source && ref.excerpt.includes(c.quote)) && result.rationale.some(r=>r.includes(c.quote)))) return
  if (decision.primary === '①') throw Error('水洗 AG 为估值时优先①四段。改用③五段须在理由中引用本杯明确要求或同豆品饮依据，并引用对应来源。请重新拟方。')
  throw Error('本豆优先③五段。改用①四段须在理由中引用本杯明确要求或同豆具体反证，并引用对应来源。请重新拟方。')
}
module.exports = {selection,verify,requestedSkeleton}
