'use strict';

const RecipeTuning = (() => {
  const temperatures = Object.freeze([20, ...Array.from({length: 56}, (_, i) => i + 40), 98]);
  const grindSettings = Object.freeze(Array.from({length: 80}, (_, i) => i + 1));

  function adjust(payload, field, value, index) {
    const r = payload.recipe;
    if (field === 'grind' && grindSettings.includes(value) && Number.isInteger(r.grinderSize) && r.grindEnabled !== false) {
      return {...payload, recipe: {...r, grinderSize: value}};
    }
    if (field !== 'temperature' || !temperatures.includes(value) ||
        (index !== undefined && (!Number.isInteger(index) || index < 0 || index >= r.pours.length))) {
      throw Error('请选择有效的研磨档位或分段水温。');
    }
    const pours = r.pours.map((pour, i) => index === undefined || i === index ? {...pour, temperature: value} : pour);
    return {...payload, recipe: {...r, pours}};
  }

  function verifyWater(base, edited) {
    const signature = p => [p.doseGrams, p.recipe.grandWater, p.bypassMl || 0, p.recipe.pours.map(s => s.volume)];
    if (JSON.stringify(signature(base)) !== JSON.stringify(signature(edited))) {
      throw Error('本次微调已锁定粉量、各段水量与旁通量。请恢复原值，或重新拟方。');
    }
  }

  function changes(base, edited) {
    const a = base.recipe, b = edited.recipe, items = [];
    if (a.grinderSize !== b.grinderSize) items.push(`研磨 ${a.grinderSize} → ${b.grinderSize} 档`);
    const temps = r => r.pours.map(p => p.temperature).join('／');
    if (temps(a) !== temps(b)) items.push(`分段水温 ${temps(a)} → ${temps(b)} ℃`);
    return items.length ? '人工微调：' + items.join('，') : '';
  }

  return {temperatures, grindSettings, adjust, verifyWater, changes};
})();
if (typeof module !== 'undefined') module.exports = RecipeTuning;
