'use strict';

const BrewFlow = (() => {
  // Input rows contain seconds from the first pour, cumulative water and cup weight.
  function cupRate(second, cup, previousSecond, previousCup) {
    if (second - previousSecond !== 1 || !Number.isFinite(cup) || !Number.isFinite(previousCup)) return null;
    return Number((cup - previousCup).toFixed(1));
  }

  function prepare(rows, elapsed, target = 0) {
    let maxWeight = Math.max(target, 50), high = 1, low = 0;
    const points = rows.map(([second, water, cup], i) => {
      const prev = rows[i - 1];
      const rate = prev ? cupRate(second, cup, prev[0], prev[2]) : null;
      maxWeight = Math.max(maxWeight, water || 0, cup || 0);
      high = Math.max(high, rate || 0);
      low = Math.min(low, rate || 0);
      return [second, water, cup, rate];
    });
    return {points, xmax: Math.max(30, Math.ceil(elapsed / 30) * 30),
      gramsMax: Math.ceil(maxWeight / 50) * 50, flowMin: Math.floor(low), flowMax: Math.ceil(high)};
  }

  // Each column covers part of its measured one-second interval. Preserve the sign.
  function drawBars(points, x, y, draw) {
    const baseline = y(0);
    for (const [t, , , rate] of points) {
      if (!Number.isFinite(rate) || rate === 0) continue;
      const end = y(rate);
      draw(x(t - 0.83), Math.min(baseline, end), x(t - 0.17) - x(t - 0.83), Math.abs(end - baseline));
    }
  }

  return {cupRate, prepare, drawBars};
})();
if (typeof module !== 'undefined') module.exports = BrewFlow;
