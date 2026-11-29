const MODES = {
  infantry: {
    id: 'infantry',
    label: 'Пехота',
    sub: '~25 км/день · суша',
    speed: 25,
    domain: 'land',
    color: '#e05a47',
    outline: '#2b120e'
  },
  cavalry: {
    id: 'cavalry',
    label: 'Колесницы / быстрый',
    sub: '~40 км/день · равнины',
    speed: 40,
    domain: 'land',
    color: '#e5a93c',
    outline: '#2e2008'
  },
  fleet: {
    id: 'fleet',
    label: 'Флот',
    sub: '~90 км/день · море',
    speed: 90,
    domain: 'sea',
    color: '#46c6e8',
    outline: '#092736'
  },
  ruler: {
    id: 'ruler',
    label: 'Линейка',
    sub: 'прямая без рельефа',
    speed: 25,
    domain: 'any',
    color: '#f2eadc',
    outline: '#1e1b18'
  }
};

const routingState = {
  active: false,
  mode: 'infantry',
  grid: null,
  gridError: null,
  waypoints: [],
  map: null,
  layersReady: false
};

/* ========================= Геометрия и утилиты ========================= */

function haversineKm(a, b) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const lat1 = toRad(a[1]);
  const lat2 = toRad(b[1]);
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

class MinHeap {
  constructor() {
    this.data = [];
  }
  get size() {
    return this.data.length;
  }
  push(node) {
    const a = this.data;
    a.push(node);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.data;
    if (!a.length) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      const n = a.length;
      while (true) {
        let best = i;
        const l = i * 2 + 1;
        const r = i * 2 + 2;
        if (l < n && a[l].f < a[best].f) best = l;
        if (r < n && a[r].f < a[best].f) best = r;
        if (best === i) break;
        [a[i], a[best]] = [a[best], a[i]];
        i = best;
      }
    }
    return top;
  }
}

/* ==================== Работа с сеткой и алгоритм A* ==================== */

function cellElev(rawVal) {
  if (rawVal < 0) return 0;
  return rawVal >= 10000 ? rawVal - 10000 : rawVal;
}

function cellHasRiver(rawVal) {
  return rawVal >= 10000;
}

function lngLatToCell(grid, lng, lat) {
  const [west, south, east, north] = grid.bounds;
  const col = Math.max(0, Math.min(grid.cols - 1, Math.floor(((lng - west) / (east - west)) * grid.cols)));
  const row = Math.max(0, Math.min(grid.rows - 1, Math.floor(((north - lat) / (north - south)) * grid.rows)));
  return [col, row];
}

function cellToLngLat(grid, col, row) {
  const [west, south, east, north] = grid.bounds;
  const lng = west + ((col + 0.5) / grid.cols) * (east - west);
  const lat = north - ((row + 0.5) / grid.rows) * (north - south);
  return [lng, lat];
}

// -1 = море, -2 = озеро, >= 0 = суша (с рекой если >= 10000)
function isPassable(grid, col, row, domain) {
  if (col < 0 || col >= grid.cols || row < 0 || row >= grid.rows) return false;
  const val = grid.cells[row * grid.cols + col];
  return domain === 'land' ? val >= 0 : val === -1;
}

function snapToPassable(grid, startCol, startRow, domain, maxRadius = 5) {
  if (isPassable(grid, startCol, startRow, domain)) return [startCol, startRow];
  let best = null;
  let bestDist2 = Infinity;
  for (let rad = 1; rad <= maxRadius; rad++) {
    for (let dr = -rad; dr <= rad; dr++) {
      for (let dc = -rad; dc <= rad; dc++) {
        if (Math.abs(dr) !== rad && Math.abs(dc) !== rad) continue;
        const c = startCol + dc;
        const r = startRow + dr;
        if (!isPassable(grid, c, r, domain)) continue;
        const d2 = dc * dc + dr * dr;
        if (d2 < bestDist2) {
          bestDist2 = d2;
          best = [c, r];
        }
      }
    }
    if (best) return best;
  }
  return null;
}

function isCoastalWater(grid, col, row) {
  for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const nc = col + dc;
    const nr = row + dr;
    if (nc >= 0 && nc < grid.cols && nr >= 0 && nr < grid.rows) {
      if (grid.cells[nr * grid.cols + nc] >= 0) return true;
    }
  }
  return false;
}

