// 完整过程保留在页面逻辑层。图表只接收四个绘图字段，较长的记录按片段显示，避免单次 setData 过大。
function pageOf(rows,offset=0,size=20) {
  const items = rows.slice(offset,offset+size)
  return {items,first:offset+1,last:offset+items.length,total:rows.length,prev:Math.max(0,offset-size)}
}
function chartPage(samples,offset) {
  const {items,...range} = pageOf(samples,offset,2000)
  return {sampleRange:range,samples:items.map(sample=>{
    const point = {}
    for (const key of ['elapsedS','cupG','waterMl','stage']) {
      if (Number.isFinite(sample?.[key])) point[key]=sample[key]
    }
    return point
  })}
}
module.exports = {pageOf,chartPage}
