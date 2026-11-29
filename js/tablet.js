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

const MARKER_TYPES = [
  { id: 'army', label: '⚔️ Армия' },
  { id: 'fleet', label: '⚓ Флот' },
  { id: 'fort', label: '🏰 Крепость' },
  { id: 'battle', label: '💥 Битва' }
];

const TOOLS = [
  { id: 'brush', icon: '✏️', label: 'Кисть', hint: 'Зажмите левую кнопку мыши и рисуйте свободную линию.' },
  { id: 'arrow', icon: '↗️', label: 'Стрелка', hint: 'Кликните начало стрелки, затем кликните остриё.' },
  { id: 'curved_arrow', icon: '↪️', label: 'Дуга', hint: '3 клика: 1) начало → 2) точка изгиба → 3) остриё стрелки.' },
  { id: 'line', icon: '📏', label: 'Фронт', hint: 'Кликайте точки линии фронта. Двойной клик или Enter — завершить.' },
  { id: 'polygon', icon: '⬠', label: 'Зона', hint: 'Кликайте углы зоны/котла. Двойной клик или Enter — замкнуть.' },
  { id: 'marker', icon: '🚩', label: 'Маркер', hint: 'Выберите тип значка ниже и кликните по карте.' },
  { id: 'text', icon: '🔤', label: 'Текст', hint: 'Кликните на карту, введите подпись и нажмите Enter.' },
  { id: 'eraser', icon: '🧹', label: 'Ластик', hint: 'Кликните по любому нарисованному элементу, чтобы удалить его.' }
];

const tabState = {
  open: false,
  tool: 'arrow',
  color: COLORS[0],
  width: 3.5,
  dashed: false,
  markerKind: 'army',
  visible: true,
  items: [],     // текущие объекты планшета
  undoStack: [], // снимки для Ctrl+Z
  redoStack: [], // снимки для Ctrl+Y
  draftPts: [],  // точки в процессе рисования
  cursorLngLat: null,
  isFreehandDown: false,
  map: null,
  layersReady: false
};

/* ========================= Уведомления и сохранение ========================= */

function showToast(msg, ms = 2600) {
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

function pushHistory() {
  tabState.undoStack.push(JSON.stringify(tabState.items));
  if (tabState.undoStack.length > 50) tabState.undoStack.shift();
  tabState.redoStack = [];
}

function undo() {
  if (!tabState.undoStack.length) return;
  tabState.redoStack.push(JSON.stringify(tabState.items));
  tabState.items = JSON.parse(tabState.undoStack.pop());
  tabState.draftPts = [];
  saveToStorage();
  renderTabletLayers();
}

function redo() {
  if (!tabState.redoStack.length) return;
  tabState.undoStack.push(JSON.stringify(tabState.items));
  tabState.items = JSON.parse(tabState.redoStack.pop());
  tabState.draftPts = [];
  saveToStorage();
  renderTabletLayers();
}

/* ========================= Геометрия стрелок и дуг ========================= */

function quadraticBezier(p0, p1, p2, steps = 28) {
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    const lng = mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0];
    const lat = mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1];
    out.push([lng, lat]);
  }
  return out;
}

// Угол направления наконечника стрелки (0° = север, 90° = восток) в экранных координатах карты
function computeArrowBearing(map, fromLngLat, toLngLat) {
  const p1 = map.project(fromLngLat);
  const p2 = map.project(toLngLat);
  const dx = p2.x - p1.x;
  const dy = p2.y - p1.y;
  if (Math.hypot(dx, dy) < 0.5) return 0;
  return (Math.atan2(dx, -dy) * 180) / Math.PI;
}