function runAStarSegment(grid, startLngLat, endLngLat, modeId) {
  const mode = MODES[modeId];
  const [sc0, sr0] = lngLatToCell(grid, startLngLat[0], startLngLat[1]);
  const [ec0, er0] = lngLatToCell(grid, endLngLat[0], endLngLat[1]);

  const startCell = snapToPassable(grid, sc0, sr0, mode.domain, 5);
  const endCell = snapToPassable(grid, ec0, er0, mode.domain, 5);
  if (!startCell || !endCell) {
    return { ok: false, reason: mode.domain === 'land' ? 'Точка находится в море или крупном озере.' : 'Точка находится глубоко на суше.' };
  }

  const [sc, sr] = startCell;
  const [ec, er] = endCell;
  const cols = grid.cols;
  const rows = grid.rows;
  const total = cols * rows;

  const [west, south, east, north] = grid.bounds;
  const midLatRad = (((south + north) / 2) * Math.PI) / 180;
  const kmPerCol = ((east - west) / cols) * 111.32 * Math.cos(midLatRad);
  const kmPerRow = ((north - south) / rows) * 110.574;
  const kmDiag = Math.hypot(kmPerCol, kmPerRow);

  const startIdx = sr * cols + sc;
  const endIdx = er * cols + ec;

  if (startIdx === endIdx) {
    const d = haversineKm(startLngLat, endLngLat);
    return {
      ok: true,
      coords: [startLngLat, endLngLat],
      rawKm: d,
      equivKm: d,
      maxElev: cellElev(grid.cells[startIdx]),
      ascent: 0,
      crossings: 0
    };
  }

  const gScore = new Float32Array(total);
  gScore.fill(Infinity);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);

  const heap = new MinHeap();
  gScore[startIdx] = 0;
  heap.push({ idx: startIdx, f: Math.hypot((ec - sc) * kmPerCol, (er - sr) * kmPerRow) });

  const dirs = [
    [1, 0, kmPerCol], [-1, 0, kmPerCol],
    [0, 1, kmPerRow], [0, -1, kmPerRow],
    [1, 1, kmDiag], [-1, 1, kmDiag],
    [1, -1, kmDiag], [-1, -1, kmDiag]
  ];

  let found = false;
  while (heap.size > 0) {
    const cur = heap.pop();
    const curIdx = cur.idx;
    if (closed[curIdx]) continue;
    closed[curIdx] = 1;

    if (curIdx === endIdx) {
      found = true;
      break;
    }

    const c = curIdx % cols;
    const r = (curIdx / cols) | 0;
    const curRaw = grid.cells[curIdx];
    const curH = cellElev(curRaw);
    const curRiver = cellHasRiver(curRaw);
    const curG = gScore[curIdx];

    for (let d = 0; d < 8; d++) {
      const dc = dirs[d][0];
      const dr = dirs[d][1];
      const nc = c + dc;
      const nr = r + dr;
      if (!isPassable(grid, nc, nr, mode.domain)) continue;

      if (dc !== 0 && dr !== 0) {
        const adj1 = isPassable(grid, c + dc, r, mode.domain);
        const adj2 = isPassable(grid, c, r + dr, mode.domain);
        if (mode.domain === 'sea') {
          if (!adj1 || !adj2) continue;
        } else {
          if (!adj1 && !adj2) continue;
        }
      }

      const nIdx = nr * cols + nc;
      if (closed[nIdx]) continue;

      const stepKm = dirs[d][2];
      let mult = 1.0;
      let extraPenaltyKm = 0;

      if (mode.domain === 'land') {
        const nextRaw = grid.cells[nIdx];
        const nextH = cellElev(nextRaw);
        const nextRiver = cellHasRiver(nextRaw);
        const avgH = (curH + nextH) * 0.5;
        const diff = Math.abs(nextH - curH);
        const uphill = Math.max(0, nextH - curH);

        if (modeId === 'cavalry') {
          mult = 1.0 + Math.max(0, avgH - 220) / 750 + (diff / (stepKm * 150)) + (uphill / (stepKm * 220));
          // Колесницам и обозам тяжело форсировать реки
          if (!curRiver && nextRiver) extraPenaltyKm = 6.5;
        } else {
          mult = 1.0 + Math.max(0, avgH - 300) / 1350 + (diff / (stepKm * 280)) + (uphill / (stepKm * 360));
          // Пехота тратит время на переправу
          if (!curRiver && nextRiver) extraPenaltyKm = 4.0;
        }

        // Идти вдоль сухого берега рядом с рекой удобнее, чем по самой пойме
        if (curRiver && nextRiver) {
          mult += 0.14;
        }
      } else {
        if (isCoastalWater(grid, nc, nr)) mult = 1.06;
      }

      const nextG = curG + stepKm * mult + extraPenaltyKm;
      if (nextG < gScore[nIdx]) {
        gScore[nIdx] = nextG;
        cameFrom[nIdx] = curIdx;
        const h = Math.hypot((ec - nc) * kmPerCol, (er - nr) * kmPerRow);
        heap.push({ idx: nIdx, f: nextG + h });
      }
    }
  }

  if (!found) {
    return {
      ok: false,
      reason: mode.domain === 'land'
        ? 'Сухопутный маршрут невозможен (преграда: море или озеро). Используйте Флот или Линейку.'
        : 'Морской путь не найден между выбранными точками.'
    };
  }

  const cellPath = [];
  let p = endIdx;
  while (p !== -1) {
    cellPath.push(p);
    p = cameFrom[p];
  }
  cellPath.reverse();

  let rawKm = 0;
  let maxElev = 0;
  let ascent = 0;
  let crossings = 0;
  const rawCoords = [startLngLat];

  for (let i = 0; i < cellPath.length; i++) {
    const idx = cellPath[i];
    const c = idx % cols;
    const r = (idx / cols) | 0;
    const pt = cellToLngLat(grid, c, r);
    const rawVal = grid.cells[idx];
    const h = cellElev(rawVal);
    if (h > maxElev) maxElev = h;

    if (i > 0) {
      const prevIdx = cellPath[i - 1];
      const prevRaw = grid.cells[prevIdx];
      const prevPt = cellToLngLat(grid, prevIdx % cols, (prevIdx / cols) | 0);
      rawKm += haversineKm(prevPt, pt);

      if (mode.domain === 'land') {
        const dh = h - cellElev(prevRaw);
        if (dh > 0) ascent += dh;
        if (!cellHasRiver(prevRaw) && cellHasRiver(rawVal)) {
          crossings += 1;
        }
      }
    }
    rawCoords.push(pt);
  }
  rawCoords.push(endLngLat);

  const smoothCoords = smoothPathSafe(grid, rawCoords, mode.domain);

  return {
    ok: true,
    coords: smoothCoords,
    rawKm,
    equivKm: gScore[endIdx],
    maxElev,
    ascent,
    crossings
  };
}

