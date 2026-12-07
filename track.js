'use strict';
/* Theo dõi máy bay (tối ưu điện thoại) – bản đồ toàn màn hình, ô tìm có gợi ý, bảng trượt dưới.
   ADS-B: Cloudflare Worker (adsb.lol) + Vercel /api/adsb (adsb.lol + adsb.fi) gọi song song, gộp theo hex.
   Lấy theo ô lưới 5° bán kính 250 NM (không phụ thuộc mức zoom) → nhiều máy bay hơn, cache dùng chung. Thông tin chặng từ adsbdb.com. */
const TR = { map: null, layer: null, trailLayer: null, sel: null, timer: null, mode: null, list: [], trails: LS.get('trails', {}), src: '', now: 0, err: '', parts: [], ghost: new Map(), sheet: 'peek', busy: false };
const HCMC = [11.5, 106.9], TR_ZOOM = 7, // tâm hơi lệch bắc TP.HCM để khung nhìn ít biển, thấy cả hành lang SGN–Đà Lạt–Nha Trang
  GRID = 5, TILE_R = 250, MAX_TILES = 4, GHOST_MS = 45000;
const PLANE = '<svg viewBox="0 0 24 24"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>';
function trInit() {
  if (TR.map) return;
  TR.map = L.map('tr-map', { zoomControl: false, worldCopyJump: true, attributionControl: false });
  L.control.zoom({ position: 'bottomright' }).addTo(TR.map);
  L.control.attribution({ position: 'bottomleft', prefix: false }).addTo(TR.map);
  attachBasemap(TR.map, 'ADS-B: adsb.lol / adsb.fi (ODbL)');
  TR.trailLayer = L.layerGroup().addTo(TR.map); TR.layer = L.layerGroup().addTo(TR.map);
  TR.skipMove = true;
  TR.map.setView(HCMC, TR_ZOOM);
  TR.map.on('click', () => { trSug(false); if (TR.sel) { TR.sel = null; trSheet('peek'); trPanel(); trDraw(); } else if (TR.sheet === 'half') trSheet('peek'); });
  TR.map.on('zoomend', () => { const on = TR.map.getZoom() >= 9; if (on !== TR.lblOn) { TR.lblOn = on; trDraw(); } });
  TR.map.on('movestart', () => { trSug(false); document.getElementById('tr-q').blur(); });
  TR.map.on('moveend', () => {
    if (TR.skipMove || TR.mode?.by !== 'view') return;
    const k = viewTiles().map(t => t.k).join('|');
    if (k === TR.tileKey) { trPanel(); return; } // vẫn trong cùng ô lưới: dữ liệu đã có, khỏi tải lại
    clearTimeout(TR.moveTimer);
    TR.moveTimer = setTimeout(() => { if (tab === 'track') trTick(); }, 500);
  });
}
window.showTrack = () => {
  trInit();
  whenMapReady(TR.map, () => {
    TR.map.invalidateSize();
    if (!TR.mode) TR.mode = { by: 'view' };
    TR.skipMove = false;
    trTick();
    trStart();
  });
};
/* Ô lưới 5°×5°, mỗi ô hỏi 1 điểm tâm bán kính 250 NM (phủ trọn ô). Tối đa 4 ô gần tâm màn hình nhất. */
function viewTiles() {
  const c = TR.map ? TR.map.getCenter() : { lat: HCMC[0], lng: HCMC[1] };
  const b = TR.map ? TR.map.getBounds() : null;
  const s = b ? b.getSouth() : c.lat - 1, n = b ? b.getNorth() : c.lat + 1, w = b ? b.getWest() : c.lng - 1, e = b ? b.getEast() : c.lng + 1;
  const cells = [];
  for (let la = Math.floor(Math.max(-85, s) / GRID); la <= Math.floor(Math.min(85, n) / GRID); la++)
    for (let lo = Math.floor(w / GRID); lo <= Math.floor(e / GRID); lo++) {
      const lat = (la + .5) * GRID; let lon = (lo + .5) * GRID; lon = ((lon + 540) % 360) - 180;
      cells.push({ lat, lon, k: lat + ',' + lon, d: (lat - c.lat) ** 2 + ((lon - c.lng) * Math.cos(c.lat * Math.PI / 180)) ** 2 });
    }
  const seen = new Set();
  return cells.filter(x => !seen.has(x.k) && seen.add(x.k)).sort((a, b) => a.d - b.d).slice(0, MAX_TILES);
}
function viewQuery() { const t = viewTiles()[0]; return { lat: t.lat, lon: t.lon, r: TILE_R }; }
function trGoHcmc() {
  if (!TR.map) return;
  TR.skipMove = true; TR.mode = { by: 'view' }; TR.sel = null;
  TR.map.setView(HCMC, TR_ZOOM, { animate: false });
  requestAnimationFrame(() => { TR.skipMove = false; trTick(); trStart(); });
}
function trLocate() {
  if (!navigator.geolocation) { toast('Không lấy được vị trí — về TP.HCM'); trGoHcmc(); return; }
  toast('Đang lấy vị trí…');
  navigator.geolocation.getCurrentPosition(
    pos => {
      TR.skipMove = true; TR.mode = { by: 'view' }; TR.sel = null;
      TR.map.setView([pos.coords.latitude, pos.coords.longitude], 8, { animate: false });
      if (TR.me) TR.me.remove();
      TR.me = L.circleMarker([pos.coords.latitude, pos.coords.longitude], { radius: 7, color: '#fff', weight: 2, fillColor: '#0a84ff', fillOpacity: 1 }).addTo(TR.map);
      requestAnimationFrame(() => { TR.skipMove = false; trTick(); trStart(); });
    },
    () => { toast('Không lấy được vị trí — về TP.HCM'); trGoHcmc(); },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 60 * 1000 }
  );
}
/* Mã hãng IATA → ICAO cho số hiệu chuyến (VJ123 → VJC123) khi adsbdb chưa có lịch. */
const AIRLINE_ICAO = { VN: 'HVN', VJ: 'VJC', QH: 'BAV', BL: 'PIC', VU: 'VAG', '0V': 'VFC', SQ: 'SIA', TR: 'TGW', MI: 'SLK', CX: 'CPA', UO: 'HKE', KE: 'KAL', OZ: 'AAR', LJ: 'JNA', '7C': 'JJA', TW: 'TWB', JL: 'JAL', NH: 'ANA', CI: 'CAL', BR: 'EVA', JX: 'SJX', IT: 'TTW', TG: 'THA', FD: 'AIQ', WE: 'THD', VZ: 'TVJ', PG: 'BKP', SL: 'TLM', DD: 'NOK', AK: 'AXM', D7: 'XAX', MH: 'MAS', OD: 'MXD', CZ: 'CSN', MU: 'CES', CA: 'CCA', HU: 'CHH', '3U': 'CSC', ZH: 'CSZ', MF: 'CXA', QR: 'QTR', EK: 'UAE', EY: 'ETD', TK: 'THY', AF: 'AFR', LH: 'DLH', BA: 'BAW', QF: 'QFA', JQ: 'JST', PR: 'PAL', '5J': 'CEB', Z2: 'APG', GA: 'GIA', QZ: 'AWQ', '8M': 'MMA', K6: 'KHV', QV: 'LAO', AI: 'AIC', '6E': 'IGO', UL: 'ALK', BG: 'BBC', KC: 'KZR', SU: 'AFL', '3K': 'JSA', GK: 'JJP', MM: 'APJ' };
function iataToIcao(q) { const m = /^([A-Z0-9]{2})(\d{1,4}[A-Z]?)$/.exec(q); if (!m) return null; const p = AIRLINE_ICAO[m[1]]; return p ? p + m[2].replace(/^0+(?=\d)/, '') : null; }
async function flightToCallsign(q) { // số hiệu IATA (VN220) → callsign ICAO (HVN220) qua adsbdb
  try { const r = await fetchT('https://api.adsbdb.com/v0/callsign/' + q, 8000); const j = await r.json(); return j.response?.flightroute?.callsign_icao || null; } catch { return null; }
}
/* Gọi thẳng từ trình duyệt chỉ nguồn còn hy vọng CORS. Kiểm tra 17/11/2026 (Origin https://lanle102.github.io):
   adsb.lol và adsb.fi không gửi Access-Control-Allow-Origin; OpenSky chỉ cho https://opensky-network.org.
   airplanes.live bị Cloudflare 403 từ máy chủ đám mây nên chưa xem được header CORS – thử từ điện thoại/trình duyệt. */
