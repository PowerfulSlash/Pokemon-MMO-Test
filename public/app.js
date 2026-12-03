// PokéMMO prototype client. Plain JS, no build step.
(() => {
'use strict';
const $ = id => document.getElementById(id);
const TILE = 32, VIEW_W = 20, VIEW_H = 15;
const DIR_ROW = { down: 0, right: 2, up: 4, left: 6 };
const TYPE = { normal:'#a8a77a', fire:'#ee8130', water:'#6390f0', electric:'#f7d02c', grass:'#7ac74c', ice:'#96d9d6', fighting:'#c22e28', poison:'#a33ea1', ground:'#e2bf65', flying:'#a98ff3', psychic:'#f95587', bug:'#a6b91a', rock:'#b6a136', ghost:'#735797', dragon:'#6f35fc', steel:'#b7b7ce', dark:'#705746', fairy:'#d685ad' };
const STATUS_LABEL = { burn: 'BRN', poison: 'PSN', paralysis: 'PAR', sleep: 'SLP', freeze: 'FRZ' };

const S = {
  token: localStorage.getItem('pm_token'),
  ws: null, me: null, party: [], balls: 0, map: null, players: [],
  battle: null, battleMenu: 'main', waiting: false, trade: null,
  screen: 'login', moveTimer: null, keys: new Set(),
  tab: 'party', lastBattleHp: {}, lastActive: {}, anim: {}, rafBattle: 0,
};

// ---------- sprites ----------
const imgCache = {};
function spriteImg(id) {
  const k = String(id);
  if (!imgCache[k]) { const i = new Image(); i.src = `sprites/${k.padStart(4, '0')}/Walk-Anim.png`; imgCache[k] = i; }
  return imgCache[k];
}
const meta = id => (window.SPRITE_META || {})[String(id)] || { w: 32, h: 32, cols: 4, rows: 8 };
const niceName = s => String(s).split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

// Lowest opaque pixel row inside a frame (1-based), so feet land exactly on the ground.
const feetCache = {};
function feetRows(id) {
  const k = String(id);
  if (feetCache[k] !== undefined) return feetCache[k];
  const img = spriteImg(id);
  if (!img.complete || !img.naturalWidth) return null;
  const m = meta(id);
  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const x = c.getContext('2d');
  x.drawImage(img, 0, 0);
  const d = x.getImageData(0, 0, c.width, c.height).data;
  let low = 0;
  for (let y = 0; y < c.height; y++) {
    const rel = y % m.h;
    if (rel <= low) continue;
    for (let xx = 0; xx < c.width; xx++) if (d[(y * c.width + xx) * 4 + 3] > 40) { low = rel; break; }
  }
  feetCache[k] = Math.min(m.h, low + 1);
  return feetCache[k];
}

function drawFrame(ctx, id, cx, baseY, dir, scale, frame) {
  const img = spriteImg(id), m = meta(id);
  const feet = feetRows(id);
  if (!img.complete || !img.naturalWidth || feet === null) return;
  const row = Math.min(DIR_ROW[dir] ?? 0, m.rows - 1);
  const col = frame % Math.max(1, m.cols);
  const w = m.w * scale, h = m.h * scale;
  const top = baseY - feet * scale;
  ctx.drawImage(img, col * m.w, row * m.h, m.w, m.h, Math.round(cx - w / 2), Math.round(top), w, h);
}

// Static portrait canvas, fitted into a box (used in cards)
function portrait(id, box, dir = 'down') {
  const c = document.createElement('canvas');
  c.width = box; c.height = box;
  const m = meta(id);
  const draw = () => {
    const x = c.getContext('2d');
    x.imageSmoothingEnabled = false;
    x.clearRect(0, 0, box, box);
    const img = spriteImg(id);
    if (!img.complete || !img.naturalWidth) return;
    const s = Math.min(box / m.w, box / m.h) * 0.92;
    const row = Math.min(DIR_ROW[dir], m.rows - 1);
    const w = m.w * s, h = m.h * s;
    const feet = feetRows(id) || m.h;
    x.drawImage(img, 0, row * m.h, m.w, m.h, (box - w) / 2, box - 6 - feet * s, w, h);
  };
  const img = spriteImg(id);
  if (img.complete) draw(); else img.addEventListener('load', draw);
  return c;
}

// ---------- networking ----------
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  S.ws = ws;
  ws.onopen = () => { if (S.token) send({ type: 'auth', token: S.token }); else show('login'); };
  ws.onmessage = e => handle(JSON.parse(e.data));
  ws.onclose = () => { toast('Connection lost. Reconnecting…', true); setTimeout(connect, 1500); };
}
const send = o => S.ws && S.ws.readyState === 1 && S.ws.send(JSON.stringify(o));

function handle(m) {
  switch (m.type) {
    case 'auth_ok': S.token = m.token; localStorage.setItem('pm_token', m.token); $('authMsg').textContent = ''; break;
    case 'auth_failed': case 'logged_out':
      S.token = null; localStorage.removeItem('pm_token'); show('login'); break;
    case 'error':
      toast(m.text, true); $('authMsg').textContent = m.text;
      if (S.battle) { S.waiting = false; if (S.battleMenu === 'waiting') S.battleMenu = 'main'; renderMenu(); }
      break;
    case 'info': toast(m.text); break;
    case 'choose_starter': showStarters(m.options); break;
    case 'world': onWorld(m); break;
    case 'players': onPlayers(m.players); break;
    case 'party': S.party = m.party; renderParty(); break;
    case 'battle': onBattle(m); break;
    case 'battle_end': onBattleEnd(m); break;
    case 'whiteout': toast('Your team fainted. Healed and returned to the village.'); break;
    case 'challenge_in': invite(`${m.fromName} challenges you to a battle`,
      () => send({ type: 'challenge_response', fromId: m.fromId, accept: true }),
      () => send({ type: 'challenge_response', fromId: m.fromId, accept: false })); break;
    case 'trade_in': invite(`${m.fromName} wants to trade`,
      () => send({ type: 'trade_response', fromId: m.fromId, accept: true }),
      () => send({ type: 'trade_response', fromId: m.fromId, accept: false })); break;
    case 'trade_state': onTradeState(m); break;
    case 'trade_end': closeTrade(); toast(m.reason === 'complete' ? 'Trade complete!' : `Trade ended: ${m.reason}`); break;
  }
}

// ---------- screens ----------
function show(name) {
  S.screen = name;
  for (const id of ['login', 'starter', 'game']) $(id).classList.toggle('hidden', id !== name);
  if (name !== 'game') closeBattleUI();
}
function onWorld(m) {
  S.me = Object.assign({}, m.you);
  S.party = m.party; S.balls = m.balls; S.map = m.map;
  show('game');
  $('who').textContent = S.me.name;
  $('mapName').textContent = S.map.name;
  $('balls').textContent = S.balls;
  onPlayers(m.players);
  renderParty();
  if (!S.worldLoop) { S.worldLoop = true; requestAnimationFrame(worldFrame); }
}
function onPlayers(players) {
  S.players = players;
  const mine = S.me && players.find(p => p.id === S.me.id);
  if (mine) Object.assign(S.me, { x: mine.x, y: mine.y, dir: mine.dir, mapId: mine.mapId });
  renderPlayers();
}
function showStarters(options) {
  show('starter');
  const row = $('starterRow');
  row.innerHTML = '';
  const info = { 1: ['Bulbasaur', 'Grass · Poison'], 4: ['Charmander', 'Fire'], 7: ['Squirtle', 'Water'] };
  for (const id of options) {
    const card = document.createElement('div');
    card.className = 'starter';
    const c = portrait(id, 120, 'down');
    card.append(c);
    const b = document.createElement('b'); b.textContent = info[id][0];
    const s = document.createElement('span'); s.textContent = info[id][1];
    card.append(b, s);
    card.onclick = () => send({ type: 'choose_starter', speciesId: id });
    row.appendChild(card);
  }
}

let toastTimer = null;
function toast(text, isError) {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast panel' + (isError ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
}
function invite(text, yes, no) {
  const box = $('invite');
  box.innerHTML = '';
  const title = document.createElement('b'); title.textContent = text;
  const row = document.createElement('div'); row.className = 'btnRow';
  const y = document.createElement('button'); y.className = 'btn primary'; y.textContent = 'Accept';
  const n = document.createElement('button'); n.className = 'btn danger'; n.textContent = 'Decline';
  const close = () => box.classList.add('hidden');
  y.onclick = () => { close(); yes(); };
  n.onclick = () => { close(); no(); };
  row.append(y, n);
  box.append(title, row);
  box.classList.remove('hidden');
  setTimeout(close, 20000);
}

// ---------- sidebar ----------
function renderParty() {
  const el = $('tabParty');
  el.innerHTML = '';
  if (!S.party.length) { el.innerHTML = '<div class="empty">No Pokémon yet.</div>'; return; }
  S.party.forEach(m => el.appendChild(monCard(m)));
}
function monCard(m) {
  const pct = Math.max(0, m.hp / m.maxHp) * 100;
  const cls = pct < 25 ? 'low' : pct < 50 ? 'mid' : '';
  const card = document.createElement('div');
  card.className = 'card';
  card.appendChild(portrait(m.speciesId, 56));
  const info = document.createElement('div');
  info.className = 'info';
  info.innerHTML = `<div class="nm"><span>${niceName(m.name)}</span><span class="muted small">Lv ${m.level}</span></div>
    <div class="hpt">${m.hp} / ${m.maxHp} HP${m.status ? ` · <span class="status ${m.status}">${STATUS_LABEL[m.status]}</span>` : ''}</div>
    <div class="bar ${cls}"><div style="width:${pct}%"></div></div>`;
  card.appendChild(info);
  return card;
}
function renderPlayers() {
  const el = $('players');
  el.innerHTML = '';
  const others = S.players.filter(p => S.me && p.id !== S.me.id);
  if (!others.length) { el.innerHTML = '<div class="empty">No other trainers here right now.</div>'; return; }
  for (const p of others) {
    const near = S.me && Math.abs(p.x - S.me.x) + Math.abs(p.y - S.me.y) <= 4;
    const row = document.createElement('div');
    row.className = 'player';
    row.innerHTML = `<span class="dot ${p.busy ? 'off' : ''}"></span><span class="name">${p.name}${p.busy ? ' <span class="muted small">· busy</span>' : ''}${near ? '' : ' <span class="muted small">· far</span>'}</span>`;
    const btns = document.createElement('div'); btns.className = 'btns';
    const battle = document.createElement('button'); battle.className = 'btn sm primary'; battle.textContent = 'Battle';
    battle.disabled = !near || p.busy; battle.onclick = () => send({ type: 'challenge', targetId: p.id });
    const trade = document.createElement('button'); trade.className = 'btn sm'; trade.textContent = 'Trade';
    trade.disabled = !near || p.busy; trade.onclick = () => send({ type: 'trade_request', targetId: p.id });
    btns.append(battle, trade); row.appendChild(btns);
    el.appendChild(row);
  }
}
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  $('tabParty').classList.toggle('hidden', b.dataset.tab !== 'party');
  $('tabTrainers').classList.toggle('hidden', b.dataset.tab !== 'trainers');
}));