// Упрощение свободной кисти (алгоритм Рамера-Дугласа-Пекера), чтобы экономить место в URL/JSON
function simplifyCoords(pts, tolerance = 0.0012) {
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

/* ==================== Иконки и слои MapLibre для планшета ==================== */

function registerTabletIcons(map) {
  // 1. Наконечник стрелки (SDF — красится в любой цвет через icon-color)
  {
    const s = 48;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(24, 4);
    ctx.lineTo(42, 40);
    ctx.lineTo(24, 32);
    ctx.lineTo(6, 40);
    ctx.closePath();
    ctx.fill();
    const img = ctx.getImageData(0, 0, s, s);
    map.addImage('tab-arrow-head', { width: s, height: s, data: new Uint8Array(img.data.buffer) }, { sdf: true, pixelRatio: 2 });
  }

  // 2. Тактические маркеры (щит/значок с символом)
  const badges = [
    { id: 'tab-marker-army', bg: '#7f1d1d', sym: '⚔' },
    { id: 'tab-marker-fleet', bg: '#0c4a6e', sym: '⚓' },
    { id: 'tab-marker-fort', bg: '#44403c', sym: '♜' },
    { id: 'tab-marker-battle', bg: '#9a3412', sym: '✦' }
  ];

  for (const b of badges) {
    const s = 56;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');

    ctx.beginPath();
    ctx.arc(28, 28, 22, 0, Math.PI * 2);
    ctx.fillStyle = b.bg;
    ctx.fill();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = '#f8fafc';
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 24px "Segoe UI Symbol", "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(b.sym, 28, 29);

    const img = ctx.getImageData(0, 0, s, s);
    map.addImage(b.id, { width: s, height: s, data: new Uint8Array(img.data.buffer) }, { pixelRatio: 2 });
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

  // Полупрозрачные зоны / котлы
  map.addLayer({
    id: 'vpi-tab-poly-fill',
    type: 'fill',
    source: 'vpi-tab-polys',
    paint: {
      'fill-color': ['get', 'color'],
      'fill-opacity': 0.24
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
      'line-opacity': 0.9
    }
  });

  // Сплошные линии (кисть, стрелки, сплошной фронт)
  map.addLayer({
    id: 'vpi-tab-lines-solid',
    type: 'line',
    source: 'vpi-tab-lines',
    filter: ['!=', ['get', 'dashed'], true],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['get', 'width'],
      'line-opacity': 0.94
    }
  });

  // Пунктирные линии фронта
  map.addLayer({
    id: 'vpi-tab-lines-dashed',
    type: 'line',
    source: 'vpi-tab-lines',
    filter: ['==', ['get', 'dashed'], true],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': ['get', 'width'],
      'line-dasharray': [2.4, 1.8],
      'line-opacity': 0.94
    }
  });

  // Наконечники стрелок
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

  // Тактические маркеры
  map.addLayer({
    id: 'vpi-tab-markers-layer',
    type: 'symbol',
    source: 'vpi-tab-markers',
    layout: {
      'icon-image': ['concat', 'tab-marker-', ['get', 'kind']],
      'icon-size': 0.95,
      'icon-allow-overlap': true,
      'icon-ignore-placement': true
    }
  });

  // Текстовые заметки на карте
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
      'text-halo-width': 2
    }
  });

  // Живой предпросмотр при рисовании
  map.addLayer({
    id: 'vpi-tab-preview-layer',
    type: 'line',
    source: 'vpi-tab-preview',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': ['get', 'color'],
      'line-width': 3,
      'line-dasharray': [2, 1.5],
      'line-opacity': 0.85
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
    'vpi-tab-lines-solid', 'vpi-tab-lines-dashed',
    'vpi-tab-heads-layer', 'vpi-tab-markers-layer',
    'vpi-tab-texts-layer', 'vpi-tab-preview-layer'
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
      color: item.color || '#e0483e',
      width: item.width || 3.5,
      dashed: !!item.dashed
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
      const p1 = item.coords[0];
      const p2 = item.coords[1];
      lines.push({
        type: 'Feature',
        properties: { ...props, dashed: false },
        geometry: { type: 'LineString', coordinates: [p1, p2] }
      });
      heads.push({
        type: 'Feature',
        properties: {
          id: item.id,
          color: props.color,
          size: 0.55 + (props.width / 10),
          bearing: computeArrowBearing(map, p1, p2)
        },
        geometry: { type: 'Point', coordinates: p2 }
      });
    } else if (item.type === 'curved_arrow' && item.coords?.length === 3) {
      const curve = quadraticBezier(item.coords[0], item.coords[1], item.coords[2], 28);
      lines.push({
        type: 'Feature',
        properties: { ...props, dashed: false },
        geometry: { type: 'LineString', coordinates: curve }
      });
      const tip = curve[curve.length - 1];
      const prev = curve[curve.length - 3] || curve[curve.length - 2];
      heads.push({
        type: 'Feature',
        properties: {
          id: item.id,
          color: props.color,
          size: 0.55 + (props.width / 10),
          bearing: computeArrowBearing(map, prev, tip)
        },
        geometry: { type: 'Point', coordinates: tip }
      });
    } else if (item.type === 'marker' && item.coord) {
      markers.push({
        type: 'Feature',
        properties: { id: item.id, kind: item.kind || 'army' },
        geometry: { type: 'Point', coordinates: item.coord }
      });
    } else if (item.type === 'text' && item.coord && item.text) {
      texts.push({
        type: 'Feature',
        properties: {
          id: item.id,
          text: item.text,
          color: props.color,
          fontSize: 12 + Math.round(props.width)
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

  const src = map.getSource('vpi-tab-preview');
  const pts = tabState.draftPts;
  const cur = tabState.cursorLngLat;

  if (!pts.length) {
    src.setData({ type: 'FeatureCollection', features: [] });
    return;
  }

  let coords = [...pts];
  if (cur && !tabState.isFreehandDown) {
    if (tabState.tool === 'curved_arrow' && pts.length === 2) {
      coords = quadraticBezier(pts[0], pts[1], cur, 24);
    } else {
      coords.push(cur);
    }
    if (tabState.tool === 'polygon' && coords.length >= 3) {
      coords.push(coords[0]);
    }
  }

  if (coords.length < 2) {
    src.setData({ type: 'FeatureCollection', features: [] });
    return;
  }

  src.setData({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { color: tabState.color },
      geometry: { type: 'LineString', coordinates: coords }
    }]
  });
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
      dashed: tabState.dashed,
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
  pop.style.left = `${Math.min(window.innerWidth - 260, Math.max(12, screenPt.x))}px`;
  pop.style.top = `${Math.min(window.innerHeight - 54, Math.max(12, screenPt.y - 18))}px`;
  pop.innerHTML = `
    <input id="map-text-input" type="text" placeholder="Заметка (например: 2-й корпус)..." maxlength="60" />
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

function eraseAtPoint(point) {
  const map = tabState.map;
  const bbox = [
    [point.x - 8, point.y - 8],
    [point.x + 8, point.y + 8]
  ];
  const layers = [
    'vpi-tab-markers-layer',
    'vpi-tab-texts-layer',
    'vpi-tab-heads-layer',
    'vpi-tab-lines-solid',
    'vpi-tab-lines-dashed',
    'vpi-tab-poly-outline',
    'vpi-tab-poly-fill'
  ].filter(id => map.getLayer(id));

  const hits = map.queryRenderedFeatures(bbox, { layers });
  if (!hits.length) return;

  const targetId = hits[0].properties?.id;
  if (targetId == null) return;

  pushHistory();
  tabState.items = tabState.items.filter(it => String(it.id) !== String(targetId));
  saveToStorage();
  renderTabletLayers();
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

  // Компактная упаковка для минимальной длины URL
  const compact = tabState.items.map(it => {
    const roundPt = (p) => [Number(p[0].toFixed(4)), Number(p[1].toFixed(4))];
    const out = { t: it.type, c: it.color, w: it.width };
    if (it.dashed) out.d = 1;
    if (it.kind) out.k = it.kind;
    if (it.text) out.txt = it.text;
    if (it.coord) out.p = roundPt(it.coord);
    if (it.coords) out.pts = it.coords.map(roundPt);
    return out;
  });

  const encoded = window.LZString.compressToEncodedURIComponent(JSON.stringify(compact));
  const fullUrl = `${window.location.origin}${window.location.pathname}#plan=${encoded}`;

  if (fullUrl.length > 6500) {
    showToast('План слишком подробный для ссылки — скачиваем .json файл для Discord.', 3800);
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
      color: c.c,
      width: c.w || 3.5,
      dashed: !!c.d,
      kind: c.k,
      text: c.txt,
      coord: c.p,
      coords: c.pts
    }));
    saveToStorage();
    showToast(`Загружен тактический план из ссылки (${tabState.items.length} эл.).`, 3400);
  } catch (e) {
    console.warn('Не удалось прочитать план из URL:', e);
  }
}