const ADSB_CF = 'https://thoi-tiet-bay-adsb.lehonglan102.workers.dev';
// airplanes.live/adsb.lol/adsb.fi không gửi CORS (kiểm tra lại 07/12/2026) → không gọi thẳng từ trình duyệt nữa.
const DIRECT = [];
const directState = {};
function canDirect(name) {
  const s = directState[name];
  if (!s || s.ok) return true;
  return Date.now() >= (s.until || 0);
}
function markDirect(name, ok, err) {
  if (ok) { directState[name] = { ok: true }; return; }
  const n = (directState[name] && !directState[name].ok ? directState[name].fail : 0) + 1;
  directState[name] = { ok: false, fail: n, err, until: n >= 2 ? Date.now() + 15 * 60e3 : 0 };
}
function readsbUrl(base, by, q, lat, lon, rad) {
  if (by === 'point') return `${base}/v2/point/${lat}/${lon}/${rad}`;
  if (by === 'hex') return `${base}/v2/hex/${String(q).toLowerCase()}`;
  if (by === 'reg') return `${base}/v2/reg/${q}`;
  return `${base}/v2/callsign/${q}`;
}
function acList(j) {
  return (j.ac || j.aircraft || []).filter(a => a && a.hex && a.lat != null && a.lon != null).map(a => {
    const b = { ...a, hex: String(a.hex).toLowerCase() };
    if (b.ground && b.alt_baro == null) b.alt_baro = 'ground';
    return b;
  });
}
function mergeAc(lists) {
  const map = new Map();
  for (const list of lists) for (const a of list) {
    const h = a.hex, o = map.get(h);
    if (!o) map.set(h, { ...a });
    else for (const k in a) if (o[k] == null || o[k] === '') o[k] = a[k];
  }
  return [...map.values()];
}
function proxyParts(j) {
  if (Array.isArray(j.parts) && j.parts.length) return j.parts.map(p => ({ name: p.name, n: p.n || 0, err: p.err || '', via: 'máy chủ' }));
  const parts = [];
  for (const u of String(j.source || '').split(' + ').map(s => s.trim()).filter(Boolean)) {
    const m = u.match(/^(.*)\s+(\d+)$/);
    if (m) parts.push({ name: m[1], n: +m[2], via: 'máy chủ' });
    else parts.push({ name: u, n: (j.ac || []).length, via: 'máy chủ' });
  }
  for (const t of j.tried || []) {
    const i = t.indexOf(': ');
    parts.push({ name: i >= 0 ? t.slice(0, i) : t, n: 0, err: i >= 0 ? t.slice(i + 2) : t, via: 'máy chủ' });
  }
  return parts;
}
function combineParts(proxy, directs) {
  const by = new Map();
  for (const p of proxy) by.set(p.name, { ...p });
  for (const d of directs) {
    const cur = by.get(d.name);
    if (!d.err) { by.set(d.name, { ...d, via: 'trình duyệt' }); continue; }
    if (!cur) by.set(d.name, { ...d, via: 'trình duyệt' });
    else if (cur.err) { cur.via = 'trình duyệt + máy chủ'; cur.err = `trình duyệt ${d.err}, máy chủ ${cur.err}`; }
  }
  const order = ['adsb.lol', 'adsb.fi', 'airplanes.live', 'OpenSky Network'];
  return order.map(n => by.get(n)).filter(Boolean).concat([...by.values()].filter(p => !order.includes(p.name)));
}
function formatSrc(parts, total) {
  const bits = parts.map(p => p.err && !p.n ? `${p.name}: lỗi ${p.err}` : `${p.name} ${p.n} (${p.via})`);
  return bits.join(' · ') + (total != null ? ` · gộp ${total}` : '');
}
function renderSrc() {
  const el = document.getElementById('tr-src'); if (!el) return;
  if (!TR.mode) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = TR.src ? ('Nguồn: ' + TR.src) : (TR.err ? ('Nguồn: ' + TR.err) : '');
}
async function fetchDirect(name, url) {
  try {
    const r = await fetchT(url, 6000);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    const ac = acList(j);
    markDirect(name, true);
    return { name, n: ac.length, ac, now: j.now || Date.now(), via: 'trình duyệt' };
  } catch (e) {
    const err = e.name === 'AbortError' ? 'hết thời gian' : (e.message === 'Failed to fetch' ? 'bị CORS hoặc mạng chặn' : e.message);
    markDirect(name, false, err);
    return { name, n: 0, ac: [], err, via: 'trình duyệt' };
  }
}
async function adsb(params, opt) {
  const silent = opt && opt.silent;
  const by = params.by, q = params.q || '', lat = params.lat, lon = params.lon, rad = params.r || 50;
  const jobs = [(async () => {
    const qs = new URLSearchParams(params);
    // Cloudflare Worker (chính: adsb.lol không chặn) và Vercel (dự phòng, có adsb.fi) gọi song song rồi gộp.
    const one = async (label, url, ms) => {
      try {
        const r = await fetchT(url, ms);
        if (!r.ok && r.status !== 400) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        const parts = proxyParts(j).map(p => ({ ...p, via: label }));
        return { ok: true, label, ac: acList({ ac: j.ac || [] }), now: j.now || 0, parts, err: j.error || '' };
      } catch (e) { return { ok: false, label, ac: [], now: 0, parts: [], err: label + ' ' + (e.name === 'AbortError' ? 'hết thời gian' : e.message) }; }
    };
    const pCf = one('Cloudflare', ADSB_CF + '/api/adsb?' + qs, 20000), pVc = one('Vercel', BASE + '/api/adsb?' + qs, 22000);
    const cf = await pCf;
    // Cloudflare đã có máy bay thì chỉ chờ Vercel thêm tối đa 3 giây.
    const vc = cf.ok && cf.ac.length ? await Promise.race([pVc, new Promise(r => setTimeout(() => r({ ok: false, label: 'Vercel', ac: [], now: 0, parts: [], err: '' }), 3000))]) : await pVc;
    const rs2 = [cf, vc];
    const byName = new Map();
    for (const x of rs2) for (const p of x.parts) {
      const cur = byName.get(p.name);
      if (!cur || (cur.err && !p.err) || (!p.err && p.n > cur.n)) byName.set(p.name, p);
    }
    const ok = rs2.filter(x => x.ok && !(x.err && !x.ac.length));
    return { kind: 'proxy', ac: mergeAc(rs2.map(x => x.ac)), now: Math.max(...rs2.map(x => x.now || 0)) || Date.now(), parts: [...byName.values()],
      err: ok.length ? '' : 'máy chủ: ' + rs2.map(x => x.err).filter(Boolean).join(', ') };
  })()];
  for (const name of DIRECT) {
    if (!canDirect(name)) {
      const s = directState[name];
      jobs.push(Promise.resolve({ kind: 'direct', name, n: 0, ac: [], err: (s && s.err) || 'tạm dừng', via: 'trình duyệt' }));
      continue;
    }
    const url = name === 'airplanes.live' ? readsbUrl('https://api.airplanes.live', by, q, lat, lon, rad) : null;
    if (url) jobs.push(fetchDirect(name, url).then(x => ({ kind: 'direct', ...x })));
  }
  const rs = await Promise.all(jobs);
  const proxy = rs.find(x => x.kind === 'proxy') || { ac: [], parts: [], now: 0, err: '' };
  const directs = rs.filter(x => x.kind === 'direct');
  const okDirect = directs.filter(d => !d.err);
  const parts = combineParts(proxy.parts, directs);
  const list = mergeAc([proxy.ac, ...okDirect.map(d => d.ac)]);
  const rawNow = Math.max(proxy.now || 0, ...directs.map(d => d.now || 0));
  const now = rawNow ? (rawNow < 1e12 ? rawNow * 1000 : rawNow) : Date.now();
  const err = parts.some(p => !p.err) || list.length ? '' : (proxy.err || 'Không nguồn ADS-B nào trả dữ liệu');
  const src = formatSrc(parts, list.length);
  if (!silent) { TR.parts = parts; TR.src = src; TR.now = now; TR.err = err; }
  return silent ? { ac: list, parts, now, src, err } : list;
}
async function adsbPair(qReg, qCs) {
  const jobs = [adsb({ by: 'reg', q: qReg }, { silent: true }), adsb({ by: 'callsign', q: qCs || qReg }, { silent: true })];
  const rs = await Promise.all(jobs);
  const list = mergeAc(rs.map(x => x.ac));
  const labels = ['số đăng ký ' + qReg, 'callsign ' + (qCs || qReg)];
  const parts = rs.flatMap((x, i) => (x.parts || []).map(p => ({ ...p, name: p.name + ' · ' + labels[i] })));
  TR.parts = parts;
  TR.src = labels.map((label, i) => {
    const x = rs[i], ok = (x.parts || []).filter(p => !p.err && p.n);
    if (ok.length) return label + ': ' + ok.map(p => p.name + ' ' + p.n + ' (' + p.via + ')').join(', ');
    if ((x.parts || []).some(p => !p.err)) return label + ': không thấy';
    return label + ': ' + (x.err || 'không dữ liệu');
  }).join(' · ') + ' · gộp ' + list.length;
  TR.now = Math.max(0, ...rs.map(x => x.now || 0)) || Date.now();
  TR.err = list.length || parts.some(p => !p.err) ? '' : (rs.map(x => x.err).find(Boolean) || 'Không nguồn ADS-B nào trả dữ liệu');
  return list;
}

