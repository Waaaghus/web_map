const STORAGE_KEY = 'vpi_tactical_plan_v1';

const COLORS = [
  '#e0483e', // алый
  '#3b82f6', // синий
  '#22c55e', // зелёный
  '#eab308', // золотой
  '#a855f7', // пурпурный
  '#f8fafc', // белый
  '#1e293b'  // тёмный
];

const DEFAULT_MARKERS = [
  { id: 'army', label: 'Армия', icon: '' },
  { id: 'fleet', label: 'Флот', icon: '' },
  { id: 'fort', label: 'Крепость', icon: '' },
  { id: 'battle', label: 'Битва', icon: '' }
];

const TOOLS = [
  { id: 'brush', icon: '✏️', label: 'Кисть', hint: 'Зажмите ЛКМ и рисуйте свободную линию.' },
  { id: 'arrow', icon: '↗️', label: 'Стрелка', hint: 'Зажмите ЛКМ и проведите свободную стрелку наступления.' },
  { id: 'line', icon: '📏', label: 'Ломаная', hint: 'Кликайте точки ломаной. Двойной клик или Enter — завершить.' },
  { id: 'polygon', icon: '⬠', label: 'Зона', hint: 'Кликайте углы зоны/котла. Двойной клик или Enter — замкнуть.' },
  { id: 'marker', icon: '🚩', label: 'Маркер', hint: 'Выберите обозначение и цвет, затем кликните по карте.' },
  { id: 'text', icon: '🔤', label: 'Текст', hint: 'Кликните на карту, введите подпись и нажмите Enter.' },
  { id: 'eraser', icon: '🧹', label: 'Ластик', hint: 'Зажмите ЛКМ и проведите линию по объектам, которые нужно стереть.' }
];

const tabState = {
  open: false,
  tool: 'arrow',
  color: COLORS[0],
  width: 3.5,
  markers: [...DEFAULT_MARKERS],
  markerKind: 'army',
  markerBaseCanvases: {}, // исходные силуэты 64x64 для перекраски
  visible: true,
  items: [],
  undoStack: [],
  redoStack: [],
  draftPts: [],
  cursorLngLat: null,
  isDraggingStroke: false,
  eraserSnapshot: null,
  eraserChanged: false,
  map: null,
  layersReady: false
};

/* ========================= Уведомления и сохранение ========================= */

function showToast(msg, ms = 2400) {
  let el = document.getElementById('vpi-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'vpi-toast';
    el.className = 'vpi-toast';
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(el._timer);
  el._timer = setTimeout(() => {
    el.style.opacity = '0';
  }, ms);
}

function saveToStorage() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tabState.items));
  } catch (e) {
    console.warn('Не удалось сохранить планшет в localStorage:', e);
  }
}

function loadFromStorage() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) tabState.items = parsed;
  } catch (e) {
    console.warn('Ошибка чтения плана из localStorage:', e);
  }
}

function pushHistory(snapshotStr = null) {
  tabState.undoStack.push(snapshotStr ?? JSON.stringify(tabState.items));
  if (tabState.undoStack.length > 60) tabState.undoStack.shift();
  tabState.redoStack = [];
}

function undo() {
  if (tabState.draftPts.length > 0 && !tabState.isDraggingStroke) {
    tabState.draftPts.pop();
    renderDraftPreview();
    return;
  }
  if (!tabState.undoStack.length) return;
  tabState.redoStack.push(JSON.stringify(tabState.items));
  tabState.items = JSON.parse(tabState.undoStack.pop());
  tabState.draftPts = [];
  saveToStorage();
  renderTabletLayers();
  showToast('Действие отменено', 1100);
}

function redo() {
  if (!tabState.redoStack.length) return;
  tabState.undoStack.push(JSON.stringify(tabState.items));
  tabState.items = JSON.parse(tabState.redoStack.pop());
  tabState.draftPts = [];
  saveToStorage();
  renderTabletLayers();
  showToast('Действие возвращено', 1100);
}

/* ========================= Геометрия и пересечения ========================= */

function computeArrowBearingFromPath(map, coords) {
  if (!coords || coords.length < 2) return 0;
  const tipLngLat = coords[coords.length - 1];
  const tipPx = map.project(tipLngLat);

  let refPx = map.project(coords[coords.length - 2]);
  for (let i = coords.length - 2; i >= 0; i--) {
    const p = map.project(coords[i]);
    refPx = p;
    if (Math.hypot(tipPx.x - p.x, tipPx.y - p.y) >= 14) break;
  }

  const dx = tipPx.x - refPx.x;
  const dy = tipPx.y - refPx.y;
  if (Math.hypot(dx, dy) < 0.5) return 0;
  return (Math.atan2(dx, -dy) * 180) / Math.PI;
}

function simplifyCoords(pts, tolerance = 0.001) {
  if (pts.length <= 2) return pts;
  let maxDist = 0;
  let index = 0;
  const [x1, y1] = pts[0];
  const [x2, y2] = pts[pts.length - 1];
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;

  for (let i = 1; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i];
    let dist;
    if (lenSq === 0) {
      dist = Math.hypot(x0 - x1, y0 - y1);
    } else {
      const t = Math.max(0, Math.min(1, ((x0 - x1) * dx + (y0 - y1) * dy) / lenSq));
      dist = Math.hypot(x0 - (x1 + t * dx), y0 - (y1 + t * dy));
    }
    if (dist > maxDist) {
      maxDist = dist;
      index = i;
    }
  }

  if (maxDist > tolerance) {
    const left = simplifyCoords(pts.slice(0, index + 1), tolerance);
    const right = simplifyCoords(pts.slice(index), tolerance);
    return left.slice(0, -1).concat(right);
  }
  return [pts[0], pts[pts.length - 1]];
}