function smoothPathSafe(grid, coords, domain) {
  if (coords.length <= 3) return coords;
  let pts = coords;
  for (let iter = 0; iter < 2; iter++) {
    const next = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i - 1][0] + pts[i][0] * 2 + pts[i + 1][0]) * 0.25;
      const my = (pts[i - 1][1] + pts[i][1] * 2 + pts[i + 1][1]) * 0.25;
      const [c, r] = lngLatToCell(grid, mx, my);
      if (isPassable(grid, c, r, domain)) {
        next.push([mx, my]);
      } else {
        next.push(pts[i]);
      }
    }
    next.push(pts[pts.length - 1]);
    pts = next;
  }
  return pts;
}

/* ==================== Отрисовка маршрута и расчёт ==================== */

function ensureRouteLayers(map) {
  if (routingState.layersReady || map.getSource('vpi-route-line')) {
    routingState.layersReady = true;
    return;
  }

  map.addSource('vpi-route-line', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] }
  });
  map.addSource('vpi-route-points', {
    type: 'geojson',
    data: { type: 'FeatureCollection', features: [] }
  });

  map.addLayer({
    id: 'vpi-route-outline',
    type: 'line',
    source: 'vpi-route-line',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': MODES.infantry.outline,
      'line-width': 6.5,
      'line-opacity': 0.8
    }
  });

  map.addLayer({
    id: 'vpi-route-core',
    type: 'line',
    source: 'vpi-route-line',
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': MODES.infantry.color,
      'line-width': 3.2,
      'line-dasharray': [2.2, 1.4]
    }
  });

  map.addLayer({
    id: 'vpi-route-points-circle',
    type: 'circle',
    source: 'vpi-route-points',
    paint: {
      'circle-radius': 8,
      'circle-color': '#1b1d22',
      'circle-stroke-width': 2.2,
      'circle-stroke-color': MODES.infantry.color
    }
  });

  map.addLayer({
    id: 'vpi-route-points-label',
    type: 'symbol',
    source: 'vpi-route-points',
    layout: {
      'text-field': ['get', 'label'],
      'text-font': ['Noto Sans Bold'],
      'text-size': 10,
      'text-allow-overlap': true
    },
    paint: {
      'text-color': '#ffffff'
    }
  });

  routingState.layersReady = true;
}