/* ==================== Скриншоты высокого качества (2x PNG) ==================== */

async function captureHighResMapCanvas() {
  const map = tabState.map;
  const origDpr = window.devicePixelRatio || 1;
  const targetDpr = Math.max(2, origDpr);

  // Временно повышаем DPR рендера MapLibre для чёткого 2x снимка без UI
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
      btn.textContent = '✓ Скопировано! Жмите Ctrl+V в Discord';
      showToast('Картинка в буфере обмена — вставьте в Discord через Ctrl+V.');
    } catch (err) {
      showToast('Браузер заблокировал буфер обмена — используйте «Скачать PNG».', 3400);
    }
  });
}

async function takeFullScreenshot() {
  showToast('Формирую снимок в высоком разрешении...', 1200);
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

  overlay.addEventListener('mouseup', async (e) => {
    if (!box) return;
    const rect = box.getBoundingClientRect();
    cleanup();

    if (rect.width < 15 || rect.height < 15) {
      showToast('Выделена слишком маленькая область.');
      return;
    }

    showToast('Вырезаю фрагмент в высоком разрешении...', 1200);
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
  btnShot.textContent = '📸 Скриншот';
  dock.appendChild(btnShot);

  // Панель тактического планшета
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
        <button id="btn-tab-dash" class="mini-pill" title="Пунктир для линии фронта">Пунктир</button>
      </div>
    </div>

    <div id="marker-picker" class="marker-picker hidden">
      ${MARKER_TYPES.map((m, i) => `
        <button class="marker-opt ${i === 0 ? 'active' : ''}" data-mkind="${m.id}">${m.label}</button>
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
      <button id="btn-tab-export" class="secondary-btn">⬇ Экспорт .json</button>
      <button id="btn-tab-import" class="secondary-btn">⬆ Импорт</button>
      <input id="input-tab-file" type="file" accept=".json,application/json" class="hidden" />
    </div>
  `;
  document.body.appendChild(panel);

  // Меню скриншотов
  const shotMenu = document.createElement('div');
  shotMenu.id = 'shot-menu';
  shotMenu.className = 'ui-panel shot-menu hidden';
  shotMenu.innerHTML = `
    <button id="btn-shot-full" class="secondary-btn">
      <span>🖥️ Весь текущий экран</span>
      <small>В высоком качестве 2x без кнопок интерфейса</small>
    </button>
    <button id="btn-shot-crop" class="secondary-btn">
      <span>✂️ Выделить область рамкой</span>
      <small>Вырезать нужный участок карты для Discord</small>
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

  // Если игрок нажал на Маршрут/Линейку, закрываем планшет
  document.getElementById('btn-dock-route')?.addEventListener('click', () => {
    if (tabState.open) setTabletOpen(false);
  });

  btnShot.addEventListener('click', () => {
    const opening = shotMenu.classList.contains('hidden');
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

  // Выбор инструмента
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

  // Выбор цвета
  const customColor = document.getElementById('tab-custom-color');
  panel.querySelectorAll('.swatch-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      tabState.color = btn.dataset.color;
      customColor.value = tabState.color;
      panel.querySelectorAll('.swatch-btn').forEach(b => b.classList.toggle('active', b === btn));
    });
  });
  customColor.addEventListener('input', (e) => {
    tabState.color = e.target.value;
    panel.querySelectorAll('.swatch-btn').forEach(b => b.classList.remove('active'));
  });

  // Толщина и пунктир
  panel.querySelectorAll('[data-width]').forEach(btn => {
    btn.addEventListener('click', () => {
      tabState.width = Number(btn.dataset.width);
      panel.querySelectorAll('[data-width]').forEach(b => b.classList.toggle('active', b === btn));
    });
  });
  document.getElementById('btn-tab-dash').addEventListener('click', (e) => {
    tabState.dashed = !tabState.dashed;
    e.currentTarget.classList.toggle('active', tabState.dashed);
  });

  // Выбор маркера
  panel.querySelectorAll('.marker-opt').forEach(btn => {
    btn.addEventListener('click', () => {
      tabState.markerKind = btn.dataset.mkind;
      panel.querySelectorAll('.marker-opt').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  // Действия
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

  // Экспорт / Импорт / Ссылка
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

  // Drag & Drop .json прямо на окно карты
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

  // Горячие клавиши Ctrl+Z / Ctrl+Y / Enter / Esc
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      e.preventDefault();
      redo();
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
    if (!tabState.open || e.originalEvent.button !== 0) return;
    downScreenPt = e.point;

    if (tabState.tool === 'brush') {
      tabState.isFreehandDown = true;
      tabState.draftPts = [[e.lngLat.lng, e.lngLat.lat]];
      map.dragPan.disable();
      renderDraftPreview();
    }
  });

  map.on('mousemove', (e) => {
    tabState.cursorLngLat = [e.lngLat.lng, e.lngLat.lat];
    if (!tabState.open) return;

    if (tabState.isFreehandDown && tabState.tool === 'brush') {
      tabState.draftPts.push([e.lngLat.lng, e.lngLat.lat]);
      renderDraftPreview();
    } else if (tabState.draftPts.length) {
      renderDraftPreview();
    }
  });

  map.on('mouseup', (e) => {
    if (!tabState.open || e.originalEvent.button !== 0) return;

    // Завершение свободной кисти
    if (tabState.isFreehandDown && tabState.tool === 'brush') {
      tabState.isFreehandDown = false;
      map.dragPan.enable();
      if (tabState.draftPts.length >= 2) {
        pushHistory();
        tabState.items.push({
          id: Date.now() + Math.random(),
          type: 'brush',
          color: tabState.color,
          width: tabState.width,
          coords: simplifyCoords(tabState.draftPts, 0.0012)
        });
        saveToStorage();
      }
      tabState.draftPts = [];
      renderTabletLayers();
      return;
    }

    // Если игрок перетаскивал карту (> 5 px), не ставим точку
    if (downScreenPt && Math.hypot(e.point.x - downScreenPt.x, e.point.y - downScreenPt.y) > 5) {
      return;
    }

    const pt = [e.lngLat.lng, e.lngLat.lat];

    if (tabState.tool === 'eraser') {
      eraseAtPoint(e.point);
    } else if (tabState.tool === 'marker') {
      pushHistory();
      tabState.items.push({
        id: Date.now() + Math.random(),
        type: 'marker',
        kind: tabState.markerKind,
        coord: pt
      });
      saveToStorage();
      renderTabletLayers();
    } else if (tabState.tool === 'text') {
      openTextPopover(e.point, e.lngLat);
    } else if (tabState.tool === 'arrow') {
      tabState.draftPts.push(pt);
      if (tabState.draftPts.length === 2) {
        pushHistory();
        tabState.items.push({
          id: Date.now() + Math.random(),
          type: 'arrow',
          color: tabState.color,
          width: tabState.width,
          coords: [...tabState.draftPts]
        });
        tabState.draftPts = [];
        saveToStorage();
      }
      renderTabletLayers();
    } else if (tabState.tool === 'curved_arrow') {
      tabState.draftPts.push(pt);
      if (tabState.draftPts.length === 3) {
        pushHistory();
        tabState.items.push({
          id: Date.now() + Math.random(),
          type: 'curved_arrow',
          color: tabState.color,
          width: tabState.width,
          coords: [...tabState.draftPts]
        });
        tabState.draftPts = [];
        saveToStorage();
      }
      renderTabletLayers();
    } else if (tabState.tool === 'line' || tabState.tool === 'polygon') {
      tabState.draftPts.push(pt);
      renderDraftPreview();
    }
  });

  // Двойной клик завершает линию фронта или полигон
  map.on('dblclick', (e) => {
    if (!tabState.open) return;
    if (tabState.tool === 'line' || tabState.tool === 'polygon') {
      e.preventDefault();
      // Убираем дублирующую точку от второго клика
      if (tabState.draftPts.length > 2) tabState.draftPts.pop();
      commitDraftPolyline();
    }
  });

  // Правый клик отменяет текущий недорисованный эскиз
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

  loadFromStorage();
  checkUrlHashPlan();
  mountTabletUI();

  const attach = () => {
    registerTabletIcons(map);
    ensureTabletLayers(map);
    setupCanvasDrawing(map);
    renderTabletLayers();
  };

  if (map.isStyleLoaded()) {
    attach();
  } else {
    map.once('load', attach);
  }
}

initTablet();