function pointToSegmentDist(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function segmentsDist(a, b, c, d) {
  const ccw = (p1, p2, p3) => (p3.y - p1.y) * (p2.x - p1.x) > (p2.y - p1.y) * (p3.x - p1.x);
  if (ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d)) return 0;
  return Math.min(
    pointToSegmentDist(a, c, d),
    pointToSegmentDist(b, c, d),
    pointToSegmentDist(c, a, b),
    pointToSegmentDist(d, a, b)
  );
}

function pointInPolygonPx(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y;
    const xj = ring[j].x, yj = ring[j].y;
    const intersect = ((yi > pt.y) !== (yj > pt.y)) &&
      (pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-9) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function doesStrokeIntersectItem(map, eraserPts, item) {
  if (!eraserPts.length) return false;
  const ePx = eraserPts.map(ll => map.project(ll));
  const eSegs = [];
  if (ePx.length === 1) {
    eSegs.push([ePx[0], ePx[0]]);
  } else {
    for (let i = 0; i < ePx.length - 1; i++) eSegs.push([ePx[i], ePx[i + 1]]);
  }

  const hitRadius = Math.max(7, (item.width || 3.5) + 4);

  if (item.type === 'marker' && item.coord) {
    const c = map.project(item.coord);
    return eSegs.some(([a, b]) => pointToSegmentDist(c, a, b) <= 18);
  }

  if (item.type === 'text' && item.coord) {
    const c = map.project(item.coord);
    return eSegs.some(([a, b]) => pointToSegmentDist(c, a, b) <= 22);
  }

  if ((item.type === 'brush' || item.type === 'arrow' || item.type === 'line') && item.coords?.length >= 2) {
    const pts = item.coords.map(ll => map.project(ll));
    for (let i = 0; i < pts.length - 1; i++) {
      for (const [ea, eb] of eSegs) {
        if (segmentsDist(pts[i], pts[i + 1], ea, eb) <= hitRadius) return true;
      }
    }
    return false;
  }

  if (item.type === 'polygon' && item.coords?.length >= 3) {
    const ring = item.coords.map(ll => map.project(ll));
    if (ePx.some(p => pointInPolygonPx(p, ring))) return true;
    for (let i = 0; i < ring.length; i++) {
      const next = ring[(i + 1) % ring.length];
      for (const [ea, eb] of eSegs) {
        if (segmentsDist(ring[i], next, ea, eb) <= hitRadius) return true;
      }
    }
    return false;
  }

  return false;
}

/* ==================== Иконки и динамическая перекраска маркеров ==================== */

function buildBuiltinMarkerCanvas(kind) {
  const s = 64;
  const c = document.createElement('canvas');
  c.width = s; c.height = s;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = '#ffffff';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.lineWidth = 5;

  if (kind === 'army') {
    ctx.strokeRect(10, 16, 44, 32);
    ctx.beginPath();
    ctx.moveTo(10, 16); ctx.lineTo(54, 48);
    ctx.moveTo(54, 16); ctx.lineTo(10, 48);
    ctx.stroke();
  } else if (kind === 'fleet') {
    ctx.beginPath();
    ctx.arc(32, 16, 5, 0, Math.PI * 2);
    ctx.moveTo(32, 21); ctx.lineTo(32, 50);
    ctx.moveTo(20, 28); ctx.lineTo(44, 28);
    ctx.moveTo(14, 39); ctx.quadraticCurveTo(32, 58, 50, 39);
    ctx.stroke();
  } else if (kind === 'fort') {
    ctx.beginPath();
    ctx.moveTo(14, 52); ctx.lineTo(14, 16); ctx.lineTo(22, 16);
    ctx.lineTo(22, 24); ctx.lineTo(28, 24); ctx.lineTo(28, 16);
    ctx.lineTo(36, 16); ctx.lineTo(36, 24); ctx.lineTo(42, 24);
    ctx.lineTo(42, 16); ctx.lineTo(50, 16); ctx.lineTo(50, 52);
    ctx.closePath();
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(14, 14); ctx.lineTo(50, 50);
    ctx.moveTo(50, 14); ctx.lineTo(14, 50);
    ctx.moveTo(12, 24); ctx.lineTo(24, 12);
    ctx.moveTo(52, 24); ctx.lineTo(40, 12);
    ctx.stroke();
  }

  return c;
}

function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

function createTintedMarkerCanvas(kind, color) {
  const base = tabState.markerBaseCanvases[kind];
  const s = 64;
  const pad = 4;
  const c = document.createElement('canvas');
  c.width = s; c.height = s;
  const ctx = c.getContext('2d');
  if (!base) return c;

  const tinted = document.createElement('canvas');
  tinted.width = s; tinted.height = s;
  const tctx = tinted.getContext('2d');
  tctx.drawImage(base, pad, pad, s - pad * 2, s - pad * 2);
  tctx.globalCompositeOperation = 'source-in';
  tctx.fillStyle = color || COLORS[0];
  tctx.fillRect(0, 0, s, s);

  ctx.shadowColor = 'rgba(12, 14, 18, 0.85)';
  ctx.shadowBlur = 3;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 1;
  ctx.drawImage(tinted, 0, 0);

  return c;
}

function ensureTintedMarkerImage(map, kind, color) {
  const safeColor = (color || COLORS[0]).toLowerCase();
  const imgId = `tab-marker-${kind}-${safeColor}`;
  if (!map.hasImage(imgId)) {
    const c = createTintedMarkerCanvas(kind, safeColor);
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height);
    map.addImage(imgId, { width: c.width, height: c.height, data: new Uint8Array(data.data.buffer) }, { pixelRatio: 2 });
  }
  return imgId;
}

function refreshMarkerPickerPreviews() {
  const picker = document.getElementById('marker-picker');
  if (!picker) return;
  picker.querySelectorAll('.marker-opt').forEach(btn => {
    const kind = btn.dataset.mkind;
    const img = btn.querySelector('img');
    if (img && tabState.markerBaseCanvases[kind]) {
      img.src = createTintedMarkerCanvas(kind, tabState.color).toDataURL('image/png');
    }
  });
}