function recalculateRoute() {
  const map = routingState.map;
  if (!map || !routingState.layersReady) return;

  const mode = MODES[routingState.mode];
  map.setPaintProperty('vpi-route-core', 'line-color', mode.color);
  map.setPaintProperty('vpi-route-outline', 'line-color', mode.outline);
  map.setPaintProperty('vpi-route-points-circle', 'circle-stroke-color', mode.color);

  const ptsGeo = {
    type: 'FeatureCollection',
    features: routingState.waypoints.map((pt, idx) => ({
      type: 'Feature',
      properties: { label: String(idx + 1) },
      geometry: { type: 'Point', coordinates: pt }
    }))
  };
  map.getSource('vpi-route-points').setData(ptsGeo);

  const warnEl = document.getElementById('route-warning');
  const distEl = document.getElementById('stat-dist');
  const daysEl = document.getElementById('stat-days');
  const elevEl = document.getElementById('stat-elev');
  const extraEl = document.getElementById('stat-extra');

  if (routingState.waypoints.length < 2) {
    map.getSource('vpi-route-line').setData({ type: 'FeatureCollection', features: [] });
    warnEl.classList.add('hidden');
    distEl.textContent = '—';
    daysEl.textContent = '—';
    elevEl.textContent = '—';
    extraEl.textContent = '—';
    return;
  }

  let totalRawKm = 0;
  let totalEquivKm = 0;
  let maxElev = 0;
  let totalAscent = 0;
  let totalCrossings = 0;
  let warningMsg = '';
  const lineFeatures = [];

  for (let i = 0; i < routingState.waypoints.length - 1; i++) {
    const a = routingState.waypoints[i];
    const b = routingState.waypoints[i + 1];

    if (routingState.mode === 'ruler' || !routingState.grid) {
      const d = haversineKm(a, b);
      totalRawKm += d;
      totalEquivKm += d;
      lineFeatures.push({
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: [a, b] }
      });
    } else {
      const seg = runAStarSegment(routingState.grid, a, b, routingState.mode);
      if (!seg.ok) {
        warningMsg = seg.reason;
        break;
      }
      totalRawKm += seg.rawKm;
      totalEquivKm += seg.equivKm;
      if (seg.maxElev > maxElev) maxElev = seg.maxElev;
      totalAscent += seg.ascent;
      totalCrossings += seg.crossings;
      lineFeatures.push({
        type: 'Feature',
        properties: {},
        geometry: { type: 'LineString', coordinates: seg.coords }
      });
    }
  }

  map.getSource('vpi-route-line').setData({ type: 'FeatureCollection', features: lineFeatures });

  if (warningMsg) {
    warnEl.textContent = warningMsg;
    warnEl.classList.remove('hidden');
  } else if (routingState.gridError && routingState.mode !== 'ruler') {
    warnEl.textContent = 'Сетка terrain_grid.json не найдена — запущена прямая линейка.';
    warnEl.classList.remove('hidden');
  } else {
    warnEl.classList.add('hidden');
  }

  if (lineFeatures.length) {
    const days = totalEquivKm / mode.speed;
    distEl.textContent = `${totalRawKm.toFixed(1)} км`;
    if (routingState.mode === 'ruler') {
      daysEl.textContent = `${(totalRawKm / 25).toFixed(1)} дн. (пеш.)`;
      elevEl.textContent = '—';
      extraEl.textContent = '—';
    } else if (mode.domain === 'land') {
      daysEl.textContent = `${days.toFixed(1)} дн.`;
      elevEl.textContent = `${maxElev} м`;
      extraEl.textContent = `+${totalAscent} м · ${totalCrossings} перепр.`;
    } else {
      daysEl.textContent = `${days.toFixed(1)} дн.`;
      elevEl.textContent = 'Море';
      extraEl.textContent = 'Открытая вода';
    }
  } else {
    distEl.textContent = '—';
    daysEl.textContent = '—';
    elevEl.textContent = '—';
    extraEl.textContent = '—';
  }
}

/* ==================== UI и подключение к карте ==================== */

