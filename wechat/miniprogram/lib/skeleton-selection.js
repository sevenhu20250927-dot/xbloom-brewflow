// v1.9.8 only gates the branch where v1.9.7 already ranks ③ ahead of ①.
const words = require('./selection-data')
const matches = (text, list) => list.filter(word => text.includes(word))
const patterns = Object.fromEntries(Object.entries(words.patterns).map(([key, re]) => [key, new RegExp(re)]))

const skeletonIds = '①②③④⑤⑥⑦'

function skeletonCommand(clause) {
  let command = clause.replace(/\s+/g,'')
    .replace(/^(?:这一?杯|本杯|这次|本次|我想要|我想|我要的是|我要|我希望|帮我|请|直接|手动)+/,'')
    .replace(/(?:试一试|试试|吧)$/,'')
  // A plain digit is a skeleton number only if the instruction names a skeleton.
  if (/骨架|框架/.test(command)) {
    command = command.replace(/骨架|框架/g,'')
      .replace(/[１-７]/g,n=>String(n.charCodeAt(0)-0xff10))
      .replace(/第?([1-7一二三四五六七])号?(?!段)/g,(_,n)=>
        skeletonIds[(Number(n) || '一二三四五六七'.indexOf(n)+1)-1])
  }
  if (patterns.request.test(command)) return '①'
  if (patterns.request_more.test(command)) return '③'
  // The source in “从①改到③” is optional. Only the destination controls the draft.
  const destination = command.replace(/^(?:把|将)/,'')
    .replace(/^(?:从|由)?(?:[①-⑦]|[四五45]段)(?=(?:手动)?(?:改|换|切|调|修))/,'')
  const match = /^(?:手动)?(?:(?:改|换|切换?|调整?|修正|修改)(?:回|为|成|到|至|用|走)?|采用|使用|用|走|选用?)?([①-⑦]|冰饮|冰冲|[四五45]段(?:注水|冲煮|萃取)?)$/.exec(destination)
  if (!match) return null
  const target = match[1]
  if (skeletonIds.includes(target)) return target
  if (target.startsWith('冰')) return '⑥'
  return /^[五5]/.test(target) ? '③' : '①'
}

function requestedSkeleton(note) {
  const targets = new Set()
  for (const sentence of (note || '').split(/[。！!；;\n]/)) {
    if (/[？?]|如果|假如|假设|是否|要不要|能不能|可不可以/.test(sentence)) continue
    for (const clause of sentence.split(/[，,]/)) {
      const target = skeletonCommand(clause)
      if (target) targets.add(target)
    }
  }
  return targets.size === 1 ? [...targets][0] : null
}

function matchesSkeleton(target, id, payload) {
  const [min,max] = words.SKELETON_SEGMENTS[target]
  const count = payload.recipe.pours.length
  return target === id && count >= min && count <= max
}

// 只把明确的器材指令转成选型依据。处理法限定词与指令一起读取，
// 避免把「日晒，使用四段」的后半句误用到水洗豆。
function equipmentRules(notes, process) {
  if (!notes) return []
  const method = (process.includes('水洗') || patterns.washed.test(process.toLowerCase())) ? '水洗' :
    /日晒|natural/i.test(process) ? '日晒' : /蜜处理|蜜處理|honey/i.test(process) ? '蜜处理' : ''
  const rules = []
  for (const kind of ['grinder','dripper']) {
    const item = notes[kind]
    if (typeof item?.note !== 'string' || typeof item.name !== 'string') continue
    const name = item.name.replace(/\s+/g,'').toLowerCase()
    for (const sentence of item.note.trim().slice(0,500).split(/[。！!；;\n]/)) {
      if (/[？?]|假设|假如|是否|要不要|能不能|可不可以|除非|(?:如果|若)(?!是?(?:水洗|日晒|蜜处理))/.test(sentence)) continue
      const clauses = sentence.trim().split(/[，,](?=\s*(?:(?:如果|若)是?|针对|对于)?(?:水洗|日晒|蜜处理))/)
      for (const part of clauses) {
        const excerpt = part.trim()
        let text = excerpt.replace(/\s+/g,'')
        if (name && text.toLowerCase().startsWith(name)) text = text.slice(name.length).replace(/^[：:，,]/,'')
        const condition = /^(?:(?:如果|若)是?|针对|对于)?(水洗|日晒|蜜处理)(?:处理)?(?:豆子?)?时?[：:，,]?/.exec(text)
        if (condition && condition[1] !== method) continue
        const command = text.slice(condition?.[0].length || 0).replace(/^(?:默认|必须|一律|统一|固定|都)/,'').replace(/段式/,'段')
        const targets = command.split(/[，,]/).map(skeletonCommand)
        if (!targets[0] || (!condition && targets.includes(null))) continue
        for (const target of new Set(targets.filter(Boolean))) {
          rules.push({source:'equipment:'+kind,title:item.name.slice(0,40)+' · 器材规则',excerpt,target})
        }
      }
    }
  }
  return rules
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
module.exports = {selection,verify,requestedSkeleton,matchesSkeleton,equipmentRules}