async function registerTabletIcons(map) {
  // 1. Наконечник стрелки (SDF)
  {
    const s = 48;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(24, 4);
    ctx.lineTo(41, 39);
    ctx.lineTo(24, 31);
    ctx.lineTo(7, 39);
    ctx.closePath();
    ctx.fill();
    const img = ctx.getImageData(0, 0, s, s);
    map.addImage('tab-arrow-head', { width: s, height: s, data: new Uint8Array(img.data.buffer) }, { sdf: true, pixelRatio: 2 });
  }

  // 2. Загружаем базовые силуэты маркеров из data/markers.json
  for (const m of tabState.markers) {
    let loaded = false;

    if (m.icon) {
      try {
        const url = `${window.VpiMap.baseUrl}${m.icon}?v=${Date.now()}`;
        const imgEl = await loadImageElement(url);
        const s = 64;
        const c = document.createElement('canvas');
        c.width = s; c.height = s;
        const ctx = c.getContext('2d');
        const scale = Math.min(s / imgEl.width, s / imgEl.height);
        const w = imgEl.width * scale;
        const h = imgEl.height * scale;
        ctx.drawImage(imgEl, (s - w) / 2, (s - h) / 2, w, h);
        tabState.markerBaseCanvases[m.id] = c;
        loaded = true;
      } catch (e) {
        console.warn(`Не удалось загрузить иконку ${m.icon}, используется встроенная:`, e);
      }
    }

    if (!loaded) {
      tabState.markerBaseCanvases[m.id] = buildBuiltinMarkerCanvas(m.id);
    }
  }
}

function ensureTabletLayers(map) {
  if (tabState.layersReady || map.getSource('vpi-tab-polys')) {
    tabState.layersReady = true;
    return;
  }

  const empty = { type: 'FeatureCollection', features: [] };
  map.addSource('vpi-tab-polys', { type: 'geojson', data: empty });
  map.addSource('vpi-tab-lines', { type: 'geojson', data: empty });
  map.addSource('vpi-tab-heads', { type: 'geojson', data: empty });
  map.addSource('vpi-tab-markers', { type: 'geojson', data: empty });
  map.addSource('vpi-tab-texts', { type: 'geojson', data: empty });
  map.addSource('vpi-tab-preview', { type: 'geojson', data: empty });
  map.addSource('vpi-tab-preview-head', { type: 'geojson', data: empty });

  map.addLayer({
    id: 'vpi-tab-poly-fill',
    type: 'fill',
    source: 'vpi-tab-polys',
    paint: {
      'fill-color': ['get', 'color'],
      'fill-opacity': 0.22
    }
  });

  map.addLayer({
    id: 'vpi-tab-poly-outline',
    type: 'line',
    source: 'vpi-tab-polys',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['get', 'width'],
      'line-opacity': 0.92
    }
  });

  map.addLayer({
    id: 'vpi-tab-lines-layer',
    type: 'line',
    source: 'vpi-tab-lines',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['get', 'width'],
      'line-opacity': 0.95
    }
  });

  map.addLayer({
    id: 'vpi-tab-heads-layer',
    type: 'symbol',
    source: 'vpi-tab-heads',
    layout: {
      'icon-image': 'tab-arrow-head',
      'icon-size': ['get', 'size'],
      'icon-rotate': ['get', 'bearing'],
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true
    },
    paint: {
      'icon-color': ['get', 'color'],
      'icon-halo-color': 'rgba(15, 17, 20, 0.75)',
      'icon-halo-width': 1
    }
  });

  map.addLayer({
    id: 'vpi-tab-markers-layer',
    type: 'symbol',
    source: 'vpi-tab-markers',
    layout: {
      'icon-image': ['get', 'iconName'],
      'icon-size': 1.0,
      'icon-allow-overlap': true,
      'icon-ignore-placement': true
    }
  });

  map.addLayer({
    id: 'vpi-tab-texts-layer',
    type: 'symbol',
    source: 'vpi-tab-texts',
    layout: {
      'text-field': ['get', 'text'],
      'text-font': ['Noto Sans Bold'],
      'text-size': ['get', 'fontSize'],
      'text-allow-overlap': true,
      'text-ignore-placement': true
    },
    paint: {
      'text-color': ['get', 'color'],
      'text-halo-color': 'rgba(16, 18, 22, 0.92)',
      'text-halo-width': 1.8
    }
  });

  map.addLayer({
    id: 'vpi-tab-preview-layer',
    type: 'line',
    source: 'vpi-tab-preview',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['get', 'width'],
      'line-opacity': 0.8
    }
  });

  map.addLayer({
    id: 'vpi-tab-preview-head-layer',
    type: 'symbol',
    source: 'vpi-tab-preview-head',
    layout: {
      'icon-image': 'tab-arrow-head',
      'icon-size': ['get', 'size'],
      'icon-rotate': ['get', 'bearing'],
      'icon-rotation-alignment': 'map',
      'icon-allow-overlap': true,
      'icon-ignore-placement': true
    },
    paint: {
      'icon-color': ['get', 'color']
    }
  });

  tabState.layersReady = true;
}

