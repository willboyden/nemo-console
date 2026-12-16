// Geometry of a histogram over 0..1 whose bars are stacked by part (addendum 9.18: the top probability of every answer, by question type), with an optional threshold. Pure, unit-tested.
import { linear, niceScale } from './scale.js';
import { plotBox } from './series.js';
const r1 = (v) => Math.round(v * 10) / 10;

/** @param parts [{counts: [n]}] bottom to top;  @param threshold 0..1 or null. Returns {plot, rects: [{pi, i, v, x, y, w, h}], yTicks, xTicks: [{v, x}], cut: x|null, empty}. */
export function stackedHistLayout({ parts, bins, width, height, threshold = null, margin = { l: 40, r: 12, t: 10, b: 34 } }) {
  const plot = plotBox(width, height, margin);
  const sums = Array.from({ length: bins }, (_, i) => parts.reduce((a, p) => a + (p.counts[i] || 0), 0));
  const top = Math.max(0, ...sums);
  const axis = niceScale(0, Math.max(top, 1), 3);
  const y = linear(0, axis.max, plot.y0, plot.y1);
  const x = linear(0, 1, plot.x0, plot.x1);
  const slot = plot.w / bins;
  const rects = [];
  for (let i = 0; i < bins; i++) {
    let base = 0;
    parts.forEach((p, pi) => {
      const v = p.counts[i] || 0;
      if (!v) return;
      const y1 = y(base + v);
      rects.push({ pi, i, v, x: r1(x(i / bins) + 1), w: r1(Math.max(1, slot - 2)), y: r1(y1), h: r1(Math.max(0.8, y(base) - y1)) });
      base += v;
    });
  }
  const xTicks = (width < 420 ? [0, 0.5, 1] : [0, 0.25, 0.5, 0.75, 1]).map((v) => ({ v, x: r1(x(v)) }));
  return { plot, rects, yTicks: axis.ticks.filter(Number.isInteger).map((v) => ({ v, y: r1(y(v)) })), xTicks, cut: threshold == null ? null : r1(x(threshold)), empty: top === 0 };
}
