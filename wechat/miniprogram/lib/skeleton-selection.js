const words = require('./selection-data')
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

const vocabulary = Object.entries(words.lexicon).flatMap(([group,terms])=>terms.map(term=>({group,term})))
  .sort((a,b)=>b.term.length-a.term.length)
const negative = /没有|不难|无需|不需要|不必|未出现|未发现|不存在|不带|不含|不(?:是|算|太|明显|强|重)|无|未见|并非|假如|如果|可能|担心|待验证|是否|[?？]|\b(?:no|not|without)\b/i
function affirmative(text) {
  return String(text||'').split(/[，,、。；;！!\n]|但是|不过|但/).filter(s=>!negative.test(s))
}
function sensory(bean) {
  const text=affirmative([bean.flavor,bean.notes].join('。')).join('，').toLowerCase()
  let rest=text
  const terms=[]
  for (const {group,term} of vocabulary) {
    const key=term.toLowerCase()
    if (!rest.includes(key)) continue
    rest=rest.split(key).join(' ')
    terms.push({group,term})
  }
  const aroma='(?:酒糟|酒酿|醪糟|酒精|发酵(?:果香|气息|味|风味|感|香)|酵感|酒香)'
  const strong=new RegExp('(?:浓烈|强烈|刺鼻|很重|强劲|浓重|重度)的?'+aroma+'|'+aroma+'[^，]{0,5}(?:浓烈|强烈|很重|盖过|压过|主导|贯穿|刺鼻)|(?:strong|intense|dominant) (?:alcohol|fermented|fermentation)|重发酵风味|发酵盖过主体|酒糟味刺鼻').test(text)
  const body=strong && new RegExp(aroma+'[^，]{0,8}(?:贯穿|盖过|压过|主导|掩盖|渗入|融入)').test(text)
  const hint=terms.some(t=>t.group==='明确酒香或发酵风味') || /酒渍|果酒|winey|fermented|rum aroma/.test(text)
  return {terms,fermentation:strong?'强':hint?'有提示，强度待定':'未确认',body,cleanliness:'待实杯确认'}
}

function isHoney(bean) {
  return /蜜处理|蜜處理|红蜜|黄蜜|黑蜜|白蜜|^蜜$|honey/i.test(bean.process||'')
}
function methodOf(bean) {
  const p=bean.process||''
  if (isHoney(bean)) {
    const style=affirmative(bean.flavor).join(' ')
    const light=/花茶为主|茶汤|轻盈|清晰酸质|酸质清晰|偏水洗|tea.like/i.test(style)
    const full=/成熟果甜|果汁感|饱满|偏日晒|juicy|full.bodied/i.test(style)
    return light===full?'蜜处理待辨':light?'水洗':'日晒'
  }
  if (/日晒|自然干燥|\bnatural\b|dry process/i.test(p)) return '日晒'
  return /水洗|\bwashed\b/i.test(p)?'水洗':'未知'
}

function selection(bean,input) {
  const method=methodOf(bean), profile=sensory(bean)
  const confirmed=['measured','label'].includes(bean.ag_source)
  const ag=confirmed?Number(bean.ag_color):null
  const candidates=[]
  function inspect(source,value) {
    for (const sentence of affirmative(value)) {
      const quote=sentence.trim()
      if (!quote) continue
      if (patterns.observation_more.test(quote) || /难萃取|难萃出|需要提高萃取率|五段(?:明显)?更甜|四段.*欠萃/.test(quote))
        candidates.push({source,quote,target:'③'})
      if (patterns.observation.test(quote) || /滞流|堵塞|积水|五段.*(?:尾杂|涩重)/.test(quote) ||
          bean.roast_age_days!=null && bean.roast_age_days<7 && patterns.fresh.test(quote))
        candidates.push({source,quote,target:'①'})
    }
  }
  inspect('bean:'+bean.id,bean.brew_notes)
  for (const [kind,rows] of [['feedback',input.feedback],['experience',input.experiences]]) {
    for (const row of rows||[]) {
      if (!input.brews.some(b=>b.id===row.brew_id && b.bean_id===bean.id && b.status==='completed' && !b.observations?.curve_snapshot?.flags?.length)) continue
      inspect(kind+':'+row.id,row.note || row.text)
    }
  }
  const more=candidates.find(c=>c.target==='③'), risk=candidates.find(c=>c.target==='①')
  const high=ag>=95 && ['日晒','水洗'].includes(method)
  const ordinary=method==='水洗' && ag>=90 && ag<95
  const strong=profile.fermentation==='强'
  const open=!ordinary && !high && !risk && !more && !strong && !(confirmed && ag<90)
  let primary='①',reason='①四段和③五段并列，资料不足，暂以四段校准。'
  if (high && method==='日晒' && !strong) { primary='③'; reason='日晒表达且 AG 已确认达到 95，优先五段。' }
  else if (risk) reason='注意同豆反证「'+risk.quote+'」，优先四段。'
  else if (strong) reason='风味明确显示强酵感，优先四段，复核余韵。'
  else if (more || high) { primary='③'; reason=more?'同豆依据「'+more.quote+'」支持五段。':'水洗表达且已确认高 AG，优先五段。' }
  else if (confirmed && ag<90) reason='当前烘焙信息支持四段起步，关注后段苦涩。'
  else if (ordinary) reason='水洗表达且 AG 已确认在 90 至不足 95，尚无明确难萃依据，优先四段。'
  const alternative=primary==='①'?'③':'①'
  return {primary,alternative,open,method,profile,reason,candidates,
    unknowns:[!confirmed?'AG 未确认':'',method==='蜜处理待辨'?'蜜处理表达待确认':''].filter(Boolean)}
}

function verify(decision,result,refs) {
  if (!decision) return
  if (result.skeleton===decision.primary || decision.open && result.skeleton===decision.alternative) return
  if (result.skeleton===decision.alternative && decision.candidates.some(c=>c.target===decision.alternative &&
    refs.some(ref=>ref.source===c.source && ref.excerpt.includes(c.quote)) && result.rationale.some(r=>r.includes(c.quote)))) return
  throw Error('本豆优先'+decision.primary+'。调整选型请引用可核对的同豆依据或明确指定骨架。')
}
module.exports = {selection,verify,requestedSkeleton,matchesSkeleton,equipmentRules,sensory,methodOf,isHoney,affirmative}