function renderTabletLayers() {
  const map = tabState.map;
  if (!map || !tabState.layersReady) return;

  const vis = tabState.visible ? 'visible' : 'none';
  for (const id of [
    'vpi-tab-poly-fill', 'vpi-tab-poly-outline',
    'vpi-tab-lines-layer', 'vpi-tab-heads-layer',
    'vpi-tab-markers-layer', 'vpi-tab-texts-layer',
    'vpi-tab-preview-layer', 'vpi-tab-preview-head-layer'
  ]) {
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', vis);
  }

  const polys = [];
  const lines = [];
  const heads = [];
  const markers = [];
  const texts = [];

  for (const item of tabState.items) {
    const props = {
      id: item.id,
      color: item.color || COLORS[0],
      width: item.width || 3.5
    };

    if (item.type === 'polygon' && item.coords?.length >= 3) {
      const ring = [...item.coords, item.coords[0]];
      polys.push({
        type: 'Feature',
        properties: props,
        geometry: { type: 'Polygon', coordinates: [ring] }
      });
    } else if ((item.type === 'brush' || item.type === 'line') && item.coords?.length >= 2) {
      lines.push({
        type: 'Feature',
        properties: props,
        geometry: { type: 'LineString', coordinates: item.coords }
      });
    } else if (item.type === 'arrow' && item.coords?.length >= 2) {
      lines.push({
        type: 'Feature',
        properties: props,
        geometry: { type: 'LineString', coordinates: item.coords }
      });
      const tip = item.coords[item.coords.length - 1];
      heads.push({
        type: 'Feature',
        properties: {
          id: item.id,
          color: props.color,
          size: 0.55 + (props.width / 10),
          bearing: computeArrowBearingFromPath(map, item.coords)
        },
        geometry: { type: 'Point', coordinates: tip }
      });
    } else if (item.type === 'marker' && item.coord) {
      const validKind = tabState.markers.some(m => m.id === item.kind) ? item.kind : tabState.markers[0].id;
      const iconName = ensureTintedMarkerImage(map, validKind, props.color);
      markers.push({
        type: 'Feature',
        properties: { id: item.id, iconName },
        geometry: { type: 'Point', coordinates: item.coord }
      });
    } else if (item.type === 'text' && item.coord && item.text) {
      texts.push({
        type: 'Feature',
        properties: {
          id: item.id,
          text: item.text,
          color: props.color,
          fontSize: 11 + Math.round(props.width)
        },
        geometry: { type: 'Point', coordinates: item.coord }
      });
    }
  }

  map.getSource('vpi-tab-polys').setData({ type: 'FeatureCollection', features: polys });
  map.getSource('vpi-tab-lines').setData({ type: 'FeatureCollection', features: lines });
  map.getSource('vpi-tab-heads').setData({ type: 'FeatureCollection', features: heads });
  map.getSource('vpi-tab-markers').setData({ type: 'FeatureCollection', features: markers });
  map.getSource('vpi-tab-texts').setData({ type: 'FeatureCollection', features: texts });

  renderDraftPreview();
}

function renderDraftPreview() {
  const map = tabState.map;
  if (!map || !tabState.layersReady) return;

  const lineSrc = map.getSource('vpi-tab-preview');
  const headSrc = map.getSource('vpi-tab-preview-head');
  const pts = tabState.draftPts;
  const cur = tabState.cursorLngLat;

  if (!pts.length) {
    lineSrc.setData({ type: 'FeatureCollection', features: [] });
    headSrc.setData({ type: 'FeatureCollection', features: [] });
    return;
  }

  let coords = [...pts];
  if (cur && !tabState.isDraggingStroke) {
    coords.push(cur);
    if (tabState.tool === 'polygon' && coords.length >= 3) {
      coords.push(coords[0]);
    }
  }

  if (coords.length < 2) {
    lineSrc.setData({ type: 'FeatureCollection', features: [] });
    headSrc.setData({ type: 'FeatureCollection', features: [] });
    return;
  }

  const isEraser = tabState.tool === 'eraser';
  lineSrc.setData({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: {
        color: isEraser ? '#ff5c5c' : tabState.color,
        width: isEraser ? 4 : tabState.width
      },
      geometry: { type: 'LineString', coordinates: coords }
    }]
  });

  if (tabState.tool === 'arrow') {
    const tip = coords[coords.length - 1];
    headSrc.setData({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {
          color: tabState.color,
          size: 0.55 + (tabState.width / 10),
          bearing: computeArrowBearingFromPath(map, coords)
        },
        geometry: { type: 'Point', coordinates: tip }
      }]
    });
  } else {
    headSrc.setData({ type: 'FeatureCollection', features: [] });
  }
}

/* ==================== Обработка рисования и ластика ==================== */

function commitDraftPolyline() {
  const pts = tabState.draftPts;
  if (tabState.tool === 'line' && pts.length >= 2) {
    pushHistory();
    tabState.items.push({
      id: Date.now() + Math.random(),
      type: 'line',
      color: tabState.color,
      width: tabState.width,
      coords: [...pts]
    });
    saveToStorage();
  } else if (tabState.tool === 'polygon' && pts.length >= 3) {
    pushHistory();
    tabState.items.push({
      id: Date.now() + Math.random(),
      type: 'polygon',
      color: tabState.color,
      width: tabState.width,
      coords: [...pts]
    });
    saveToStorage();
  }
  tabState.draftPts = [];
  renderTabletLayers();
}

function openTextPopover(screenPt, lngLat) {
  closeTextPopover();
  const pop = document.createElement('div');
  pop.id = 'map-text-popover';
  pop.className = 'map-text-popover';
  pop.style.left = `${Math.min(window.innerWidth - 230, Math.max(10, screenPt.x))}px`;
  pop.style.top = `${Math.min(window.innerHeight - 46, Math.max(10, screenPt.y - 16))}px`;
  pop.innerHTML = `
    <input id="map-text-input" type="text" placeholder="Заметка..." maxlength="60" />
    <button id="map-text-ok" class="primary-btn">ОК</button>
  `;
  document.body.appendChild(pop);

  const input = document.getElementById('map-text-input');
  input.focus();

  const submit = () => {
    const val = input.value.trim();
    if (val) {
      pushHistory();
      tabState.items.push({
        id: Date.now() + Math.random(),
        type: 'text',
        color: tabState.color,
        width: tabState.width,
        coord: [lngLat.lng, lngLat.lat],
        text: val
      });
      saveToStorage();
      renderTabletLayers();
    }
    closeTextPopover();
  };

  document.getElementById('map-text-ok').addEventListener('click', submit);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submit();
    if (e.key === 'Escape') closeTextPopover();
  });
}

function closeTextPopover() {
  document.getElementById('map-text-popover')?.remove();
}