function addTrail(a) {
  if (a.lat == null || !a.hex) return;
  const t = TR.trails[a.hex] ||= []; const last = t[t.length - 1], now = Date.now();
  if (!last || last[0] !== a.lat || last[1] !== a.lon) t.push([a.lat, a.lon, a.alt_baro === 'ground' ? 0 : a.alt_baro ?? null, now]);
  while (t.length && now - t[0][3] > 3 * 3600e3) t.shift(); if (t.length > 1500) t.splice(0, t.length - 1500);
}
function saveTrails() { const keep = {}; const now = Date.now(); for (const [k, v] of Object.entries(TR.trails)) if (v.length && now - v[v.length - 1][3] < 3 * 3600e3) keep[k] = v; TR.trails = keep; LS.set('trails', keep); }

function trDescribe(qRaw) {
  const q = normalizeReg(qRaw); if (q.length < 2) return null;
  const by = guessBy(q), reg = expandReg(q);
  if (by === 'reg' && reg) return { q, by, label: 'số đăng ký ' + reg };
  if (by === 'hex') return { q, by, label: 'mã hex ' + q };
  if (by === 'flight') { const cs = iataToIcao(q); return { q, by, label: 'số hiệu ' + q + (cs ? ' (callsign ' + cs + ')' : '') }; }
  return { q, by, label: 'callsign ' + q };
}
async function trSearch(arg) {
  const input = document.getElementById('tr-q');
  let q = normalizeReg(typeof arg === 'string' ? arg : input.value);
  if (q.length < 2) { toast('Gõ ít nhất 2 ký tự: số hiệu (VN220), callsign (HVN220), số đăng ký (VN-A339)'); input.focus(); return; }
  trSug(false); input.blur();
  // Máy bay đang có trên bản đồ thì chọn luôn, khỏi gọi mạng.
  const local = trLocalMatch(q);
  if (local.length === 1 || (local[0] && trKey(local[0]).includes('|' + q + '|'))) { trPick(local[0].hex); return; }
  let by = guessBy(q), note = '';
  const raw = q, reg = expandReg(q);
  let list = [];
  TR.busy = true; trSummary('Đang tìm «' + raw + '»…');
  try {
    if (by === 'reg' && reg) {
      note = raw !== reg ? `Số đăng ký ${raw} → ${reg}` : `Số đăng ký ${reg}`;
      list = await adsbPair(reg, raw.replace(/-/g, ''));
    } else if (by === 'flight') {
      // Đổi số hiệu → callsign: bảng mã hãng (tức thì) và adsbdb (song song), tìm cả hai.
      const guess = iataToIcao(q) || q;
      const pGuess = adsb({ by: 'callsign', q: guess }, { silent: true });
      const cs = await flightToCallsign(q);
      const rs = [await pGuess];
      if (cs && cs !== guess) rs.push(await adsb({ by: 'callsign', q: cs }, { silent: true }));
      note = `Số hiệu ${q} → callsign ${[...new Set([guess, cs].filter(Boolean))].join(' / ')}`;
      list = mergeAc(rs.map(x => x.ac));
      by = 'callsign';
    } else list = await adsb({ by, q });
  } catch (e) { TR.busy = false; trSummary(); toast((e && e.message) || 'Không tìm được máy bay'); return; }
  TR.busy = false;
  if (!list.length) {
    trSummary();
    toast(`Không thấy «${raw}» đang bay${note ? ' (' + note + ')' : ''}. Có thể máy bay đang đỗ, tắt ADS-B hoặc ngoài vùng phủ sóng miễn phí.`, 5000);
    return;
  }
  TR.sel = list[0].hex;
  const a = list[0];
  TR.keep = list.slice();
  TR.list = mergeAc([TR.list, list]);
  TR.mode = { by: 'view', note };
  TR.skipMove = true;
  TR.map.setView([a.lat, a.lon], Math.max(TR.map.getZoom(), 8), { animate: false });
  trSheet('half'); trDraw(); trPanel();
  setTimeout(() => trShowAbove(a, true), 300);
  requestAnimationFrame(() => { TR.skipMove = false; trTick(); });
  trStart();
}
function trStart() { clearInterval(TR.timer); TR.timer = setInterval(() => { if (tab === 'track' && !document.hidden) trTick(); }, 12000); }
document.addEventListener('visibilitychange', () => { if (!document.hidden && tab === 'track' && TR.mode) trTick(); });
async function trTick() {
  const m = TR.mode; if (!m) return;
  TR.gen = (TR.gen || 0) + 1;
  const gen = TR.gen;
  if (!TR.list.length) trSummary('Đang tải máy bay…');
  try {
    let list;
    if (m.by === 'view') {
      const tiles = viewTiles();
      TR.tileKey = tiles.map(t => t.k).join('|');
      const rs = await Promise.all(tiles.map(t => adsb({ by: 'point', lat: t.lat, lon: t.lon, r: TILE_R }, { silent: true })));
      if (TR.sel && !rs.some(x => x.ac.some(a => a.hex === TR.sel))) rs.push(await adsb({ by: 'hex', q: TR.sel }, { silent: true }).catch(() => ({ ac: [], parts: [] })));
      list = mergeAc(rs.map(x => x.ac));
      if (TR.keep) { list = mergeAc([list, TR.keep]); TR.keep = null; }
      // Gộp trạng thái nguồn qua các ô
      const by = new Map();
      for (const x of rs) for (const p of x.parts || []) { const c = by.get(p.name); if (!c) by.set(p.name, { ...p }); else if (!p.err) { c.n = (c.err ? 0 : c.n) + p.n; c.err = ''; c.via = p.via; } }
      TR.parts = [...by.values()]; TR.now = Math.max(0, ...rs.map(x => x.now || 0)) || Date.now();
      TR.err = list.length || TR.parts.some(p => !p.err) ? '' : (rs.map(x => x.err).find(Boolean) || 'Không nguồn ADS-B nào trả dữ liệu');
      TR.nTiles = tiles.length;
    } else if (m.by === 'regcs') list = await adsbPair(m.qReg, m.qCs);
    else list = await adsb({ by: m.by, q: m.q });
    if (gen !== TR.gen) return;
    // Giữ máy bay vừa mất tín hiệu thêm 45 giây (mờ đi) cho đỡ nhấp nháy khi 1 nguồn lỗi.
    const now = Date.now(), fresh = new Set();
    for (const a of list) { if (a.lat == null || a.lon == null) continue; fresh.add(a.hex); TR.ghost.set(a.hex, { a: { ...a, _stale: false }, t: now }); }
    for (const [h, g] of TR.ghost) if (now - g.t > GHOST_MS) TR.ghost.delete(h);
    TR.list = [...TR.ghost.values()].map(g => fresh.has(g.a.hex) ? g.a : { ...g.a, _stale: true });
    TR.list.filter(a => !a._stale).forEach(addTrail); saveTrails();
  } catch (e) { if (gen !== TR.gen) return; TR.err = e.name === 'AbortError' ? 'hết thời gian chờ' : e.message; }
  trDraw(); trPanel();
}
const altTxt = a => a.alt_baro === 'ground' ? 'trên mặt đất' : a.alt_baro != null ? Math.round(a.alt_baro).toLocaleString('vi-VN') + ' ft' : '—';
const csOf = a => (a.flight || '').trim();
// Cập nhật marker tại chỗ (không xoá-vẽ lại) để chạm vào máy bay không bị mất khi dữ liệu vừa làm mới.
const TR_MK = new Map();
function trDraw() {
  if (!TR.map) return; TR.trailLayer.clearLayers();
  const showLbl = TR.map.getZoom() >= 9, keep = new Set();
  for (const a of TR.list) {
    const sel = a.hex === TR.sel, gnd = a.alt_baro === 'ground' || a.ground, rot = Math.round(a.track ?? a.true_heading ?? 0);
    const lbl = showLbl || sel ? esc(csOf(a) || a.r || a.hex) : '';
    const sig = [sel, gnd, a._stale, rot, lbl].join('|');
    keep.add(a.hex);
    let e = TR_MK.get(a.hex);
    if (!e) {
      const mk = L.marker([a.lat, a.lon], { keyboard: false }).addTo(TR.layer);
      mk.on('click', ev => { L.DomEvent.stopPropagation(ev); trPick(mk._hex, false); });
      e = { mk, sig: '' }; TR_MK.set(a.hex, e);
    } else e.mk.setLatLng([a.lat, a.lon]);
    e.mk._hex = a.hex;
    if (e.sig !== sig) {
      e.sig = sig;
      e.mk.setIcon(L.divIcon({ className: 'ac-ic' + (sel ? ' sel' : '') + (gnd ? ' gnd' : '') + (a._stale ? ' stale' : ''), html: `<div style="transform:rotate(${rot}deg)">${PLANE}</div>${lbl ? `<span class="ac-lbl">${lbl}</span>` : ''}`, iconSize: [40, 40], iconAnchor: [20, 20] }));
      e.mk.setZIndexOffset(sel ? 1000 : 0);
    }
  }
  for (const [h, e] of TR_MK) if (!keep.has(h)) { e.mk.remove(); TR_MK.delete(h); }
  const showTrail = TR.sel ? [TR.sel] : TR.mode?.by !== 'view' ? TR.list.map(a => a.hex) : [];
  for (const h of showTrail) { const t = TR.trails[h]; if (t?.length > 1) L.polyline(t.map(p => [p[0], p[1]]), { color: '#ff9f0a', weight: 3, opacity: .9 }).addTo(TR.trailLayer); }
}
const routeCache = {}, acCache = {};
async function routeInfo(cs) { cs = (cs || '').trim(); if (!cs) return null; if (cs in routeCache) return routeCache[cs];
  try { const j = await (await fetchT('https://api.adsbdb.com/v0/callsign/' + cs, 8000)).json(); routeCache[cs] = j.response?.flightroute || null; } catch { routeCache[cs] = null; } return routeCache[cs]; }
