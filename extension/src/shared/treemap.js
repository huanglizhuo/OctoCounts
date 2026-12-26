// Pure squarified treemap layout and helpers for the extension's Structure view.
// Coordinates are normalized 0..100 percentages so callers position tiles with
// percentages (never animated layout properties).

export function nodeKey(node, index) {
  return `${node.path || '(root)'}::${node.name}::${index}`;
}

export function nodeMetric(node, metric) {
  if (metric === 'files') return node.stats?.files ?? 0;
  const code = node.stats?.code ?? 0;
  return code > 0 ? code : (node.stats?.lines ?? 0);
}

export function canDrill(node) {
  return !node?.isOther && Boolean(node?.children?.length);
}

export function findTrail(root, targetPath) {
  if (!root) return [];
  if (!targetPath) return [root];
  const segments = String(targetPath).split('/').filter(Boolean);
  const trail = [root];
  let current = root;
  let prefix = '';
  for (const segment of segments) {
    prefix = prefix ? `${prefix}/${segment}` : segment;
    const next = current.children?.find(child => !child.isOther && child.path === prefix);
    if (!next) break;
    trail.push(next);
    current = next;
  }
  return trail;
}

export function layoutTreemap(items, width = 100, height = 100) {
  const positive = items.filter(item => item.value > 0).sort((a, b) => b.value - a.value);
  const totalValue = positive.reduce((sum, item) => sum + item.value, 0);
  if (totalValue <= 0 || width <= 0 || height <= 0) return [];

  const totalArea = width * height;
  const scaled = positive.map(item => ({ ...item, area: (item.value / totalValue) * totalArea }));

  const rects = [];
  let x = 0;
  let y = 0;
  let w = width;
  let h = height;
  let idx = 0;

  const worstAspect = (row, side) => {
    if (row.length === 0 || side <= 0) return Infinity;
    const sum = row.reduce((acc, item) => acc + item.area, 0);
    const maxA = row[0].area;
    const minA = row[row.length - 1].area;
    const s2 = side * side;
    return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
  };

  while (idx < scaled.length) {
    const shortSide = Math.min(w, h);
    if (shortSide <= 0.0001) break;
    const row = [scaled[idx]];
    idx += 1;
    while (idx < scaled.length) {
      const candidate = [...row, scaled[idx]];
      if (worstAspect(candidate, shortSide) <= worstAspect(row, shortSide)) {
        row.push(scaled[idx]);
        idx += 1;
      } else {
        break;
      }
    }

    const rowArea = row.reduce((acc, item) => acc + item.area, 0);
    const horizontal = w >= h;
    if (horizontal) {
      const stripW = h > 0 ? rowArea / h : 0;
      let cursorY = y;
      for (const item of row) {
        const itemH = stripW > 0 ? item.area / stripW : 0;
        rects.push({ node: item.node, key: item.key, x, y: cursorY, w: stripW, h: itemH, value: item.value, color: item.color, ink: item.ink });
        cursorY += itemH;
      }
      x += stripW;
      w = Math.max(0, w - stripW);
    } else {
      const stripH = w > 0 ? rowArea / w : 0;
      let cursorX = x;
      for (const item of row) {
        const itemW = stripH > 0 ? item.area / stripH : 0;
        rects.push({ node: item.node, key: item.key, x: cursorX, y, w: itemW, h: stripH, value: item.value, color: item.color, ink: item.ink });
        cursorX += itemW;
      }
      y += stripH;
      h = Math.max(0, h - stripH);
    }
  }

  return rects;
}

function parseHex(hex) {
  const value = String(hex || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(value)) {
    return [0, 1, 2].map(i => parseInt(value[i] + value[i], 16));
  }
  if (!/^[0-9a-f]{6}$/i.test(value)) return null;
  return [0, 2, 4].map(i => parseInt(value.slice(i, i + 2), 16));
}

function luminance(rgb) {
  const [r, g, b] = rgb.map(v => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(l1, l2) {
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

const DARK_INK = [11, 17, 13];
const LIGHT_INK = [248, 250, 252];

export function inkForColor(hex) {
  const rgb = parseHex(hex);
  if (!rgb) return '#f8fafc';
  const l = luminance(rgb);
  return contrast(l, luminance(DARK_INK)) >= contrast(l, luminance(LIGHT_INK)) ? '#0b110d' : '#f8fafc';
}

const DARK_CANVAS = luminance([13, 17, 23]); // #0d1117

// Very dark language colours (JSON, C, Lua…) vanish on a dark page: mix towards
// white until they reach 3:1. Colours that already do are returned untouched.
export function readableOnDark(hex) {
  let rgb = parseHex(hex);
  if (!rgb || contrast(luminance(rgb), DARK_CANVAS) >= 3) return hex;
  while (contrast(luminance(rgb), DARK_CANVAS) < 3) rgb = rgb.map(v => Math.ceil(v + (255 - v) * 0.05));
  return `#${rgb.map(v => v.toString(16).padStart(2, '0')).join('')}`;
}