function applyEraserSweep() {
  const beforeLen = tabState.items.length;
  if (!beforeLen) return;
  tabState.items = tabState.items.filter(
    item => !doesStrokeIntersectItem(tabState.map, tabState.draftPts, item)
  );
  if (tabState.items.length < beforeLen) {
    tabState.eraserChanged = true;
    renderTabletLayers();
  }
}

/* ==================== Обмен планами (JSON и ссылка #plan=) ==================== */

function exportPlanJson() {
  if (!tabState.items.length) {
    showToast('Планшет пуст — нечего экспортировать.');
    return;
  }
  const payload = {
    version: 1,
    createdAt: new Date().toISOString(),
    items: tabState.items
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `vpi_plan_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('Файл плана .json сохранён.');
}

function applyImportedItems(rawObj) {
  const list = Array.isArray(rawObj) ? rawObj : rawObj?.items;
  if (!Array.isArray(list)) {
    throw new Error('Неверный формат файла плана.');
  }
  pushHistory();
  tabState.items = list;
  tabState.draftPts = [];
  tabState.visible = true;
  const visChk = document.getElementById('chk-tab-visible');
  if (visChk) visChk.checked = true;
  saveToStorage();
  renderTabletLayers();
}

function importPlanFile(file) {
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      applyImportedItems(parsed);
      showToast(`План загружен (${tabState.items.length} эл.).`);
    } catch (e) {
      alert(`Ошибка чтения плана: ${e.message}`);
    }
  };
  reader.readAsText(file, 'utf-8');
}

async function copyShareLink() {
  if (!tabState.items.length) {
    showToast('Нарисуйте хотя бы один элемент перед созданием ссылки.');
    return;
  }
  if (!window.LZString) {
    showToast('Библиотека сжатия недоступна — сохраните план в .json.');
    return;
  }

  const compact = tabState.items.map(it => {
    const roundPt = (p) => [Number(p[0].toFixed(4)), Number(p[1].toFixed(4))];
    const out = { t: it.type, c: it.color, w: it.width };
    if (it.kind) out.k = it.kind;
    if (it.text) out.txt = it.text;
    if (it.coord) out.p = roundPt(it.coord);
    if (it.coords) out.pts = it.coords.map(roundPt);
    return out;
  });

  const encoded = window.LZString.compressToEncodedURIComponent(JSON.stringify(compact));
  const fullUrl = `${window.location.origin}${window.location.pathname}#plan=${encoded}`;

  if (fullUrl.length > 6500) {
    showToast('План слишком подробный для ссылки — скачиваем .json файл для Discord.', 3600);
    exportPlanJson();
    return;
  }

  window.history.replaceState(null, '', `#plan=${encoded}`);
  try {
    await navigator.clipboard.writeText(fullUrl);
    showToast('Ссылка на тактический план скопирована в буфер обмена!');
  } catch {
    prompt('Скопируйте ссылку на план:', fullUrl);
  }
}

function checkUrlHashPlan() {
  const hash = window.location.hash || '';
  if (!hash.startsWith('#plan=') || !window.LZString) return;
  try {
    const encoded = hash.slice(6);
    const jsonStr = window.LZString.decompressFromEncodedURIComponent(encoded);
    if (!jsonStr) return;
    const compact = JSON.parse(jsonStr);
    if (!Array.isArray(compact)) return;

    tabState.items = compact.map((c, idx) => ({
      id: Date.now() + idx,
      type: c.t,
      color: c.c || COLORS[0],
      width: c.w || 3.5,
      kind: c.k,
      text: c.txt,
      coord: c.p,
      coords: c.pts
    }));
    saveToStorage();
    showToast(`Загружен план из ссылки (${tabState.items.length} эл.).`, 3000);
  } catch (e) {
    console.warn('Не удалось прочитать план из URL:', e);
  }
}

/* ==================== Скриншоты высокого качества (2x PNG) ==================== */

async function captureHighResMapCanvas() {
  const map = tabState.map;
  const origDpr = window.devicePixelRatio || 1;
  const targetDpr = Math.max(2, origDpr);

  let boosted = false;
  if (origDpr < 2) {
    try {
      Object.defineProperty(window, 'devicePixelRatio', { value: targetDpr, configurable: true });
      map.resize();
      boosted = true;
    } catch {
      boosted = false;
    }
  }

  await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    map.once('render', finish);
    map.triggerRepaint();
    setTimeout(finish, 450);
  });

  const srcCanvas = map.getCanvas();
  const copy = document.createElement('canvas');
  copy.width = srcCanvas.width;
  copy.height = srcCanvas.height;
  copy.getContext('2d').drawImage(srcCanvas, 0, 0);

  if (boosted) {
    Object.defineProperty(window, 'devicePixelRatio', { value: origDpr, configurable: true });
    map.resize();
  }

  return copy;
}

function showScreenshotModal(canvas) {
  document.getElementById('shot-modal-backdrop')?.remove();

  const dataUrl = canvas.toDataURL('image/png');
  const backdrop = document.createElement('div');
  backdrop.id = 'shot-modal-backdrop';
  backdrop.className = 'shot-modal-backdrop';
  backdrop.innerHTML = `
    <div class="ui-panel shot-modal">
      <div class="panel-header">
        <span class="panel-title">Снимок карты для Discord (без UI)</span>
        <button id="btn-close-shot" class="icon-btn" title="Закрыть">✕</button>
      </div>
      <div class="shot-preview-wrap">
        <img src="${dataUrl}" alt="Предпросмотр скриншота" />
      </div>
      <div class="shot-modal-footer">
        <span class="shot-meta">Разрешение: ${canvas.width} × ${canvas.height} px (PNG)</span>
        <div class="shot-btns">
          <button id="btn-shot-copy" class="primary-btn">📋 Скопировать в буфер</button>
          <button id="btn-shot-download" class="secondary-btn">💾 Скачать PNG</button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);

  const close = () => backdrop.remove();
  document.getElementById('btn-close-shot').addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });

  document.getElementById('btn-shot-download').addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `vpi_map_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
    a.click();
  });

  document.getElementById('btn-shot-copy').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    try {
      const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      btn.textContent = '✓ Скопировано! Жмите Ctrl+V';
      showToast('Картинка в буфере обмена — вставьте в Discord через Ctrl+V.');
    } catch {
      showToast('Браузер заблокировал буфер обмена — используйте «Скачать PNG».', 3400);
    }
  });
}