// ---------- overworld ----------
const R = new Map();   // rendered (smoothed) positions per player id
function renderPos(p, dt) {
  let r = R.get(p.id);
  if (!r || Math.abs(r.x - p.x) > 3 || Math.abs(r.y - p.y) > 3) { r = { x: p.x, y: p.y, dir: p.dir, moving: 0 }; R.set(p.id, r); }
  const dx = p.x - r.x, dy = p.y - r.y;
  const k = Math.min(1, dt * 16);
  r.x += dx * k; r.y += dy * k;
  if (Math.abs(dx) + Math.abs(dy) > 0.01) r.moving += dt;
  else r.moving = 0;
  r.dir = p.dir;
  return r;
}
function worldFrame(now) {
  if (S.screen !== 'game') { S.worldLoop = false; return; }
  const dt = Math.min(0.05, (now - (S.lastFrame || now)) / 1000);
  S.lastFrame = now;
  drawWorld(now / 1000, dt);
  requestAnimationFrame(worldFrame);
}
function drawWorld(t, dt) {
  const c = $('world'), ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = false;
  if (!S.map || !S.me) return;
  // advance every rendered position exactly once per frame
  const rs = S.players.map(p => ({ p, r: renderPos(p, dt) }));
  const meEntry = rs.find(x => x.p.id === S.me.id);
  const rme = meEntry ? meEntry.r : { x: S.me.x, y: S.me.y };
  const camX = clamp(rme.x - Math.floor(VIEW_W / 2) + 0.5, 0, S.map.w - VIEW_W);
  const camY = clamp(rme.y - Math.floor(VIEW_H / 2) + 0.5, 0, S.map.h - VIEW_H);
  const ox = -camX * TILE, oy = -camY * TILE;
  ctx.save();
  ctx.fillStyle = '#0b1322'; ctx.fillRect(0, 0, c.width, c.height);
  const x0 = Math.floor(camX), y0 = Math.floor(camY);
  for (let y = y0; y <= Math.min(S.map.h - 1, y0 + VIEW_H); y++) {
    for (let x = x0; x <= Math.min(S.map.w - 1, x0 + VIEW_W); x++) {
      drawTile(ctx, S.map.tiles[y][x], x * TILE + ox, y * TILE + oy, x, y, t);
    }
  }
  for (const b of S.map.buildings || []) drawBuilding(ctx, b, ox, oy);
  // players (depth by y)
  const sorted = rs.slice().sort((a, b) => a.r.y - b.r.y);
  for (const { p, r } of sorted) {
    const px = r.x * TILE + TILE / 2 + ox, py = r.y * TILE + TILE + oy;
    ctx.fillStyle = 'rgba(0,0,0,0.28)';
    ctx.beginPath(); ctx.ellipse(px, py - 2, 11, 4.5, 0, 0, Math.PI * 2); ctx.fill();
    const frame = r.moving > 0 ? Math.floor(r.moving * 8) : 0;
    drawFrame(ctx, p.sprite, px, py, r.dir, 1.25, frame);
    drawNameTag(ctx, p.name, px, py - 52, p.id === S.me.id);
  }
  ctx.restore();
  // vignette for depth
  const g = ctx.createRadialGradient(c.width / 2, c.height / 2, c.height * 0.35, c.width / 2, c.height / 2, c.width * 0.7);
  g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(4,8,18,0.55)');
  ctx.fillStyle = g; ctx.fillRect(0, 0, c.width, c.height);
}
function drawNameTag(ctx, text, x, y, isMe) {
  ctx.font = '600 11px ' + getComputedStyle(document.body).fontFamily;
  const w = ctx.measureText(text).width + 14;
  ctx.fillStyle = 'rgba(7,11,22,0.78)';
  roundRect(ctx, x - w / 2, y - 10, w, 16, 8); ctx.fill();
  ctx.fillStyle = isMe ? '#ffdf85' : '#e9edf8';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(text, x, y - 2);
  ctx.textBaseline = 'alphabetic';
}
function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
// ---------- pixel-art overworld ----------
// Every tile is painted once at 16x16 "art pixels" into a cached canvas, then drawn at TILE (2x)
// with smoothing off, so the result stays crisp like real pixel art.
const SPR = {};
const ART = 16;
const FOAM = '#d6f2ff';
const PATH_EDGE = '#c4a766';
const GRASS = { base: '#63b74c', light: '#7fcb5e', dark: '#4f9b3c', tuft: '#3f8532' };
const ROOF = {
  red: { base: '#d2503f', light: '#ea7a64', dark: '#8f2d26' },
  blue: { base: '#3f7fd2', light: '#6aa6ec', dark: '#284f8a' },
  green: { base: '#4fa35a', light: '#7cc985', dark: '#2d6a37' },
};
function hash2(x, y, s = 0) {
  let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(s, 982451653)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}
