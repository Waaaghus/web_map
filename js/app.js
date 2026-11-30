const BASE_URL = new URL('./', window.location.href).href;

const POLITY_META = {
  palace: { label: 'Дворцовое царство', color: '#c0483e' },
  tribal: { label: 'Племенной союз', color: '#7d8f4f' },
  maritime: { label: 'Морская держава', color: '#2b8a9e' }
};

const CITY_TIER_LABEL = {
  1: 'Дворцовый центр',
  2: 'Крупный центр',
  3: 'Поселение'
};

const CULTURE_PALETTE = [
  '#c76b4a', '#4f86b8', '#6e9c5f', '#b58d3d',
  '#8c63a8', '#3e9c92', '#c45e7e', '#7f8c9a'
];

const appState = {
  map: null,
  bounds: null,
  manifest: null,
  currentTurnId: null,
  currentMode: 'political',
  lore: { states: {}, cities: {} },
  turnData: { states: null, cities: null, labels: null },
  hoveredStateId: null,
  selectedStateId: null,
  cultureColors: {},
  registeredHatches: new Set(),
  // Задел под Этапы 2 и 3: когда активен инструмент рисования/маршрута, клики по карточкам отключаются
  interactionBlocked: false
};

/* ========================= Вспомогательные функции ========================= */