async function takeFullScreenshot() {
  showToast('Формирую снимок 2x...', 1000);
  const fullCanvas = await captureHighResMapCanvas();
  showScreenshotModal(fullCanvas);
}

function startCropScreenshot() {
  const overlay = document.createElement('div');
  overlay.className = 'crop-overlay';
  overlay.innerHTML = `<div class="crop-hint-banner">Выделите область мышкой (Esc — отмена)</div>`;
  document.body.appendChild(overlay);

  let box = null;
  let startX = 0;
  let startY = 0;

  const cleanup = () => {
    overlay.remove();
    window.removeEventListener('keydown', onKey);
  };

  const onKey = (e) => {
    if (e.key === 'Escape') cleanup();
  };
  window.addEventListener('keydown', onKey);

  overlay.addEventListener('mousedown', (e) => {
    startX = e.clientX;
    startY = e.clientY;
    box = document.createElement('div');
    box.className = 'crop-box';
    box.style.left = `${startX}px`;
    box.style.top = `${startY}px`;
    overlay.appendChild(box);
  });

  overlay.addEventListener('mousemove', (e) => {
    if (!box) return;
    const x = Math.min(startX, e.clientX);
    const y = Math.min(startY, e.clientY);
    const w = Math.abs(e.clientX - startX);
    const h = Math.abs(e.clientY - startY);
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
    box.style.width = `${w}px`;
    box.style.height = `${h}px`;
  });

  overlay.addEventListener('mouseup', async () => {
    if (!box) return;
    const rect = box.getBoundingClientRect();
    cleanup();

    if (rect.width < 15 || rect.height < 15) {
      showToast('Выделена слишком маленькая область.');
      return;
    }

    showToast('Вырезаю фрагмент 2x...', 1000);
    const fullCanvas = await captureHighResMapCanvas();
    const mapRect = tabState.map.getCanvas().getBoundingClientRect();
    const scaleX = fullCanvas.width / mapRect.width;
    const scaleY = fullCanvas.height / mapRect.height;

    const sx = Math.max(0, Math.round((rect.left - mapRect.left) * scaleX));
    const sy = Math.max(0, Math.round((rect.top - mapRect.top) * scaleY));
    const sw = Math.min(fullCanvas.width - sx, Math.round(rect.width * scaleX));
    const sh = Math.min(fullCanvas.height - sy, Math.round(rect.height * scaleY));

    const cropped = document.createElement('canvas');
    cropped.width = sw;
    cropped.height = sh;
    cropped.getContext('2d').drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    showScreenshotModal(cropped);
  });
}

/* ==================== UI и события взаимодействия ==================== */

function setUiHidden(hidden) {
  document.body.classList.toggle('ui-hidden', hidden);
  const restoreBtn = document.getElementById('btn-restore-ui');
  if (restoreBtn) restoreBtn.classList.toggle('hidden', !hidden);
  if (hidden) {
    document.getElementById('shot-menu')?.classList.add('hidden');
    document.getElementById('btn-dock-shot')?.classList.remove('active');
  }
}