function spriteFor(key, w, h, paint) {
  let c = SPR[key];
  if (!c) {
    c = document.createElement('canvas'); c.width = w; c.height = h;
    paint(c.getContext('2d'));
    SPR[key] = c;
  }
  return c;
}
function px(g, x, y, col) { g.fillStyle = col; g.fillRect(x, y, 1, 1); }
function box(g, x, y, w, h, col) { g.fillStyle = col; g.fillRect(x, y, w, h); }
function tileAtSafe(gx, gy) {
  const row = S.map && S.map.tiles[gy];
  return row && row[gx] !== undefined ? row[gx] : -1;
}

function paintGrass(g, seed) {
  box(g, 0, 0, ART, ART, GRASS.base);
  for (let y = 0; y < ART; y++) for (let x = 0; x < ART; x++) {
    const r = hash2(x, y, seed);
    if (r > 0.86) px(g, x, y, GRASS.light);
    else if (r < 0.07) px(g, x, y, GRASS.dark);
  }
  for (let i = 0; i < 2; i++) {
    const tx = 1 + Math.floor(hash2(i, seed, 31) * 13), ty = 1 + Math.floor(hash2(seed, i, 32) * 13);
    px(g, tx, ty, GRASS.tuft); px(g, tx - 1, ty + 1, GRASS.tuft); px(g, tx + 1, ty + 1, GRASS.tuft);
  }
}
function paintFlowers(g, seed) {
  paintGrass(g, seed);
  const cols = ['#ffe66d', '#ff8fb1', '#ffffff', '#ffb347'];
  for (let i = 0; i < 4; i++) {
    const fx = 2 + Math.floor(hash2(i, seed, 21) * 12);
    const fy = 2 + Math.floor(hash2(seed, i, 22) * 11);
    const c = cols[(i + seed) % cols.length];
    px(g, fx, fy - 1, c); px(g, fx - 1, fy, c); px(g, fx + 1, fy, c); px(g, fx, fy + 1, c);
    px(g, fx, fy, '#f7c948');
    px(g, fx, fy + 2, GRASS.tuft);
  }
}
function paintTall(g, f) {
  box(g, 0, 0, ART, ART, '#3b8a37');
  const lean = f ? 1 : -1;
  for (let bx = 1; bx < ART; bx += 3) {
    const base = bx + Math.floor(hash2(bx, f, 41) * 2);
    for (let y = 15; y >= 4; y--) {
      const x = base + Math.round((15 - y) * lean * 0.18);
      px(g, x, y, '#2a6f29');
      if (y < 12) px(g, x, y, '#9be36a');
    }
  }
  box(g, 0, 14, ART, 2, '#2f7a2c');
}
function paintPath(g, seed, m) {
  box(g, 0, 0, ART, ART, '#e6d29b');
  for (let y = 0; y < ART; y++) for (let x = 0; x < ART; x++) {
    const r = hash2(x, y, seed + 11);
    if (r > 0.9) px(g, x, y, '#cdb27a');
    else if (r < 0.05) px(g, x, y, '#f4e6b8');
  }
  const p1 = Math.floor(hash2(seed, 1, 51) * 12) + 2, p2 = Math.floor(hash2(seed, 2, 52) * 12) + 2;
  box(g, p1, p2, 2, 1, '#b89d62');
  if (m & 1) box(g, 0, 0, ART, 1, PATH_EDGE);
  if (m & 2) box(g, ART - 1, 0, 1, ART, PATH_EDGE);
  if (m & 4) box(g, 0, ART - 1, ART, 1, PATH_EDGE);
  if (m & 8) box(g, 0, 0, 1, ART, PATH_EDGE);
}
function paintMat(g) {
  paintPath(g, 0, 0);
  box(g, 2, 2, 12, 12, '#e5393a');
  box(g, 3, 3, 10, 10, '#fff6f6');
  box(g, 7, 4, 2, 8, '#e5393a');
  box(g, 4, 7, 8, 2, '#e5393a');
}
function paintWater(g, f, m) {
  box(g, 0, 0, ART, ART, '#3a8ad6');
  for (let yi = 0; yi < 3; yi++) {
    const y = 3 + yi * 5;
    box(g, 0, y + 1, ART, 1, '#2f76c2');
    for (let x = ((f * 4 + yi * 3) % 8) - 8; x < ART; x += 8) box(g, x, y, 4, 1, '#7fc6f5');
  }
  if (m & 1) box(g, 0, 0, ART, 1, FOAM);
  if (m & 2) box(g, ART - 1, 0, 1, ART, FOAM);
  if (m & 4) box(g, 0, ART - 1, ART, 1, FOAM);
  if (m & 8) box(g, 0, 0, 1, ART, FOAM);
}
function paintTree(g) {
  // shadow, trunk, then a round shaded canopy with a dark outline
  box(g, 3, 15, 10, 1, 'rgba(0,0,0,0.25)');
  box(g, 6, 11, 4, 5, '#6b4a32'); box(g, 6, 11, 1, 5, '#8a6444'); box(g, 9, 11, 1, 5, '#4f3523');
  for (let y = 0; y < 14; y++) for (let x = 0; x < ART; x++) {
    const dx = x - 7.5, dy = y - 6.2;
    const d = Math.hypot(dx, dy * 1.05);
    if (d > 7) continue;
    if (d > 6) { px(g, x, y, '#173f22'); continue; }
    const l = -dx * 0.35 - dy * 0.45;
    let col = l > 1.6 ? '#63c46c' : l > 0.2 ? '#3f9d52' : l > -1.6 ? '#2e7d40' : '#21602f';
    if (l > 0.2 && hash2(x, y, 5) > 0.9) col = '#8ee296';
    px(g, x, y, col);
  }
}
function paintRoof(g, W, RH, roof) {
  const R = ROOF[roof] || ROOF.red;
  const inset0 = Math.round(W * 0.14);
  for (let y = 0; y < RH; y++) {
    const inset = Math.round(inset0 * (1 - y / (RH - 1)));
    const band = Math.floor(y / 4) % 2;
    for (let x = inset; x < W - inset; x++) {
      let col = R.base;
      if (y % 4 === 0) col = R.light;
      if (y % 4 === 3) col = R.dark;
      else if ((x + band * 2) % 5 === 0) col = R.dark;
      px(g, x, y, col);
    }
  }
  box(g, 0, RH, W, 1, R.dark);
}
function paintWindow(g, x, y, w, h) {
  box(g, x - 1, y - 1, w + 2, h + 2, '#fbf7ee');
  box(g, x, y, w, h, '#8fd4f3');
  box(g, x, y, w, 1, '#c9eefc');
  box(g, x + Math.floor(w / 2), y, 1, h, '#fbf7ee');
  box(g, x, y + Math.floor(h / 2), w, 1, '#fbf7ee');
  for (let i = 0; i < w; i += 2) px(g, x + i, y + h + 1, '#ff7fa8');
}
function paintHouse(g, W, H, roof) {
  const RH = 20, R = ROOF[roof] || ROOF.red;
  box(g, 0, RH, W, H - RH, '#f1e6cf');
  box(g, 0, RH, 2, H - RH, '#dccaa9'); box(g, W - 2, RH, 2, H - RH, '#dccaa9');
  box(g, 0, H - 3, W, 3, '#b9a07a');
  paintRoof(g, W, RH, roof);
  const wy = RH + 7;
  paintWindow(g, Math.round(W * 0.16) - 4, wy, 8, 8);
  paintWindow(g, Math.round(W * 0.84) - 4, wy, 8, 8);
  const dw = 8, dh = 14, dx = Math.round(W / 2 - dw / 2), dy = H - 3 - dh;
  box(g, dx - 3, dy - 2, dw + 6, 2, R.base);
  box(g, dx - 1, dy - 1, dw + 2, dh + 1, '#fbf7ee');
  box(g, dx, dy, dw, dh, '#7a4d31');
  box(g, dx + 1, dy + 1, dw - 2, dh - 1, '#8f5d3b');
  px(g, dx + dw - 2, dy + 7, '#f2c14e');
}
function paintCenter(g, W, H) {
  const RH = 18;
  box(g, 0, RH, W, H - RH, '#f7f4ef');
  box(g, 0, RH, 2, H - RH, '#e3ddd2'); box(g, W - 2, RH, 2, H - RH, '#e3ddd2');
  box(g, 0, H - 3, W, 3, '#c9c2b5');
  paintRoof(g, W, RH, 'red');
  const cx = Math.round(W / 2), cy = RH + 6;
  box(g, cx - 9, cy - 4, 18, 9, '#ffffff');
  box(g, cx - 4, cy - 1, 9, 3, '#e5393a');
  box(g, cx - 1, cy - 4, 3, 9, '#e5393a');
  for (let x = cx - 12; x < cx + 12; x++) box(g, x, 28, 1, 3, (x % 4 < 2) ? '#e5393a' : '#ffffff');
  box(g, cx - 8, 31, 16, 1, '#b02a2b');
  box(g, cx - 8, 33, 16, 12, '#8fd4f3');
  box(g, cx - 8, 33, 16, 1, '#e5393a');
  box(g, cx - 1, 33, 2, 12, '#e5393a');
  paintWindow(g, 12, RH + 6, 9, 8);
  paintWindow(g, W - 21, RH + 6, 9, 8);
}
function drawTile(ctx, v, x, y, gx, gy, t) {
  const seed = Math.floor(hash2(gx, gy, 7) * 4);
  const grass = () => spriteFor(`grass:${seed}`, ART, ART, g => paintGrass(g, seed));
  const put = img => ctx.drawImage(img, x, y, TILE, TILE);
  const nb = [tileAtSafe(gx, gy - 1), tileAtSafe(gx + 1, gy), tileAtSafe(gx, gy + 1), tileAtSafe(gx - 1, gy)];
  const mask = pred => (pred(nb[0]) ? 1 : 0) | (pred(nb[1]) ? 2 : 0) | (pred(nb[2]) ? 4 : 0) | (pred(nb[3]) ? 8 : 0);
  switch (v) {
    case 4: { // water: two animated frames, shoreline foam where it meets land
      const frame = Math.floor(t * 2 + hash2(gx, gy, 3) * 2) & 1;
      const m = mask(w => w !== -1 && w !== 4);
      put(spriteFor(`water:${frame}:${m}`, ART, ART, g => paintWater(g, frame, m)));
      break;
    }
    case 2: { // tall grass: blades sway in a wave across the patch
      const frame = (Math.floor(t * 3) + gx + gy) & 1;
      put(spriteFor(`tall:${frame}`, ART, ART, g => paintTall(g, frame)));
      break;
    }
    case 3: { // path: sand with pebbles, grass-colored edge where it meets grass
      const m = mask(w => w !== -1 && w !== 3);
      put(spriteFor(`path:${seed}:${m}`, ART, ART, g => paintPath(g, seed, m)));
      break;
    }
    case 6: { // Pokemon Center healing mat, gently pulsing
      put(spriteFor('mat', ART, ART, g => paintMat(g)));
      const pulse = 0.5 + 0.5 * Math.sin(t * 3);
      ctx.fillStyle = `rgba(255,90,90,${0.1 + 0.18 * pulse})`;
      ctx.fillRect(x, y, TILE, TILE);
      break;
    }
    case 7: put(spriteFor(`flow:${seed}`, ART, ART, g => paintFlowers(g, seed))); break;
    case 1: // tree: grass ground with a shaded canopy on top
      put(grass());
      put(spriteFor('tree', ART, ART, g => paintTree(g)));
      break;
    default: // grass (0) and building footprints (5); the building is drawn over them afterwards
      put(grass());
  }
}
function buildingSprite(b) {
  const key = `bld:${b.kind}:${b.roof || ''}:${b.w}x${b.h}`;
  return spriteFor(key, b.w * ART, b.h * ART, g => {
    if (b.kind === 'center') paintCenter(g, b.w * ART, b.h * ART);
    else paintHouse(g, b.w * ART, b.h * ART, b.roof);
  });
}
function drawBuilding(ctx, b, ox, oy) {
  ctx.drawImage(buildingSprite(b), b.x * TILE + ox, b.y * TILE + oy, b.w * TILE, b.h * TILE);
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------- movement input ----------
const KEYMAP = { ArrowUp: 'up', w: 'up', W: 'up', ArrowDown: 'down', s: 'down', S: 'down', ArrowLeft: 'left', a: 'left', A: 'left', ArrowRight: 'right', d: 'right', D: 'right' };
window.addEventListener('keydown', e => {
  const d = KEYMAP[e.key];
  if (!d || S.screen !== 'game' || (document.activeElement && document.activeElement.tagName === 'INPUT')) return;
  e.preventDefault();
  if (S.battle || S.trade) return;
  S.keys.add(d);
  if (!S.moveTimer) startMoving();
});
window.addEventListener('keyup', e => { const d = KEYMAP[e.key]; if (d) S.keys.delete(d); });
window.addEventListener('blur', () => S.keys.clear());
function startMoving() {
  const step = () => {
    if (!S.keys.size || S.battle || S.trade || S.screen !== 'game') { S.moveTimer = null; return; }
    send({ type: 'move', dir: [...S.keys][0] });
    S.moveTimer = setTimeout(step, 150);
  };
  step();
}

// ---------- battle ----------
function mySideIndex(b) {
  const i = b.sides.findIndex(x => S.me && x.playerId === S.me.id);
  return i < 0 ? 0 : i;
}
function onBattle(m) {
  const b = m.battle;
  const firstView = !S.battle;
  S.battle = b;
  S.waiting = (m.events || []).some(e => /Waiting for your opponent/.test(e.text));
  const mi = mySideIndex(b);
  // animations from state diffs
  b.sides.forEach((side, i) => {
    const mon = side.party[side.active];
    const key = side.name + i;
    const prevUid = S.lastActive[key];
    const prevHp = S.lastBattleHp[mon.uid];
    if (!firstView && prevUid !== mon.uid) S.anim[i] = { enter: performance.now() };
    if (!firstView && prevHp !== undefined && mon.hp < prevHp) {
      S.anim[i] = Object.assign(S.anim[i] || {}, { hit: performance.now() });
      S.anim[1 - i] = Object.assign(S.anim[1 - i] || {}, { lunge: performance.now() });
    }
    S.lastActive[key] = mon.uid;
  });
  b.sides.forEach(side => side.party.forEach(mo => { S.lastBattleHp[mo.uid] = mo.hp; }));
  // log lines
  const log = $('battleLog');
  for (const e of m.events || []) {
    if (/Waiting for your opponent/.test(e.text)) continue;
    const row = document.createElement('div');
    row.className = 'k-' + (e.kind || 'info');
    row.textContent = e.text;
    log.appendChild(row);
  }
  while (log.children.length > 60) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
  if (S.battle.sides[mi].party[S.battle.sides[mi].active].hp <= 0 && S.battleMenu !== 'pokemon') S.battleMenu = 'pokemon';
  else if (!S.waiting && S.battleMenu === 'waiting') S.battleMenu = 'main';
  $('battle').classList.remove('hidden');
  renderHud();
  renderMenu();
  startBattleLoop();
}
function renderHud() {
  const b = S.battle; if (!b) return;
  const mi = mySideIndex(b), me = b.sides[mi], foe = b.sides[1 - mi];
  const fm = foe.party[foe.active], mm = me.party[me.active];
  $('hudFoe').innerHTML = hudHTML(fm, foe.name, false);
  $('hudMe').innerHTML = hudHTML(mm, me.name, true);
}
function hudHTML(mon, owner, mine) {
  const pct = Math.max(0, mon.hp / mon.maxHp) * 100;
  const cls = pct < 25 ? 'low' : pct < 50 ? 'mid' : '';
  const status = mon.status ? `<span class="status ${mon.status}">${STATUS_LABEL[mon.status]}</span>` : '';
  return `<div class="row1"><span>${niceName(mon.name)}</span>${status}<span class="lv">Lv ${mon.level}</span></div>
    <div class="bar ${cls}"><div style="width:${pct}%"></div></div>
    <div class="nums">${mine ? `${mon.hp} / ${mon.maxHp}` : `<span class="muted">${owner}</span>`}</div>`;
}
function renderMenu() {
  const b = S.battle; if (!b || b.over) return;
  const mi = mySideIndex(b), me = b.sides[mi];
  const mon = me.party[me.active];
  const fainted = mon.hp <= 0;
  const box = $('battleControls');
  box.innerHTML = '';
  if (S.waiting) {
    box.innerHTML = '<div class="waiting">Waiting for your opponent</div>';
    return;
  }
  const menu = fainted ? 'pokemon' : S.battleMenu;
  const btn = (label, cls, onClick, disabled) => {
    const x = document.createElement('button');
    x.className = cls; x.textContent = label; x.disabled = !!disabled; x.onclick = onClick;
    return x;
  };
  const back = () => { S.battleMenu = 'main'; renderMenu(); };
  if (menu === 'main') {
    box.append(
      btn('Fight', 'btn primary', () => { S.battleMenu = 'fight'; renderMenu(); }),
      btn(`Pokémon`, 'btn', () => { S.battleMenu = 'pokemon'; renderMenu(); }),
      btn(`Bag · ${S.balls} Poké Ball${S.balls === 1 ? '' : 's'}`, 'btn', () => { S.battleMenu = 'bag'; renderMenu(); }, b.kind !== 'wild'),
      btn(b.kind === 'wild' ? 'Run' : 'Run (N/A)', 'btn danger', () => act({ type: 'run' }), b.kind !== 'wild'),
    );
  } else if (menu === 'fight') {
    mon.moves.forEach((mv, i) => {
      const x = document.createElement('button');
      x.className = 'mv';
      x.style.setProperty('--tc', TYPE[mv.type] || '#888');
      x.disabled = mv.pp <= 0;
      x.innerHTML = `${niceName(mv.name)}<span class="pp">PP ${mv.pp}/${mv.maxPp}</span><span class="tp" style="background:${TYPE[mv.type] || '#444'}">${mv.type}</span>`;
      x.onclick = () => act({ type: 'move', index: i });
      box.appendChild(x);
    });
    for (let i = mon.moves.length; i < 4; i++) box.appendChild(btn('—', 'mv', () => {}, true));
    const t = document.createElement('div'); t.className = 'tabsBattle';
    t.append(btn('← Back', 'btn ghost', back));
    box.appendChild(t);
  } else if (menu === 'pokemon') {
    me.party.forEach((m, i) => {
      const x = document.createElement('button');
      x.className = 'mon-pick';
      x.disabled = m.hp <= 0 || i === me.active;
      x.append(portrait(m.speciesId, 40));
      const meta = document.createElement('div'); meta.className = 'meta';
      meta.innerHTML = `<b>${niceName(m.name)} <span class="muted small">Lv ${m.level}</span></b><span>${m.hp <= 0 ? 'Fainted' : `${m.hp}/${m.maxHp} HP`}${i === me.active ? ' · in battle' : ''}</span>`;
      x.append(meta);
      x.onclick = () => act({ type: 'switch', index: i });
      box.appendChild(x);
    });
    if (!fainted) {
      const t = document.createElement('div'); t.className = 'tabsBattle';
      t.append(btn('← Back', 'btn ghost', back)); box.appendChild(t);
    } else {
      const note = document.createElement('div'); note.className = 'small muted full'; note.style.gridColumn = '1/-1';
      note.textContent = 'Your Pokémon fainted. Choose the next one.'; box.appendChild(note);
    }
  } else if (menu === 'bag') {
    box.append(btn(`Poké Ball × ${S.balls}`, 'btn primary', () => act({ type: 'ball' }), S.balls <= 0));
    box.append(btn('← Back', 'btn ghost', back));
  }
}
function act(action) {
  S.waiting = true;
  send({ type: 'battle_action', action });
  S.battleMenu = 'waiting';
  renderMenu();
}
function onBattleEnd(m) {
  let text = 'The battle is over.';
  if (m.fled) text = 'Got away safely!';
  else if (m.caught) text = 'Gotcha! The Pokémon was caught!';
  else if (m.winner === 'you') text = 'You won!';
  else if (m.winner === 'them') text = 'You were defeated…';
  const row = document.createElement('div');
  row.style.color = '#ffe08a'; row.style.fontWeight = '800'; row.textContent = text;
  $('battleLog').appendChild(row);
  $('battleControls').innerHTML = '';
  S.waiting = true;
  setTimeout(closeBattleUI, 2200);
}
function closeBattleUI() {
  $('battle').classList.add('hidden');
  $('battleLog').innerHTML = '';
  $('battleControls').innerHTML = '';
  S.battle = null; S.waiting = false; S.battleMenu = 'main';
  S.lastBattleHp = {}; S.lastActive = {}; S.anim = {};
  if (S.battleRaf) { cancelAnimationFrame(S.battleRaf); S.battleRaf = 0; }
}

// Battle scene: sky, ground, sprites with idle bob, lunge/hit/enter animations.
const SCENE = { foe: { x: 690, y: 252 }, me: { x: 240, y: 418 } };
function startBattleLoop() {
  if (S.battleRaf) return;
  const loop = () => {
    if (!S.battle) { S.battleRaf = 0; return; }
    drawBattleScene(performance.now());
    S.battleRaf = requestAnimationFrame(loop);
  };
  S.battleRaf = requestAnimationFrame(loop);
}
function drawBattleScene(now) {
  const c = $('battleCanvas'), ctx = c.getContext('2d');
  const W = c.width, H = c.height;
  ctx.imageSmoothingEnabled = false;
  // sky
  const sky = ctx.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, '#7fd3ff'); sky.addColorStop(0.55, '#c7f0ff'); sky.addColorStop(0.56, '#9ddc6e'); sky.addColorStop(1, '#5fae4e');
  ctx.fillStyle = sky; ctx.fillRect(0, 0, W, H);
  // distant hills
  ctx.fillStyle = 'rgba(80,140,90,0.35)';
  ctx.beginPath(); ctx.moveTo(0, 240); ctx.quadraticCurveTo(200, 150, 420, 230); ctx.quadraticCurveTo(640, 180, 900, 240); ctx.lineTo(900, 260); ctx.lineTo(0, 260); ctx.fill();
  // platforms
  ellipse(ctx, SCENE.foe.x, SCENE.foe.y + 14, 130, 30, 'rgba(30,70,30,0.35)');
  ellipse(ctx, SCENE.me.x, SCENE.me.y + 14, 170, 38, 'rgba(30,70,30,0.35)');
  ellipse(ctx, SCENE.foe.x, SCENE.foe.y + 10, 118, 24, 'rgba(255,255,255,0.22)');
  ellipse(ctx, SCENE.me.x, SCENE.me.y + 10, 156, 32, 'rgba(255,255,255,0.22)');
  const b = S.battle; if (!b) return;
  const mi = mySideIndex(b), me = b.sides[mi], foe = b.sides[1 - mi];
  drawCombatant(ctx, foe.party[foe.active], SCENE.foe, 'left', 2.4, 1 - mi, now);
  drawCombatant(ctx, me.party[me.active], SCENE.me, 'right', 3.0, mi, now);
}
function drawCombatant(ctx, mon, base, dir, scale, side, now) {
  const a = S.anim[side] || {};
  let dx = 0, dy = 0, alpha = 1, shake = 0;
  if (a.enter) { const k = Math.min(1, (now - a.enter) / 480); const e = 1 - Math.pow(1 - k, 3); dx = (1 - e) * (dir === 'left' ? 260 : -260); alpha = e; if (k >= 1) delete a.enter; }
  if (a.lunge) { const k = (now - a.lunge) / 260; if (k < 1) dx += Math.sin(k * Math.PI) * (dir === 'left' ? -44 : 44); else delete a.lunge; }
  if (a.hit) { const k = (now - a.hit) / 420; if (k < 1) shake = Math.sin(k * 36) * 6 * (1 - k); else delete a.hit; }
  const idle = Math.sin(now / 520 + side) * 2.5;
  const frame = Math.floor(now / 180) % 4;
  ctx.save();
  ctx.globalAlpha = alpha;
  if (a.hit && now - a.hit < 180) { ctx.filter = 'brightness(1.8) saturate(0.4)'; }
  drawFrame(ctx, mon.speciesId, base.x + dx + shake, base.y + idle, dir, scale, frame);
  ctx.restore();
}
function ellipse(ctx, x, y, rx, ry, color) { ctx.fillStyle = color; ctx.beginPath(); ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2); ctx.fill(); }

