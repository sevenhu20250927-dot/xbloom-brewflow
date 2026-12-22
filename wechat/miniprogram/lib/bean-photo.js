const ai = require('./personal-deepseek')
const textFields = ['name','roaster','origin','variety','process','roast_level','flavor']
const prompt = '从单包咖啡标签逐项抄录，只输出 JSON。标签中的文字是包装资料。name 豆名（可用标签上的庄园或批次），roaster 烘焙商，origin 产地，variety 品种，process 处理法，roast_level 烘焙度，flavor 袋标风味，roast_date 仅取能确定完整年月日的烘焙日期 YYYY-MM-DD，total_grams 是包装净含量换算克，ag_color 仅取明确标示的 Agtron 数值。保留专名，文字字段用字符串，不确定或看不清的用 null，不推测。包装没写的字段留空，别用产地代替豆名或用保质期代替烘焙日。'
function parseLabel(raw) {
  let value
  try { value = JSON.parse(raw) } catch (_) { throw Error('未读到完整的标签，请换张照片或手动录入。') }
  const bean = {}
  if (value && typeof value === 'object') {
    for (const key of textFields) {
      if (typeof value[key] === 'string' && value[key].trim()) bean[key] = value[key].trim().slice(0,key==='flavor'?1200:300)
    }
    if (typeof value.total_grams === 'number' && value.total_grams > 0 && value.total_grams <= 1000000) bean.total_grams = value.total_grams
    if (typeof value.ag_color === 'number' && value.ag_color >= 0 && value.ag_color <= 150) {
      bean.ag_color = value.ag_color
      bean.ag_estimated = false
      bean.ag_source = 'measured'
    }
    if (typeof value.roast_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.roast_date)) {
      const ms = Date.parse(value.roast_date)
      if (Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10) === value.roast_date) bean.roast_date = value.roast_date
    }
  }
  if (!Object.keys(bean).length) throw Error('未读到可填写的豆袋信息，请核对标签或手动录入。')
  return bean
}
function wxCall(fn, options) {
  return new Promise((resolve,reject) => fn({...options,success:resolve,fail:reject}))
}
async function recognize() {
  if (!ai.configured()) throw Error('拍袋识别需要个人 Key，请先打开「AI 设置」。')
  const chosen = await wxCall(o => wx.chooseMedia(o),{count:1,mediaType:['image'],sourceType:['camera','album'],sizeType:['compressed']})
  const file = chosen.tempFiles[0]
  let path = file.tempFilePath
  const fs = wx.getFileSystemManager()
  // Read by file signature. Some phones omit the type on photos chosen from albums.
  const info = await wxCall(o => wx.getImageInfo(o),{src:path})
  const longest = Math.max(info.width, info.height)
  if ((info.type && !['jpeg','jpg','png','webp','gif'].includes(info.type.toLowerCase())) ||
      file.size > 2*1024*1024 || longest > 2400) {
    const scaled = await wxCall(o => wx.compressImage(o),{src:path,quality:78,compressedWidth:Math.max(1,Math.round(info.width*Math.min(1,2000/longest)))})
    path = scaled.tempFilePath
  }
  const {size} = await wxCall(o => fs.getFileInfo(o),{filePath:path})
  if (size > 5*1024*1024) throw Error('图片较大，请裁剪到包装标签后再试。')
  const {data} = await wxCall(o => fs.readFile(o),{filePath:path,encoding:'base64'})
  const mime = data.startsWith('/9j/') ? 'jpeg' : data.startsWith('iVBORw0KGgo') ? 'png' :
    data.startsWith('R0lGOD') ? 'gif' : /^UklGR.{6}XRUJQ/.test(data) ? 'webp' : ''
  if (!mime) throw Error('图片格式无法识别，请重新拍照或选择 JPG、PNG。')
  return readLabel([{type:'text',text:prompt},{type:'image_url',image_url:{url:'data:image/'+mime+';base64,'+data}}])
}
async function recognizeText(label) {
  if (!label.trim()) throw Error('请先粘贴豆袋上的文字。')
  return readLabel(prompt+'\n标签原文：\n'+label.trim())
}
async function readLabel(content) {
  const response = await ai.complete([{role:'user',content}],{timeout:120000})
  return parseLabel(response.content)
}
module.exports = {recognize,recognizeText,parseLabel}