function mountTabletUI() {
  let dock = document.getElementById('tool-dock');
  if (!dock) {
    dock = document.createElement('div');
    dock.id = 'tool-dock';
    dock.className = 'ui-panel tool-dock';
    document.body.appendChild(dock);
  }

  const btnTablet = document.createElement('button');
  btnTablet.id = 'btn-dock-tablet';
  btnTablet.className = 'dock-btn';
  btnTablet.textContent = '🖊️ Планшет';
  dock.appendChild(btnTablet);

  const btnShot = document.createElement('button');
  btnShot.id = 'btn-dock-shot';
  btnShot.className = 'dock-btn';
  btnShot.textContent = '📸 Скрин';
  dock.appendChild(btnShot);

  const btnHideUi = document.createElement('button');
  btnHideUi.id = 'btn-dock-hide-ui';
  btnHideUi.className = 'dock-btn';
  btnHideUi.title = 'Скрыть весь интерфейс (клавиша H)';
  btnHideUi.textContent = '👁 Без UI';
  dock.appendChild(btnHideUi);

  btnHideUi.addEventListener('click', () => setUiHidden(true));
  document.getElementById('btn-restore-ui')?.addEventListener('click', () => setUiHidden(false));

  const panel = document.createElement('section');
  panel.id = 'tablet-panel';
  panel.className = 'ui-panel tablet-panel hidden';
  panel.innerHTML = `
    <div class="tab-tools-grid">
      ${TOOLS.map(t => `
        <button class="tab-tool-btn ${t.id === tabState.tool ? 'active' : ''}" data-ttool="${t.id}">
          <span class="t-ico">${t.icon}</span>
          <span>${t.label}</span>
        </button>
      `).join('')}
    </div>

    <div class="tab-subrow">
      <div class="color-swatches">
        ${COLORS.map((c, idx) => `
          <button class="swatch-btn ${idx === 0 ? 'active' : ''}" data-color="${c}" style="background:${c}"></button>
        `).join('')}
        <input id="tab-custom-color" type="color" value="${COLORS[0]}" title="Свой цвет" />
      </div>

      <div class="tab-style-controls">
        <button class="mini-pill" data-width="2">Тонк.</button>
        <button class="mini-pill active" data-width="3.5">Сред.</button>
        <button class="mini-pill" data-width="6">Толст.</button>
      </div>
    </div>

    <div id="marker-picker" class="marker-picker hidden">
      ${tabState.markers.map((m, i) => `
        <button class="marker-opt ${i === 0 ? 'active' : ''}" data-mkind="${m.id}">
          <img src="" alt="${m.label}" />
          <span>${m.label}</span>
        </button>
      `).join('')}
    </div>

    <div id="tab-hint" class="tab-hint">${TOOLS.find(t => t.id === tabState.tool).hint}</div>

    <div class="tab-actions-row">
      <button id="btn-tab-undo" class="secondary-btn" title="Ctrl+Z">↶ Отмена</button>
      <button id="btn-tab-redo" class="secondary-btn" title="Ctrl+Y">↷ Повтор</button>
      <button id="btn-tab-clear" class="secondary-btn">Очистить</button>
      <label class="toggle-inline">
        <input id="chk-tab-visible" type="checkbox" checked />
        <span>Слой</span>
      </label>
    </div>

    <div class="tab-share-row">
      <button id="btn-tab-link" class="secondary-btn">🔗 Ссылка</button>
      <button id="btn-tab-export" class="secondary-btn">⬇ .json</button>
      <button id="btn-tab-import" class="secondary-btn">⬆ Импорт</button>
      <input id="input-tab-file" type="file" accept=".json,application/json" class="hidden" />
    </div>
  `;
  document.body.appendChild(panel);
  refreshMarkerPickerPreviews();

  const shotMenu = document.createElement('div');
  shotMenu.id = 'shot-menu';
  shotMenu.className = 'ui-panel shot-menu hidden';
  shotMenu.innerHTML = `
    <button id="btn-shot-full" class="secondary-btn">
      <span>🖥️ Весь текущий экран</span>
      <small>Качество 2x без кнопок интерфейса</small>
    </button>
    <button id="btn-shot-crop" class="secondary-btn">
      <span>✂️ Выделить область рамкой</span>
      <small>Вырезать фрагмент карты для Discord</small>
    </button>
  `;
  document.body.appendChild(shotMenu);

  function setTabletOpen(flag) {
    tabState.open = flag;
    btnTablet.classList.toggle('active', flag);
    panel.classList.toggle('hidden', !flag);
    shotMenu.classList.add('hidden');
    btnShot.classList.remove('active');

    if (flag) {
      window.VpiRouting?.deactivate();
      window.VpiMap.setInteractionBlocked(true);
      tabState.map.getCanvas().style.cursor = 'crosshair';
    } else {
      tabState.draftPts = [];
      closeTextPopover();
      renderDraftPreview();
      if (!window.VpiRouting?.isActive()) {
        window.VpiMap.setInteractionBlocked(false);
        tabState.map.getCanvas().style.cursor = '';
      }
    }
  }

  btnTablet.addEventListener('click', () => setTabletOpen(!tabState.open));

  document.getElementById('btn-dock-route')?.addEventListener('click', () => {
    if (tabState.open) setTabletOpen(false);
    shotMenu.classList.add('hidden');
    btnShot.classList.remove('active');
  });

  btnShot.addEventListener('click', () => {
    const opening = shotMenu.classList.contains('hidden');
    if (opening) {
      if (tabState.open) setTabletOpen(false);
      window.VpiRouting?.deactivate();
    }
    shotMenu.classList.toggle('hidden', !opening);
    btnShot.classList.toggle('active', opening);
  });

  document.getElementById('btn-shot-full').addEventListener('click', () => {
    shotMenu.classList.add('hidden');
    btnShot.classList.remove('active');
    takeFullScreenshot();
  });

  document.getElementById('btn-shot-crop').addEventListener('click', () => {
    shotMenu.classList.add('hidden');
    btnShot.classList.remove('active');
    startCropScreenshot();
  });

  panel.querySelectorAll('.tab-tool-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      tabState.tool = btn.dataset.ttool;
      tabState.draftPts = [];
      closeTextPopover();
      renderDraftPreview();
      panel.querySelectorAll('.tab-tool-btn').forEach(b => b.classList.toggle('active', b === btn));
      document.getElementById('marker-picker').classList.toggle('hidden', tabState.tool !== 'marker');
      document.getElementById('tab-hint').textContent = TOOLS.find(t => t.id === tabState.tool).hint;
    });
  });

  const customColor = document.getElementById('tab-custom-color');
  panel.querySelectorAll('.swatch-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      tabState.color = btn.dataset.color;
      customColor.value = tabState.color;
      panel.querySelectorAll('.swatch-btn').forEach(b => b.classList.toggle('active', b === btn));
      refreshMarkerPickerPreviews();
    });
  });
  customColor.addEventListener('input', (e) => {
    tabState.color = e.target.value;
    panel.querySelectorAll('.swatch-btn').forEach(b => b.classList.remove('active'));
    refreshMarkerPickerPreviews();
  });

  panel.querySelectorAll('[data-width]').forEach(btn => {
    btn.addEventListener('click', () => {
      tabState.width = Number(btn.dataset.width);
      panel.querySelectorAll('[data-width]').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  panel.querySelectorAll('.marker-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      tabState.markerKind = btn.dataset.mkind;
      panel.querySelectorAll('.marker-opt').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  document.getElementById('btn-tab-undo').addEventListener('click', undo);
  document.getElementById('btn-tab-redo').addEventListener('click', redo);
  document.getElementById('btn-tab-clear').addEventListener('click', () => {
    if (!tabState.items.length) return;
    pushHistory();
    tabState.items = [];
    tabState.draftPts = [];
    saveToStorage();
    renderTabletLayers();
  });

  document.getElementById('chk-tab-visible').addEventListener('change', (e) => {
    tabState.visible = e.target.checked;
    renderTabletLayers();
  });

  document.getElementById('btn-tab-link').addEventListener('click', copyShareLink);
  document.getElementById('btn-tab-export').addEventListener('click', exportPlanJson);

  const fileInput = document.getElementById('input-tab-file');
  document.getElementById('btn-tab-import').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', (e) => {
    if (e.target.files?.[0]) {
      importPlanFile(e.target.files[0]);
      fileInput.value = '';
    }
  });

  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      document.body.classList.add('drop-zone-active');
    }
  });
  window.addEventListener('dragleave', (e) => {
    if (e.relatedTarget === null) document.body.classList.remove('drop-zone-active');
  });
  window.addEventListener('drop', (e) => {
    document.body.classList.remove('drop-zone-active');
    const file = e.dataTransfer?.files?.[0];
    if (file && file.name.toLowerCase().endsWith('.json')) {
      e.preventDefault();
      importPlanFile(file);
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;

    if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
    } else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyY') {
      e.preventDefault();
      redo();
    } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.code === 'KeyH') {
      setUiHidden(!document.body.classList.contains('ui-hidden'));
    } else if (tabState.open && e.key === 'Enter' && tabState.draftPts.length) {
      commitDraftPolyline();
    } else if (tabState.open && e.key === 'Escape') {
      tabState.draftPts = [];
      closeTextPopover();
      renderDraftPreview();
    }
  });
}

