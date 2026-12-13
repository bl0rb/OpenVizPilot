/** Nur eindeutige Zahlen mit gleicher Einheit. Mehrdeutige Formate bleiben als Tabelle stehen. */
export function chartSeries(rows: string[][]) {
  if (rows.length < 2 || rows.length > 24) return;
  const labels = new Set<string>();
  const points: { label: string; value: number; text: string }[] = [];
  let unit: string | undefined;
  for (const row of rows) {
    if (row.length !== 2) return;
    const label = row[0]!.trim();
    const text = row[1]!.trim();
    const match = /^([+−-]?\d+(?:\.\d+)?)\s*(%|€|\$|£|EUR|USD|GBP)?$/.exec(text);
    if (!label || label.length > 80 || labels.has(label) || /^(summe|gesamt|total|grand total)$/i.test(label) || !match || text.length > 20) return;
    const suffix = match[2] ?? '';
    if (unit !== undefined && unit !== suffix) return;
    unit = suffix;
    labels.add(label);
    const value = Number(match[1]!.replace('−', '-'));
    if (!Number.isFinite(value)) return;
    points.push({ label, value, text });
  }
  const min = Math.min(0, ...points.map(p => p.value));
  const max = Math.max(0, ...points.map(p => p.value));
  if (min === max || points.some(p => p.text.length > 12)) return;
  const trend = points.length >= 3 && points.every(({ label }, i) =>
    /^(?:19|20)\d\d(?:-(?:0[1-9]|1[012])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.test(label)
    && (!i || (label.length === points[0]!.label.length && label > points[i - 1]!.label)));
  return { points, min, max, trend };
}

/** Die Grafik stammt ausschließlich aus der sichtbaren Tabelle. Kein HTML oder SVG aus der Antwort übernehmen. */
export function addCharts(root: HTMLElement) {
  for (const table of Array.from(root.querySelectorAll('table')).slice(0, 4)) {
    if (table.previousElementSibling?.classList.contains('ovp-chart') || table.rows.length > 25 ||
        table.tHead?.rows[0]?.cells.length !== 2 || table.tBodies.length !== 1 || table.querySelector('[rowspan],[colspan],table')) continue;
    const series = chartSeries(Array.from(table.tBodies[0]!.rows, row => Array.from(row.cells, cell => cell.textContent ?? '')));
    if (!series) continue;
    const { points, min, max, trend } = series;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ovp-chart');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('viewBox', '0 0 360 ' + (trend ? 162 : 36 + points.length * 25));
    function draw(tag: string, attrs: Record<string, number | string>, text?: string) {
      const node = document.createElementNS(svg.namespaceURI, tag);
      for (const [key, val] of Object.entries(attrs)) node.setAttribute(key, String(val));
      if (text !== undefined) node.textContent = text;
      svg.append(node);
      return node;
    }
    const title = table.tHead.rows[0]!.cells[1]!.textContent ?? '';
    if (title.length > 42) continue;
    draw('text', { x: 8, y: 19, 'font-weight': 600 }, title);
    const fraction = (v: number) => (v - min) / (max - min);
    if (trend) {
      const x = (i: number) => 48 + 264 * i / (points.length - 1);
      const y = (v: number) => 130 - 88 * fraction(v);
      draw('line', { x1: 48, x2: 312, y1: y(0), y2: y(0), stroke: 'currentColor', opacity: .35 });
      draw('polyline', { points: points.map((p, i) => x(i) + ',' + y(p.value)).join(' '), stroke: 'var(--accent)', 'stroke-width': 2.5, fill: 'none' });
      points.forEach((p, i) => {
        const dot = draw('circle', { cx: x(i), cy: y(p.value), r: 4, fill: 'var(--accent)' });
        dot.append(draw('title', {}, p.label + ' · ' + p.text));
        if (i === 0 || i === points.length - 1) {
          draw('text', { x: x(i), y: 153, 'text-anchor': 'middle' }, p.label);
          draw('text', { x: x(i), y: y(p.value) - 9, 'text-anchor': 'middle' }, p.text);
        }
      });
    } else {
      const x = (v: number) => 118 + 146 * fraction(v);
      draw('line', { x1: x(0), x2: x(0), y1: 29, y2: 29 + points.length * 25, stroke: 'currentColor', opacity: .35 });
      points.forEach((p, i) => {
        const y = 41 + i * 25;
        draw('text', { x: 8, y: y + 4 }, p.label.length > 13 ? p.label.slice(0, 12) + '…' : p.label);
        const bar = draw('rect', { x: Math.min(x(0), x(p.value)), y: y - 7, width: Math.abs(x(p.value) - x(0)), height: 14, rx: 3, fill: p.value < 0 ? '#c46338' : 'var(--accent)' });
        bar.append(draw('title', {}, p.label + ' · ' + p.text));
        draw('text', { x: 352, y: y + 4, 'text-anchor': 'end' }, p.text);
      });
    }
    table.before(svg);
  }
}