async function fetchJson(relPath) {
  const res = await fetch(`${BASE_URL}${relPath}`, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Не удалось загрузить ${relPath} (${res.status})`);
  return res.json();
}

function hexToRgba(hex, alpha = 1) {
  const clean = (hex || '#888888').replace('#', '').trim();
  const full = clean.length === 3
    ? clean.split('').map(c => c + c).join('')
    : clean.padEnd(6, '8').slice(0, 6);
  const n = parseInt(full, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function extractBbox(geojson) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const walk = (coords) => {
    if (typeof coords[0] === 'number') {
      if (coords[0] < minX) minX = coords[0];
      if (coords[0] > maxX) maxX = coords[0];
      if (coords[1] < minY) minY = coords[1];
      if (coords[1] > maxY) maxY = coords[1];
    } else {
      for (const c of coords) walk(c);
    }
  };
  for (const f of geojson.features || []) {
    if (f.geometry?.coordinates) walk(f.geometry.coordinates);
  }
  return [[minX, minY], [maxX, maxY]];
}

// Вычисление ориентированной площади кольца (для направления внутренней каймы)
function ringSignedArea(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[i + 1];
    sum += (x1 * y2 - x2 * y1);
  }
  return sum;
}

// Приводим внешние контуры полигонов к обходу по часовой стрелке (CW),
// чтобы положительный line-offset в MapLibre всегда шёл строго ВНУТРЬ государства
function normalizeStatesGeojson(raw) {
  const data = structuredClone(raw);
  const ensurePoly = (polyCoords) => polyCoords.map((ring, idx) => {
    const area = ringSignedArea(ring);
    // Внешнее кольцо: хотим CW (area < 0); внутреннее отверстие: хотим CCW (area > 0)
    const shouldReverse = idx === 0 ? area > 0 : area < 0;
    return shouldReverse ? [...ring].reverse() : ring;
  });

  data.features.forEach((f, idx) => {
    f.id = idx + 1; // стабильный числовой id для hover/selected
    const props = f.properties || {};
    props.color = props.color || '#8c8c8c';
    props.polity_type = props.polity_type || 'palace';
    if (props.polity_type === 'tribal') {
      props._hatch_id = `hatch-${props.color.toLowerCase().replace('#', '')}`;
    }
    if (f.geometry?.type === 'Polygon') {
      f.geometry.coordinates = ensurePoly(f.geometry.coordinates);
    } else if (f.geometry?.type === 'MultiPolygon') {
      f.geometry.coordinates = f.geometry.coordinates.map(ensurePoly);
    }
  });
  return data;
}

// Сглаживание Чайкина для изогнутых подписей государств (аналог smooth($geometry, 4) в QGIS)
function chaikinLine(coords, iterations = 3) {
  let pts = coords;
  for (let it = 0; it < iterations; it++) {
    if (pts.length < 3) break;
    const next = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const [x0, y0] = pts[i];
      const [x1, y1] = pts[i + 1];
      next.push([0.75 * x0 + 0.25 * x1, 0.75 * y0 + 0.25 * y1]);
      next.push([0.25 * x0 + 0.75 * x1, 0.25 * y0 + 0.75 * y1]);
    }
    next.push(pts[pts.length - 1]);
    pts = next;
  }
  return pts;
}

function smoothLabelsGeojson(raw) {
  const data = structuredClone(raw);
  for (const f of data.features || []) {
    if (f.geometry?.type === 'LineString') {
      f.geometry.coordinates = chaikinLine(f.geometry.coordinates, 3);
    } else if (f.geometry?.type === 'MultiLineString') {
      f.geometry.coordinates = f.geometry.coordinates.map(line => chaikinLine(line, 3));
    }
  }
  return data;
}

/* ==================== Генерация текстур и маркеров ==================== */

function registerCityIcons(map) {
  // 1. Дворцовый центр — красный квадрат с тёмной рамкой
  {
    const s = 22;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#1b1614';
    ctx.fillRect(3, 3, 16, 16);
    ctx.fillStyle = '#c8322b';
    ctx.fillRect(5, 5, 12, 12);
    const img = ctx.getImageData(0, 0, s, s);
    map.addImage('city-palace', { width: s, height: s, data: new Uint8Array(img.data.buffer) }, { pixelRatio: 2 });
  }
  // 2. Крупный центр — светлый кружок с тёмной обводкой
  {
    const s = 20;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');
    ctx.beginPath();
    ctx.arc(10, 10, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = '#f5f0e6';
    ctx.fill();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = '#1f1b18';
    ctx.stroke();
    const img = ctx.getImageData(0, 0, s, s);
    map.addImage('city-major', { width: s, height: s, data: new Uint8Array(img.data.buffer) }, { pixelRatio: 2 });
  }
  // 3. Поселение — маленькая тёмная точка со светлым ободком
  {
    const s = 14;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');
    ctx.beginPath();
    ctx.arc(7, 7, 4.2, 0, Math.PI * 2);
    ctx.fillStyle = '#f5f0e6';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(7, 7, 3.0, 0, Math.PI * 2);
    ctx.fillStyle = '#231e1b';
    ctx.fill();
    const img = ctx.getImageData(0, 0, s, s);
    map.addImage('city-minor', { width: s, height: s, data: new Uint8Array(img.data.buffer) }, { pixelRatio: 2 });
  }
}

function ensureHatchPatterns(map, statesGeojson) {
  for (const f of statesGeojson.features) {
    const { polity_type, color, _hatch_id } = f.properties;
    if (polity_type !== 'tribal' || !_hatch_id || appState.registeredHatches.has(_hatch_id)) continue;

    const size = 16;
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, size, size);

    // Бесшовная диагональная штриховка 45°
    ctx.strokeStyle = hexToRgba(color, 0.52);
    ctx.lineWidth = 3.2;
    for (const offset of [0, size, size * 2]) {
      ctx.beginPath();
      ctx.moveTo(-4, offset + 4);
      ctx.lineTo(offset + 4, -4);
      ctx.stroke();
    }

    const img = ctx.getImageData(0, 0, size, size);
    map.addImage(_hatch_id, { width: size, height: size, data: new Uint8Array(img.data.buffer) });
    appState.registeredHatches.add(_hatch_id);
  }
}

/* ==================== Инициализация карты и слоёв ==================== */

function buildStyle(bounds) {
  return {
    version: 8,
    glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
    sources: {
      relief: {
        type: 'raster',
        tiles: [`${BASE_URL}tiles/relief/{z}/{x}/{y}.jpg`],
        tileSize: 256,
        minzoom: 7,
        maxzoom: 11,
        scheme: 'xyz',
        bounds: [bounds[0][0], bounds[0][1], bounds[1][0], bounds[1][1]]
      },
      water: {
        type: 'raster',
        tiles: [`${BASE_URL}tiles/water/{z}/{x}/{y}.png`],
        tileSize: 256,
        minzoom: 7,
        maxzoom: 11,
        scheme: 'xyz',
        bounds: [bounds[0][0], bounds[0][1], bounds[1][0], bounds[1][1]]
      },
      states: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      state_labels: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      cities: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } }
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#183d63' } },

      // 1. Нижний слой — рельеф
      { id: 'relief-layer', type: 'raster', source: 'relief' },

      // 2. Государства (под водой, чтобы реки и берега перекрывали края полигонов)
      // 2а. Базовая полупрозрачная подложка (меняется в зависимости от режима карты)
      {
        id: 'states-fill',
        type: 'fill',
        source: 'states',
        paint: {
          'fill-color': ['get', 'color'],
          'fill-opacity': [
            'case',
            ['boolean', ['feature-state', 'selected'], false], 0.30,
            ['boolean', ['feature-state', 'hover'], false], 0.22,
            ['==', ['get', 'polity_type'], 'tribal'], 0.04,
            0.09
          ]
        }
      },
      // 2б. Диагональная штриховка племён
      {
        id: 'states-tribal-hatch',
        type: 'fill',
        source: 'states',
        filter: ['==', ['get', 'polity_type'], 'tribal'],
        paint: {
          'fill-pattern': ['get', '_hatch_id'],
          'fill-opacity': 0.88
        }
      },
      // 2в. Мягкая внутренняя цветная кайма (дворцовые и морские державы)
      {
        id: 'states-inner-glow',
        type: 'line',
        source: 'states',
        filter: ['!=', ['get', 'polity_type'], 'tribal'],
        paint: {
          'line-color': ['get', 'color'],
          'line-width': ['interpolate', ['linear'], ['zoom'], 7, 9, 10, 18, 12, 26],
          'line-offset': ['interpolate', ['linear'], ['zoom'], 7, 4.5, 10, 9, 12, 13],
          'line-blur': ['interpolate', ['linear'], ['zoom'], 7, 7, 10, 14, 12, 20],
          'line-opacity': 0.62
        }
      },
      // 2г. Чёткий пунктирный контур границ дворцовых государств
      {
        id: 'states-border',
        type: 'line',
        source: 'states',
        filter: ['==', ['get', 'polity_type'], 'palace'],
        paint: {
          'line-color': '#2b241f',
          'line-width': ['interpolate', ['linear'], ['zoom'], 7, 0.9, 11, 1.6],
          'line-dasharray': [4, 2.5],
          'line-opacity': 0.72
        }
      },
      // 2д. Подсветка контура при наведении / выборе
      {
        id: 'states-highlight-line',
        type: 'line',
        source: 'states',
        paint: {
          'line-color': '#f6e7c1',
          'line-width': [
            'case',
            ['boolean', ['feature-state', 'selected'], false], 2.4,
            ['boolean', ['feature-state', 'hover'], false], 1.6,
            0
          ],
          'line-opacity': 0.9
        }
      },

      // 3. Прозрачный слой воды, рек и берегового свечения ПОВЕРХ государств
      { id: 'water-layer', type: 'raster', source: 'water' },

      // 4. Изогнутые названия государств
      {
        id: 'state-labels-layer',
        type: 'symbol',
        source: 'state_labels',
        layout: {
          'symbol-placement': 'line',
          'symbol-spacing': 9999,
          'text-field': ['upcase', ['get', 'name']],
          'text-font': ['Noto Sans Bold'],
          'text-letter-spacing': 0.26,
          'text-max-angle': 38,
          'text-size': [
            'interpolate', ['linear'], ['zoom'],
            7, ['case', ['==', ['to-number', ['get', 'tier']], 1], 11.5, 9.2],
            9, ['case', ['==', ['to-number', ['get', 'tier']], 1], 15, 11.8],
            11, ['case', ['==', ['to-number', ['get', 'tier']], 1], 19, 14.5]
          ],
          'text-allow-overlap': false
        },
        paint: {
          'text-color': '#231f1d',
          'text-opacity': 0.88,
          'text-halo-color': 'rgba(245, 241, 232, 0.82)',
          'text-halo-width': 1.7,
          'text-halo-blur': 0.5
        }
      },

      // 5. Города (3 уровня иерархии по полю tier)
      {
        id: 'cities-tier-3',
        type: 'symbol',
        source: 'cities',
        minzoom: 9.5,
        filter: ['>=', ['to-number', ['get', 'tier']], 3],
        layout: {
          'icon-image': 'city-minor',
          'icon-allow-overlap': true,
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 11,
          'text-offset': [0.55, -0.55],
          'text-anchor': 'bottom-left'
        },
        paint: {
          'text-color': '#1f1c19',
          'text-halo-color': 'rgba(248, 245, 238, 0.92)',
          'text-halo-width': 1.4
        }
      },
      {
        id: 'cities-tier-2',
        type: 'symbol',
        source: 'cities',
        minzoom: 8.2,
        filter: ['==', ['to-number', ['get', 'tier']], 2],
        layout: {
          'icon-image': 'city-major',
          'icon-allow-overlap': true,
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 8.2, 11, 11, 13],
          'text-offset': [0.65, -0.6],
          'text-anchor': 'bottom-left'
        },
        paint: {
          'text-color': '#1a1715',
          'text-halo-color': 'rgba(248, 245, 238, 0.94)',
          'text-halo-width': 1.5
        }
      },
      {
        id: 'cities-tier-1',
        type: 'symbol',
        source: 'cities',
        minzoom: 7,
        filter: ['==', ['to-number', ['get', 'tier']], 1],
        layout: {
          'icon-image': 'city-palace',
          'icon-allow-overlap': true,
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Bold'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 7, 11.5, 10, 13.5],
          'text-offset': [0.75, -0.65],
          'text-anchor': 'bottom-left'
        },
        paint: {
          'text-color': '#181412',
          'text-halo-color': 'rgba(250, 247, 240, 0.95)',
          'text-halo-width': 1.6
        }
      }
    ]
  };
}

/* ==================== Загрузка хода и режимы карты ==================== */

async function loadTurn(turnId) {
  const turn = appState.manifest.turns.find(t => t.id === turnId) || appState.manifest.turns[0];
  if (!turn) return;

  appState.currentTurnId = turn.id;
  clearSelectedState();

  const [rawStates, cities, rawLabels] = await Promise.all([
    fetchJson(`${turn.path}/states.geojson`),
    fetchJson(`${turn.path}/cities.geojson`),
    fetchJson(`${turn.path}/state_labels.geojson`)
  ]);

  const states = normalizeStatesGeojson(rawStates);
  const labels = smoothLabelsGeojson(rawLabels);

  appState.turnData = { states, cities, labels };
  buildCulturePalette(states);
  ensureHatchPatterns(appState.map, states);

  appState.map.getSource('states').setData(states);
  appState.map.getSource('cities').setData(cities);
  appState.map.getSource('state_labels').setData(labels);

  applyMapMode(appState.currentMode);
  updateTimelineUI();
}

function buildCulturePalette(states) {
  const unique = [...new Set(states.features.map(f => f.properties.culture || 'Не указана'))].sort();
  appState.cultureColors = {};
  unique.forEach((c, i) => {
    appState.cultureColors[c] = CULTURE_PALETTE[i % CULTURE_PALETTE.length];
  });
}

function applyMapMode(mode) {
  appState.currentMode = mode;
  const map = appState.map;
  if (!map || !map.getLayer('states-fill')) return;

  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });

  const showStates = mode !== 'physical';
  const isPolitical = mode === 'political';

  map.setLayoutProperty('states-fill', 'visibility', showStates ? 'visible' : 'none');
  map.setLayoutProperty('states-highlight-line', 'visibility', showStates ? 'visible' : 'none');
  map.setLayoutProperty('states-tribal-hatch', 'visibility', isPolitical ? 'visible' : 'none');
  map.setLayoutProperty('states-inner-glow', 'visibility', isPolitical ? 'visible' : 'none');
  map.setLayoutProperty('states-border', 'visibility', showStates ? 'visible' : 'none');

  if (mode === 'political') {
    map.setPaintProperty('states-fill', 'fill-color', ['get', 'color']);
    map.setPaintProperty('states-fill', 'fill-opacity', [
      'case',
      ['boolean', ['feature-state', 'selected'], false], 0.30,
      ['boolean', ['feature-state', 'hover'], false], 0.22,
      ['==', ['get', 'polity_type'], 'tribal'], 0.04,
      0.09
    ]);
    map.setFilter('states-border', ['==', ['get', 'polity_type'], 'palace']);
    renderLegend([]);
  } else if (mode === 'culture') {
    const matchExpr = ['match', ['coalesce', ['get', 'culture'], 'Не указана']];
    const items = [];
    for (const [culture, color] of Object.entries(appState.cultureColors)) {
      matchExpr.push(culture, color);
      items.push({ label: culture, color });
    }
    matchExpr.push('#7a7a7a');
    map.setPaintProperty('states-fill', 'fill-color', matchExpr);
    map.setPaintProperty('states-fill', 'fill-opacity', [
      'case',
      ['boolean', ['feature-state', 'selected'], false], 0.52,
      ['boolean', ['feature-state', 'hover'], false], 0.45,
      0.34
    ]);
    map.setFilter('states-border', null);
    renderLegend(items);
  } else if (mode === 'polity') {
    map.setPaintProperty('states-fill', 'fill-color', [
      'match', ['get', 'polity_type'],
      'palace', POLITY_META.palace.color,
      'tribal', POLITY_META.tribal.color,
      'maritime', POLITY_META.maritime.color,
      '#7a7a7a'
    ]);
    map.setPaintProperty('states-fill', 'fill-opacity', [
      'case',
      ['boolean', ['feature-state', 'selected'], false], 0.52,
      ['boolean', ['feature-state', 'hover'], false], 0.45,
      0.34
    ]);
    map.setFilter('states-border', null);
    renderLegend(Object.values(POLITY_META));
  } else {
    renderLegend([]);
  }
}

function renderLegend(items) {
  const box = document.getElementById('legend-box');
  const list = document.getElementById('legend-items');
  if (!items.length) {
    box.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  list.innerHTML = items.map(it => `
    <div class="legend-row">
      <span class="legend-swatch" style="background:${it.color}"></span>
      <span>${it.label}</span>
    </div>
  `).join('');
}

/* ==================== Карточки объектов и поиск ==================== */

function clearSelectedState() {
  if (appState.selectedStateId != null && appState.map) {
    appState.map.setFeatureState({ source: 'states', id: appState.selectedStateId }, { selected: false });
    appState.selectedStateId = null;
  }
}

function openInfoCard(kind, feature) {
  const p = feature.properties || {};
  const name = p.name || 'Без названия';
  const loreEntry = (kind === 'state' ? appState.lore.states : appState.lore.cities)?.[name];

  document.getElementById('info-badge').textContent = kind === 'state' ? 'Государство / область' : 'Населённый пункт';
  document.getElementById('info-title').textContent = loreEntry?.title || name;

  const metaRows = kind === 'state'
    ? [
        ['Столица', p.capital || '—'],
        ['Строй', POLITY_META[p.polity_type]?.label || p.polity_type || '—'],
        ['Культура', p.culture || '—']
      ]
    : [
        ['Государство', p.state || '—'],
        ['Статус', CITY_TIER_LABEL[Number(p.tier)] || `Уровень ${p.tier || '—'}`],
        ['Столица', Number(p.is_capital) === 1 ? 'Да' : 'Нет']
      ];

  document.getElementById('info-meta').innerHTML = metaRows
    .map(([k, v]) => `<div class="meta-key">${k}</div><div class="meta-val">${v}</div>`)
    .join('');

  document.getElementById('info-summary').textContent =
    loreEntry?.summary || `Описание для «${name}» пока не заполнено. Добавьте запись в data/lore.json.`;

  const linkEl = document.getElementById('info-discord');
  if (loreEntry?.discord_url) {
    linkEl.href = loreEntry.discord_url;
    linkEl.classList.remove('hidden');
  } else {
    linkEl.classList.add('hidden');
  }

  document.getElementById('info-card').classList.remove('hidden');
}

function setupSearch() {
  const input = document.getElementById('search-input');
  const box = document.getElementById('search-results');

  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    if (!q) {
      box.classList.add('hidden');
      return;
    }
    const matches = [];
    for (const f of appState.turnData.states?.features || []) {
      if ((f.properties.name || '').toLowerCase().includes(q)) {
        matches.push({ kind: 'state', label: f.properties.name, sub: 'Государство', feature: f });
      }
    }
    for (const f of appState.turnData.cities?.features || []) {
      if ((f.properties.name || '').toLowerCase().includes(q)) {
        matches.push({ kind: 'city', label: f.properties.name, sub: f.properties.state || 'Город', feature: f });
      }
    }

    if (!matches.length) {
      box.innerHTML = `<div class="search-item"><small>Ничего не найдено</small></div>`;
    } else {
      box.innerHTML = matches.slice(0, 12).map((m, idx) => `
        <div class="search-item" data-idx="${idx}">
          <span>${m.label}</span>
          <small>${m.sub}</small>
        </div>
      `).join('');
      box.querySelectorAll('.search-item').forEach(el => {
        el.addEventListener('click', () => {
          const item = matches[Number(el.dataset.idx)];
          focusFeature(item.kind, item.feature);
          box.classList.add('hidden');
          input.value = item.label;
        });
      });
    }
    box.classList.remove('hidden');
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('.search-wrap')) box.classList.add('hidden');
  });
}

function focusFeature(kind, feature) {
  const map = appState.map;
  clearSelectedState();
  if (kind === 'city') {
    map.flyTo({ center: feature.geometry.coordinates, zoom: Math.max(map.getZoom(), 9.8), duration: 700 });
  } else {
    const bbox = extractBbox({ features: [feature] });
    map.fitBounds(bbox, { padding: 80, maxZoom: 10.5, duration: 700 });
    if (feature.id != null) {
      appState.selectedStateId = feature.id;
      map.setFeatureState({ source: 'states', id: feature.id }, { selected: true });
    }
  }
  openInfoCard(kind, feature);
}

/* ==================== Таймлайн и события интерфейса ==================== */

function updateTimelineUI() {
  const turns = appState.manifest.turns;
  const idx = turns.findIndex(t => t.id === appState.currentTurnId);
  const select = document.getElementById('turn-select');
  select.innerHTML = turns.map(t => `<option value="${t.id}">${t.label}</option>`).join('');
  select.value = appState.currentTurnId;

  document.getElementById('turn-date').textContent = turns[idx]?.date || '';
  document.getElementById('btn-turn-prev').disabled = idx <= 0;
  document.getElementById('btn-turn-next').disabled = idx >= turns.length - 1;
}

function setupUIEvents() {
  document.getElementById('btn-toggle-panel').addEventListener('click', (e) => {
    const body = document.getElementById('panel-body');
    const collapsed = body.classList.toggle('collapsed');
    e.currentTarget.textContent = collapsed ? '▸' : '▾';
  });

  document.querySelectorAll('.mode-btn').forEach(btn => {
    btn.addEventListener('click', () => applyMapMode(btn.dataset.mode));
  });

  document.getElementById('btn-reset-view').addEventListener('click', () => {
    appState.map.fitBounds(appState.bounds, { padding: 10, duration: 500 });
  });

  document.getElementById('chk-labels').addEventListener('change', (e) => {
    const vis = e.target.checked ? 'visible' : 'none';
    for (const id of ['state-labels-layer', 'cities-tier-1', 'cities-tier-2', 'cities-tier-3']) {
      if (appState.map.getLayer(id)) appState.map.setLayoutProperty(id, 'visibility', vis);
    }
  });

  document.getElementById('btn-close-info').addEventListener('click', () => {
    document.getElementById('info-card').classList.add('hidden');
    clearSelectedState();
  });

  document.getElementById('turn-select').addEventListener('change', (e) => loadTurn(e.target.value));
  document.getElementById('btn-turn-prev').addEventListener('click', () => {
    const idx = appState.manifest.turns.findIndex(t => t.id === appState.currentTurnId);
    if (idx > 0) loadTurn(appState.manifest.turns[idx - 1].id);
  });
  document.getElementById('btn-turn-next').addEventListener('click', () => {
    const idx = appState.manifest.turns.findIndex(t => t.id === appState.currentTurnId);
    if (idx < appState.manifest.turns.length - 1) loadTurn(appState.manifest.turns[idx + 1].id);
  });

  setupSearch();
}

function setupMapInteractions(map) {
  const cityLayers = ['cities-tier-1', 'cities-tier-2', 'cities-tier-3'];
  const hoverLabel = document.getElementById('status-hover');
  const coordsLabel = document.getElementById('status-coords');

  map.on('mousemove', (e) => {
    coordsLabel.textContent = `${e.lngLat.lat.toFixed(3)}°N, ${e.lngLat.lng.toFixed(3)}°E | z${map.getZoom().toFixed(1)}`;
    if (appState.interactionBlocked) return;

    const cityHits = map.queryRenderedFeatures(e.point, { layers: cityLayers });
    const stateHits = appState.currentMode !== 'physical'
      ? map.queryRenderedFeatures(e.point, { layers: ['states-fill'] })
      : [];

    const nextHoverId = stateHits[0]?.id ?? null;
    if (appState.hoveredStateId !== nextHoverId) {
      if (appState.hoveredStateId != null) {
        map.setFeatureState({ source: 'states', id: appState.hoveredStateId }, { hover: false });
      }
      appState.hoveredStateId = nextHoverId;
      if (nextHoverId != null) {
        map.setFeatureState({ source: 'states', id: nextHoverId }, { hover: true });
      }
    }

    if (cityHits.length) {
      map.getCanvas().style.cursor = 'pointer';
      const c = cityHits[0].properties;
      hoverLabel.textContent = `${c.name}${c.state ? ` (${c.state})` : ''}`;
    } else if (stateHits.length) {
      map.getCanvas().style.cursor = 'pointer';
      hoverLabel.textContent = stateHits[0].properties.name;
    } else {
      map.getCanvas().style.cursor = '';
      hoverLabel.textContent = 'Море / нейтральная территория';
    }
  });

  map.on('click', (e) => {
    if (appState.interactionBlocked) return;

    const cityHits = map.queryRenderedFeatures(e.point, { layers: cityLayers });
    if (cityHits.length) {
      clearSelectedState();
      openInfoCard('city', cityHits[0]);
      return;
    }

    if (appState.currentMode !== 'physical') {
      const stateHits = map.queryRenderedFeatures(e.point, { layers: ['states-fill'] });
      if (stateHits.length) {
        clearSelectedState();
        appState.selectedStateId = stateHits[0].id;
        map.setFeatureState({ source: 'states', id: stateHits[0].id }, { selected: true });
        openInfoCard('state', stateHits[0]);
        return;
      }
    }

    clearSelectedState();
    document.getElementById('info-card').classList.add('hidden');
  });
}

/* ==================== Старт приложения ==================== */

async function init() {
  const [boundsGeojson, manifest, lore] = await Promise.all([
    fetchJson('data/bounds.geojson'),
    fetchJson('data/turns/manifest.json'),
    fetchJson('data/lore.json').catch(() => ({ states: {}, cities: {} }))
  ]);

  appState.bounds = extractBbox(boundsGeojson);
  appState.manifest = manifest;
  appState.lore = lore;

  const map = new maplibregl.Map({
    container: 'map',
    style: buildStyle(appState.bounds),
    bounds: appState.bounds,
    fitBoundsOptions: { padding: 10 },
    maxBounds: appState.bounds,
    minZoom: 7,
    maxZoom: 11,
    dragRotate: false,
    pitchWithRotate: false,
    preserveDrawingBuffer: true
  });

  appState.map = map;
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
  map.addControl(new maplibregl.ScaleControl({ maxWidth: 120, unit: 'metric' }), 'bottom-right');

  // Экспорт API для модулей Этапов 2 и 3 (поиск пути, планшет, скриншоты)
  window.VpiMap = {
    appState,
    baseUrl: BASE_URL,
    setInteractionBlocked: (flag) => { appState.interactionBlocked = !!flag; }
  };

  map.on('load', async () => {
    registerCityIcons(map);
    setupUIEvents();
    setupMapInteractions(map);
    await loadTurn(manifest.defaultTurn || manifest.turns[0].id);
  });
}

init().catch(err => {
  console.error(err);
  alert(`Ошибка запуска карты: ${err.message}`);
});