function setupCanvasDrawing(map) {
  let downScreenPt = null;

  map.on('mousedown', (e) => {
    if (!tabState.open || document.body.classList.contains('ui-hidden') || e.originalEvent.button !== 0) return;
    downScreenPt = e.point;

    if (tabState.tool === 'brush' || tabState.tool === 'arrow') {
      tabState.isDraggingStroke = true;
      tabState.draftPts = [[e.lngLat.lng, e.lngLat.lat]];
      map.dragPan.disable();
      renderDraftPreview();
    } else if (tabState.tool === 'eraser') {
      tabState.isDraggingStroke = true;
      tabState.eraserSnapshot = JSON.stringify(tabState.items);
      tabState.eraserChanged = false;
      tabState.draftPts = [[e.lngLat.lng, e.lngLat.lat]];
      map.dragPan.disable();
      applyEraserSweep();
      renderDraftPreview();
    }
  });

  map.on('mousemove', (e) => {
    tabState.cursorLngLat = [e.lngLat.lng, e.lngLat.lat];
    if (!tabState.open) return;

    if (tabState.isDraggingStroke) {
      if (tabState.tool === 'brush' || tabState.tool === 'arrow') {
        tabState.draftPts.push([e.lngLat.lng, e.lngLat.lat]);
        renderDraftPreview();
      } else if (tabState.tool === 'eraser') {
        tabState.draftPts.push([e.lngLat.lng, e.lngLat.lat]);
        applyEraserSweep();
        renderDraftPreview();
      }
    } else if (tabState.draftPts.length) {
      renderDraftPreview();
    }
  });

  map.on('mouseup', (e) => {
    if (!tabState.open || e.originalEvent.button !== 0) return;

    if (tabState.isDraggingStroke && (tabState.tool === 'brush' || tabState.tool === 'arrow')) {
      tabState.isDraggingStroke = false;
      map.dragPan.enable();
      if (tabState.draftPts.length >= 2) {
        pushHistory();
        tabState.items.push({
          id: Date.now() + Math.random(),
          type: tabState.tool,
          color: tabState.color,
          width: tabState.width,
          coords: simplifyCoords(tabState.draftPts, 0.0009)
        });
        saveToStorage();
      }
      tabState.draftPts = [];
      renderTabletLayers();
      return;
    }

    if (tabState.isDraggingStroke && tabState.tool === 'eraser') {
      tabState.isDraggingStroke = false;
      map.dragPan.enable();
      applyEraserSweep();
      if (tabState.eraserChanged && tabState.eraserSnapshot) {
        pushHistory(tabState.eraserSnapshot);
        saveToStorage();
      }
      tabState.eraserSnapshot = null;
      tabState.eraserChanged = false;
      tabState.draftPts = [];
      renderTabletLayers();
      return;
    }

    if (downScreenPt && Math.hypot(e.point.x - downScreenPt.x, e.point.y - downScreenPt.y) > 5) {
      return;
    }

    const pt = [e.lngLat.lng, e.lngLat.lat];

    if (tabState.tool === 'marker') {
      pushHistory();
      tabState.items.push({
        id: Date.now() + Math.random(),
        type: 'marker',
        kind: tabState.markerKind,
        color: tabState.color,
        coord: pt
      });
      saveToStorage();
      renderTabletLayers();
    } else if (tabState.tool === 'text') {
      openTextPopover(e.point, e.lngLat);
    } else if (tabState.tool === 'line' || tabState.tool === 'polygon') {
      tabState.draftPts.push(pt);
      renderDraftPreview();
    }
  });

  map.on('dblclick', (e) => {
    if (!tabState.open) return;
    if (tabState.tool === 'line' || tabState.tool === 'polygon') {
      e.preventDefault();
      if (tabState.draftPts.length > 2) tabState.draftPts.pop();
      commitDraftPolyline();
    }
  });

  map.on('contextmenu', (e) => {
    if (!tabState.open || !tabState.draftPts.length) return;
    e.preventDefault();
    tabState.draftPts = [];
    renderDraftPreview();
  });
}

/* ==================== Инициализация модуля ==================== */

async function initTablet() {
  while (!window.VpiMap?.appState?.map) {
    await new Promise(r => setTimeout(r, 40));
  }

  const map = window.VpiMap.appState.map;
  tabState.map = map;

  try {
    const res = await fetch(`${window.VpiMap.baseUrl}data/markers.json?v=${Date.now()}`, { cache: 'no-cache' });
    if (res.ok) {
      const cfg = await res.json();
      if (Array.isArray(cfg?.markers) && cfg.markers.length) {
        tabState.markers = cfg.markers;
        tabState.markerKind = cfg.markers[0].id;
      }
    }
  } catch {
    // Используем встроенные маркеры
  }

  loadFromStorage();
  checkUrlHashPlan();

  const attach = async () => {
    await registerTabletIcons(map);
    ensureTabletLayers(map);
    mountTabletUI();
    setupCanvasDrawing(map);
    renderTabletLayers();
  };

  if (map.isStyleLoaded()) {
    await attach();
  } else {
    map.once('load', attach);
  }
}

initTablet();