async function acInfo(hex) { if (hex in acCache) return acCache[hex];
  try { const j = await (await fetchT('https://api.adsbdb.com/v0/aircraft/' + hex, 8000)).json(); acCache[hex] = j.response?.aircraft || null; } catch { acCache[hex] = null; } return acCache[hex]; }

/* ---------- Bảng trượt dưới + tóm tắt ---------- */
function trSheet(state) {
  TR.sheet = state;
  const el = document.getElementById('tr-sheet'); if (!el) return;
  el.dataset.state = state;
  document.getElementById('tr-handle').setAttribute('aria-expanded', state !== 'peek');
}
function trInView() { if (!TR.map) return TR.list; const b = TR.map.getBounds(); return TR.list.filter(a => b.contains([a.lat, a.lon])); }
function srcShort() {
  const ok = (TR.parts || []).filter(p => !p.err && p.n).map(p => p.name);
  return ok.length ? [...new Set(ok)].join(' + ') : '';
}
function trSummary(msg) {
  const el = document.getElementById('tr-sum'); if (!el) return;
  if (msg) { el.innerHTML = `<span class="spin"></span>${esc(msg)}`; return; }
  const n = TR.list.length, sel = TR.list.find(x => x.hex === TR.sel), nv = trInView().length;
  const t = TR.now ? fmtLocalNow(TR.now) : '';
  if (TR.err && !n) { el.innerHTML = `<b class="errtxt">Chưa tải được máy bay</b> · thử lại sau ít giây`; return; }
  el.innerHTML = sel ? `<b>${esc(csOf(sel) || sel.r || sel.hex)}</b> · ${altTxt(sel)}${sel.gs != null ? ' · ' + Math.round(sel.gs) + ' kt' : ''}`
    : `<b>${nv} máy bay</b> trong khung nhìn${n > nv ? ` <span class="muted">(${n} quanh vùng)</span>` : ''}${t ? ' · ' + t : ''}`;
}
function trPanel() {
  trSummary();
  const el = document.getElementById('tr-panel'), m = TR.mode;
  const a = TR.list.find(x => x.hex === TR.sel);
  if (!a) {
    const inV = new Set(trInView().map(a => a.hex));
    const byAlt = (x, y) => (y.alt_baro === 'ground' ? -1 : y.alt_baro || 0) - (x.alt_baro === 'ground' ? -1 : x.alt_baro || 0);
    const item = a => `<button class="tr-item${a._stale ? ' stale' : ''}" data-hex="${a.hex}"><b>${esc(csOf(a) || '—')}</b><span>${esc(a.r || '')}</span><span>${esc(a.t || '')}</span><span>${altTxt(a)}</span><span>${a.gs != null ? Math.round(a.gs) + ' kt' : ''}</span></button>`;
    const inList = TR.list.filter(a => inV.has(a.hex)).sort(byAlt), outList = TR.list.filter(a => !inV.has(a.hex)).sort(byAlt);
    const rows = inList.slice(0, 80).map(item).join('') + (outList.length ? `<div class="tr-sep">Ngoài khung nhìn (${outList.length})</div>` + outList.slice(0, 60).map(item).join('') : '');
    const errs = (TR.parts || []).filter(p => p.err).map(p => `${esc(p.name)} (${esc(p.via || '')}): ${esc(p.err)}`);
    el.innerHTML = (rows || (m ? '<div class="muted" style="padding:10px 4px">Không thấy máy bay nào trong vùng này. Kéo bản đồ sang chỗ khác hoặc thu nhỏ.</div>' : ''))
      + `<p class="note">Dữ liệu ADS-B miễn phí từ mạng tình nguyện (adsb.lol, adsb.fi): ở Việt Nam ít trạm thu hơn Flightradar24 nên thấy ít máy bay hơn. Máy bay mờ = vừa mất tín hiệu (giữ 45 giây).${m?.note ? '<br>' + esc(m.note) : ''}</p>`
      + `<details class="tr-srcd"><summary>Chi tiết nguồn</summary><div>Mỗi lần lấy ${TR.nTiles || 1} vùng bán kính ${TILE_R} NM quanh bản đồ.<br>${(TR.parts || []).filter(p => !p.err).map(p => `${esc(p.name)}: ${p.n} (${esc(p.via || '')})`).join('<br>')}${errs.length ? '<br><span class="muted">Không dùng được: ' + errs.join('; ') + '</span>' : ''}</div></details>`;
    return;
  }
  const head = '';
  const kmh = a.gs != null ? Math.round(a.gs * 1.852) : null, alt = a.alt_baro === 'ground' ? null : a.alt_baro;
  const vr = a.baro_rate ?? a.geom_rate;
  const rows = [['Callsign', esc((a.flight || '').trim() || '—')], ['Số đăng ký', esc(a.r || '—')], ['Loại máy bay', esc(a.t || '—') + (a.desc ? ` <small>${esc(a.desc)}</small>` : '')], ['Hex ICAO', esc(a.hex)],
    ['Độ cao', `${altTxt(a)}${alt != null ? ` <small>(${Math.round(alt * 0.3048).toLocaleString('vi-VN')} m, khí áp)</small>` : ''}${a.alt_geom != null ? `<br><small>GNSS ${a.alt_geom.toLocaleString('vi-VN')} ft</small>` : ''}`],
    ['Tốc độ', a.gs != null ? `${Math.round(a.gs)} kt GS <small>(${kmh} km/h)</small>${a.tas ? `<br><small>TAS ${a.tas} kt · IAS ${a.ias ?? '—'} kt${a.mach ? ' · M' + a.mach.toFixed(2) : ''}</small>` : ''}` : '—'],
    ['Hướng bay', a.track != null ? `${Math.round(a.track)}° (${compass(a.track)})` : '—'], ['Tốc độ lên/xuống', vr != null ? `${vr > 0 ? '+' : ''}${vr} ft/phút` : '—'],
    ['Squawk', esc(a.squawk || '—') + (/^(7500|7600|7700)$/.test(a.squawk || '') ? ' <b class="errtxt">KHẨN CẤP</b>' : '')], ['Vị trí', `${a.lat.toFixed(4)}, ${a.lon.toFixed(4)}${a.seen_pos != null ? ` <small>(${Math.round(a.seen_pos)} giây trước)</small>` : ''}`]];
  if (a.wd != null) rows.push(['Gió tại độ cao (máy bay tính)', `${pad3(a.wd)}° ${a.ws} kt${a.oat != null ? ` · OAT ${a.oat}°C` : ''}`]);
  el.innerHTML = head + `<div class="card"><div class="card-head"><h3>${esc((a.flight || '').trim() || a.r || a.hex)}</h3><span class="sub">${esc(a.t || '')}${a._stale ? ' · mất tín hiệu' : ''}</span><button class="linkbtn tr-x" id="tr-close" aria-label="Đóng">Đóng</button></div>
    <div id="tr-route" class="note" style="padding:8px 12px"></div><div class="drows">${rows.map(r => `<div class="drow"><div class="k">${r[0]}</div><div class="v">${r[1]}</div></div>`).join('')}</div>
    <div class="note" style="padding:0 12px 10px">Vết bay: ${(TR.trails[a.hex] || []).length} điểm từ các lần cập nhật. <a href="https://globe.adsb.lol/?icao=${a.hex}" target="_blank" rel="noopener">Xem trace đầy đủ trên adsb.lol ↗</a></div>
    <div style="padding:0 12px 12px"><a class="fr24btn" href="https://www.flightradar24.com/${encodeURIComponent((a.flight || '').trim() || a.r || '')}" target="_blank" rel="noopener">Mở trên Flightradar24 ↗</a></div></div>`;
  document.getElementById('tr-close').onclick = () => { TR.sel = null; trSheet('peek'); trPanel(); trDraw(); };
  Promise.all([routeInfo(a.flight), acInfo(a.hex)]).then(([rt, ac]) => {
    const box = document.getElementById('tr-route'); if (!box || TR.sel !== a.hex) return;
    const b = [];
    if (rt) b.push(`Chặng: <b>${esc(rt.origin?.icao_code || '')}</b> ${esc(rt.origin?.municipality || '')} → <b>${esc(rt.destination?.icao_code || '')}</b> ${esc(rt.destination?.municipality || '')} · ${esc(rt.airline?.name || '')} <small>(theo adsbdb.com – lịch tuyến có thể không đúng chuyến hôm nay)</small>`);
    if (ac) b.push(`Máy bay: ${esc(ac.manufacturer || '')} ${esc(ac.type || '')} · ${esc(ac.registered_owner || '')} <small>(adsbdb.com)</small>`);
    box.innerHTML = b.join('<br>') || 'Không có thông tin chặng/máy bay từ adsbdb.com.';
  });
}

