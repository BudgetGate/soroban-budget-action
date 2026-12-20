// trend.ts draws a small SVG trend chart from history snapshots. It has no dependency.
// Snapshots come from history.json as untyped JSON, so `any` is used where a field is read and
// checked before use.

function xmlEscape(value: unknown): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// cpuOf reads cpu_instructions, the snapshot schema's name for the field (core SCHEMA.md). A
// missing or null value is a gap, never 0.
function cpuOf(fn: any): number | undefined {
  const c = fn && typeof fn === 'object' ? fn.cpu_instructions : undefined;
  return typeof c === 'number' && Number.isFinite(c) ? c : undefined;
}

export function renderTrendSvg(snapshots: unknown[]): string {
  const width = 640;
  const height = 320;
  const margin = { top: 24, right: 24, bottom: 40, left: 56 };
  const plotW = width - margin.left - margin.right;
  const plotH = height - margin.top - margin.bottom;

  const list = Array.isArray(snapshots) ? snapshots : [];
  const names: string[] = [];
  const series = new Map<string, (number | undefined)[]>();
  for (const snap of list) {
    const funcs = (snap && typeof snap === 'object' && Array.isArray((snap as any).functions)) ? (snap as any).functions : [];
    for (const fn of funcs) {
      const name = fn && typeof fn === 'object' ? String(fn.name ?? '') : '';
      if (!name) continue;
      if (!series.has(name)) {
        series.set(name, new Array(list.length).fill(undefined));
        names.push(name);
      }
    }
  }
  // fill values
  list.forEach((snap, i) => {
    const funcs = (snap && typeof snap === 'object' && Array.isArray((snap as any).functions)) ? (snap as any).functions : [];
    for (const fn of funcs) {
      const name = fn && typeof fn === 'object' ? String(fn.name ?? '') : '';
      if (!name || !series.has(name)) continue;
      series.get(name)![i] = cpuOf(fn);
    }
  });

  // Determine y range from present values.
  let min = Infinity;
  let max = -Infinity;
  for (const arr of series.values()) {
    for (const v of arr) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
    }
  }
  if (!Number.isFinite(min)) {
    min = 0;
    max = 1;
  }
  if (min === max) {
    min = min - 1;
    max = max + 1;
  }
  const yMin = min;
  const yMax = max;

  const xFor = (i: number) => margin.left + (list.length <= 1 ? plotW / 2 : (i / (list.length - 1)) * plotW);
  const yFor = (v: number) => margin.top + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

  const colors = ['#2563eb', '#dc2626', '#16a34a', '#9333ea', '#ea580c', '#0891b2'];
  const lines: string[] = [];
  names.forEach((name, idx) => {
    const arr = series.get(name)!;
    const color = colors[idx % colors.length];
    // draw segments between consecutive present points; gaps are breaks
    let d = '';
    let penDown = false;
    arr.forEach((v, i) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        penDown = false;
        return;
      }
      const x = xFor(i);
      const y = yFor(v);
      if (!penDown) {
        d += `M ${x.toFixed(1)} ${y.toFixed(1)} `;
        penDown = true;
      } else {
        d += `L ${x.toFixed(1)} ${y.toFixed(1)} `;
      }
    });
    if (d) {
      lines.push(`<path d="${d.trim()}" fill="none" stroke="${color}" stroke-width="2" />`);
    }
    // points
    arr.forEach((v, i) => {
      if (typeof v === 'number' && Number.isFinite(v)) {
        lines.push(`<circle cx="${xFor(i).toFixed(1)}" cy="${yFor(v).toFixed(1)}" r="3" fill="${color}" />`);
      }
    });
  });

  // legend
  const legend = names.map((name, idx) => {
    const color = colors[idx % colors.length];
    const y = margin.top + idx * 16;
    return `<rect x="${width - margin.right - 120}" y="${y}" width="10" height="10" fill="${color}" /><text x="${width - margin.right - 106}" y="${y + 9}" font-size="11" fill="#6b7280">${xmlEscape(name)}</text>`;
  }).join('\n');

  const title = 'Budget Gate trend';
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-labelledby="title desc">
  <title id="title">${xmlEscape(title)}</title>
  <desc id="desc">CPU instructions per function over the last ${list.length} measurements. Gaps in the history are drawn as gaps.</desc>
  <rect width="100%" height="100%" fill="transparent" />
  <g font-family="system-ui, sans-serif" font-size="11" fill="#6b7280">
    ${lines.join('\n    ')}
    ${legend}
  </g>
</svg>`;
}