// ---------- trade ----------
function onTradeState(m) {
  S.trade = m;
  $('trade').classList.remove('hidden');
  $('tradeWith').textContent = m.withName;
  const put = (id, mon) => {
    const el = $(id);
    el.innerHTML = '';
    if (!mon) { el.className = 'muted'; el.textContent = 'Nothing yet'; return; }
    el.className = '';
    const row = document.createElement('div'); row.style.display = 'flex'; row.style.alignItems = 'center'; row.style.gap = '10px';
    row.append(portrait(mon.speciesId, 52));
    const t = document.createElement('div'); t.innerHTML = `<b>${niceName(mon.name)}</b><div class="muted small">Lv ${mon.level}</div>`;
    row.append(t); el.append(row);
  };
  put('tradeMine', m.mine); put('tradeTheirs', m.theirs);
  const grid = $('tradeParty');
  grid.innerHTML = '';
  S.party.forEach((mon, i) => {
    const b = document.createElement('button');
    b.className = m.mine && m.mine.uid === mon.uid ? 'on' : '';
    b.append(portrait(mon.speciesId, 44));
    const t = document.createElement('div'); t.innerHTML = `<b>${niceName(mon.name)}</b><div class="muted small">Lv ${mon.level}</div>`;
    b.append(t);
    b.onclick = () => send({ type: 'trade_offer', index: i });
    grid.appendChild(b);
  });
  $('tradeStatus').textContent = m.myConfirm ? 'You confirmed. Waiting for them…' : m.theirConfirm ? `${m.withName} confirmed. Press confirm to finish.` : '';
  $('tradeConfirm').disabled = !(m.mine && m.theirs);
}
function closeTrade() { S.trade = null; $('trade').classList.add('hidden'); }
$('tradeConfirm').onclick = () => send({ type: 'trade_confirm' });
$('tradeCancel').onclick = () => { send({ type: 'trade_cancel' }); closeTrade(); };

// ---------- auth ----------
$('registerBtn').onclick = () => submitAuth('register');
$('authForm').onsubmit = e => { e.preventDefault(); submitAuth('login'); };
function submitAuth(type) {
  const name = $('name').value.trim(), password = $('pass').value;
  $('authMsg').textContent = '';
  send({ type, name, password });
}
$('logout').onclick = () => send({ type: 'logout' });

connect();
})();