function mountUI() {
  let dock = document.getElementById('tool-dock');
  if (!dock) {
    dock = document.createElement('div');
    dock.id = 'tool-dock';
    dock.className = 'ui-panel tool-dock';
    document.body.appendChild(dock);
  }

  const toggleBtn = document.createElement('button');
  toggleBtn.id = 'btn-dock-route';
  toggleBtn.className = 'dock-btn';
  toggleBtn.textContent = '🧭 Маршрут / Линейка';
  dock.appendChild(toggleBtn);

  const panel = document.createElement('section');
  panel.id = 'routing-panel';
  panel.className = 'ui-panel routing-panel hidden';
  panel.innerHTML = `
    <div class="route-modes">
      ${Object.values(MODES).map(m => `
        <button class="route-mode-btn ${m.id === routingState.mode ? 'active' : ''}" data-rmode="${m.id}">
          <span>${m.label}</span>
          <small>${m.sub}</small>
        </button>
      `).join('')}
    </div>

    <div class="route-stats">
      <div class="route-stat-item">
        <span class="route-stat-label">Дистанция</span>
        <span id="stat-dist" class="route-stat-val">—</span>
      </div>
      <div class="route-stat-item">
        <span class="route-stat-label">Время в пути</span>
        <span id="stat-days" class="route-stat-val">—</span>
      </div>
      <div class="route-stat-item">
        <span class="route-stat-label">Макс. высота</span>
        <span id="stat-elev" class="route-stat-val">—</span>
      </div>
      <div class="route-stat-item">
        <span class="route-stat-label">Подъём и реки</span>
        <span id="stat-extra" class="route-stat-val">—</span>
      </div>
    </div>

    <div id="route-warning" class="route-warning hidden"></div>

    <div class="route-hint">
      Кликайте по карте (A → B → C), чтобы проложить маршрут. Правый клик — удалить последнюю точку.
    </div>

    <div class="route-actions">
      <button id="btn-route-undo" class="secondary-btn">Отменить точку</button>
      <button id="btn-route-clear" class="secondary-btn">Очистить</button>
    </div>
  `;
  document.body.appendChild(panel);

  function setRoutingActive(flag) {
    routingState.active = flag;
    toggleBtn.classList.toggle('active', flag);
    panel.classList.toggle('hidden', !flag);
    window.VpiMap.setInteractionBlocked(flag);
    if (routingState.map) {
      routingState.map.getCanvas().style.cursor = flag ? 'crosshair' : '';
    }
    const hoverEl = document.getElementById('status-hover');
    if (hoverEl) {
      hoverEl.textContent = flag ? 'Режим маршрута: укажите точки на карте' : 'Наведите на область';
    }
  }

  toggleBtn.addEventListener('click', () => setRoutingActive(!routingState.active));

  panel.querySelectorAll('.route-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      routingState.mode = btn.dataset.rmode;
      panel.querySelectorAll('.route-mode-btn').forEach(b => b.classList.toggle('active', b === btn));
      recalculateRoute();
    });
  });

  document.getElementById('btn-route-undo').addEventListener('click', () => {
    routingState.waypoints.pop();
    recalculateRoute();
  });

  document.getElementById('btn-route-clear').addEventListener('click', () => {
    routingState.waypoints = [];
    recalculateRoute();
  });

  window.VpiRouting = {
    deactivate: () => { if (routingState.active) setRoutingActive(false); },
    isActive: () => routingState.active
  };
}

async function initRouting() {
  while (!window.VpiMap?.appState?.map) {
    await new Promise(r => setTimeout(r, 40));
  }

  const map = window.VpiMap.appState.map;
  routingState.map = map;

  mountUI();

  fetch(`${window.VpiMap.baseUrl}data/terrain_grid.json`, { cache: 'no-cache' })
    .then(res => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .then(grid => {
      routingState.grid = grid;
    })
    .catch(err => {
      console.warn('Не удалось загрузить terrain_grid.json:', err);
      routingState.gridError = err.message;
    });

  const attachMap = () => {
    ensureRouteLayers(map);

    map.on('click', (e) => {
      if (!routingState.active) return;
      routingState.waypoints.push([e.lngLat.lng, e.lngLat.lat]);
      recalculateRoute();
    });

    map.on('contextmenu', (e) => {
      if (!routingState.active || !routingState.waypoints.length) return;
      e.preventDefault();
      routingState.waypoints.pop();
      recalculateRoute();
    });
  };

  if (map.isStyleLoaded()) {
    attachMap();
  } else {
    map.once('load', attachMap);
  }
}

initRouting();