function trPick(hex, pan = true) {
  TR.sel = hex; const a = TR.list.find(x => x.hex === hex);
  trSug(false); trSheet('half'); trPanel(); trDraw();
  if (a) setTimeout(() => trShowAbove(a, pan), 300); // chờ bảng trượt mở xong rồi mới đo
  document.getElementById('tr-panel').scrollTop = 0;
}
// Đưa máy bay đang chọn vào phần bản đồ còn thấy (phía trên bảng trượt), không để bị bảng che.
function trShowAbove(a, force) {
  const map = TR.map, mapEl = map.getContainer(), sh = document.getElementById('tr-sheet');
  const H = mapEl.clientHeight, top = 70, sheetTop = Math.min(H, sh.getBoundingClientRect().top - mapEl.getBoundingClientRect().top);
  const want = L.point(mapEl.clientWidth / 2, (top + Math.max(top + 60, sheetTop - 40)) / 2 + 20);
  const cur = map.latLngToContainerPoint([a.lat, a.lon]);
  const visible = cur.x > 30 && cur.x < mapEl.clientWidth - 30 && cur.y > top && cur.y < sheetTop - 30;
  if (visible && !force) return;
  TR.skipMove = true;
  map.panBy(cur.subtract(want), { animate: false });
  requestAnimationFrame(() => { TR.skipMove = false; });
}
/* ---------- Gợi ý khi gõ ---------- */
const trKey = a => '|' + [csOf(a), (a.r || '').replace(/-/g, ''), a.r || '', a.hex.toUpperCase()].join('|').toUpperCase() + '|';
function trLocalMatch(q) {
  q = normalizeReg(q).replace(/-/g, ''); if (!q) return [];
  const alt = iataToIcao(q);
  return TR.list.map(a => { const k = trKey(a).replace(/-/g, ''); const i = Math.min(...[q, alt].filter(Boolean).map(x => { const j = k.indexOf(x); return j < 0 ? 99 : (k[j - 1] === '|' ? 0 : 1); })); return { a, i }; })
    .filter(x => x.i < 99).sort((x, y) => x.i - y.i).map(x => x.a);
}
function trSug(show) {
  const ul = document.getElementById('tr-sug'), input = document.getElementById('tr-q');
  document.getElementById('tr-clear').hidden = !input.value;
  if (!show) { ul.hidden = true; return; }
  const v = input.value.trim();
  const d = trDescribe(v);
  if (!d) {
    ul.innerHTML = `<li class="tr-hint">Gõ số hiệu <b>VN220</b>, <b>VJ123</b> · callsign <b>HVN1180</b> · số đăng ký <b>VNA339</b> hoặc <b>VN-A339</b> · hex <b>888123</b></li>`;
    ul.hidden = false; return;
  }
  const loc = trLocalMatch(v).slice(0, 6);
  ul.innerHTML = loc.map(a => `<li><button data-hex="${a.hex}"><span class="ac-mini">${PLANE}</span><b>${esc(csOf(a) || a.r || a.hex)}</b><span>${esc([a.r, a.t, altTxt(a)].filter(Boolean).join(' · '))}</span><em>trên bản đồ</em></button></li>`).join('')
    + `<li><button data-go="1"><span class="ac-mini">🔍</span><b>Tìm «${esc(d.q)}»</b><span>theo ${esc(d.label)}</span></button></li>`;
  ul.hidden = false;
}
(function trBindUi() {
  const input = document.getElementById('tr-q');
  input.addEventListener('input', () => trSug(true));
  input.addEventListener('focus', () => { trSug(true); });
  input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); trSearch(); } if (e.key === 'Escape') { trSug(false); input.blur(); } });
  document.getElementById('tr-form').addEventListener('submit', e => { e.preventDefault(); trSearch(); });
  document.getElementById('tr-clear').addEventListener('click', () => { input.value = ''; trSug(true); input.focus(); });
  // pointerdown để chọn trước khi input mất focus
  document.getElementById('tr-sug').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.hex) { input.blur(); trPick(b.dataset.hex); } else if (b.dataset.go) trSearch();
  });
  document.addEventListener('pointerdown', e => { if (!e.target.closest('.tr-top') && !e.target.closest('#tr-sug')) trSug(false); });
  document.getElementById('tr-handle').addEventListener('click', () => {
    if (TR.sel) { TR.sel = null; trSheet('half'); trPanel(); trDraw(); return; }
    trSheet(TR.sheet === 'peek' ? 'half' : 'peek');
  });
  document.getElementById('tr-panel').addEventListener('click', e => { const it = e.target.closest('.tr-item'); if (!it) return; trPick(it.dataset.hex); });
  document.getElementById('tr-locate').onclick = trLocate;
  trSheet('peek');
})();
