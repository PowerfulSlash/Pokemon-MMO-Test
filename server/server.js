'use strict';
// PokeMMO-style prototype server: HTTP (static client) + WebSocket (/ws) on one port.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const sim = require('./sim');
const world = require('./world');
const store = require('./store');

const PUBLIC = path.join(__dirname, '..', 'public');
const PORT = process.env.PORT || 3000;
const DEV = process.env.DEV === '1';
const TYPES = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.png': 'image/png', '.xml': 'application/xml', '.json': 'application/json' };
const STARTERS = [1, 4, 7];
const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
const SPRITE_DIR = { up: 4, down: 0, left: 6, right: 2 };

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  let p = decodeURIComponent(req.url.split('?')[0]);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC, p));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws' });

// ---- runtime state (not persisted) ----
const conns = new Map();        // userId -> { ws, user, lastMove }
const battles = new Map();      // battleId -> { battle, userIds: [a, b|null] }
const busy = new Map();         // userId -> battleId
const challenges = new Map();   // targetId -> fromId
const tradeReqs = new Map();    // targetId -> fromId
const trades = new Map();       // userId -> trade object

const send = (userId, msg) => {
  const c = conns.get(userId);
  if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(msg));
};
const sendErr = (ws, text) => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'error', text }));
const sameMap = (a, b) => a.mapId === b.mapId;
const dist = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

function playersOn(mapId) {
  return [...conns.values()].filter(c => c.user.mapId === mapId).map(c => publicPlayer(c.user));
}
function publicPlayer(u) {
  const lead = u.party[0];
  return { id: u.id, name: u.name, mapId: u.mapId, x: u.x, y: u.y, dir: u.dir, sprite: lead ? lead.speciesId : 25, busy: busy.has(u.id) };
}
function broadcastMap(mapId, msg) {
  for (const c of conns.values()) if (c.user.mapId === mapId) send(c.user.id, msg);
}
function worldMsg(u) {
  return {
    type: 'world',
    you: { id: u.id, name: u.name, mapId: u.mapId, x: u.x, y: u.y, dir: u.dir },
    party: u.party,
    balls: u.balls,
    map: world.mapView(u.mapId),
    players: playersOn(u.mapId),
  };
}
function syncMap(u) { broadcastMap(u.mapId, { type: 'players', players: playersOn(u.mapId) }); }

// ---- battles ----
function startWild(user) {
  const map = world.MAPS[user.mapId];
  const speciesId = world.ENCOUNTERS[Math.floor(Math.random() * world.ENCOUNTERS.length)];
  const lead = user.party.find(m => m.hp > 0);
  const base = lead ? Math.max(2, lead.level - 2) : 3;
  const level = Math.max(2, Math.min(100, base + Math.floor(Math.random() * 4)));
  const wild = sim.makeMon(speciesId, level);
  const b = sim.createBattle(crypto.randomUUID(), 'wild',
    [{ playerId: user.id, name: user.name, party: user.party }, { name: 'Wild', party: [wild], ai: true }], level);
  battles.set(b.id, { battle: b, userIds: [user.id, null] });
  busy.set(user.id, b.id);
  sendBattle(b.id, [{ kind: 'info', text: `A wild ${wild.name} appeared!` }]);
  return map;
}
function sendBattle(bid, events) {
  const entry = battles.get(bid);
  if (!entry) return;
  const view = sim.viewOf(entry.battle);
  for (const uid of entry.userIds) if (uid) send(uid, { type: 'battle', battle: view, events });
}
function endBattle(bid) {
  const entry = battles.get(bid);
  if (!entry) return;
  const b = entry.battle;
  for (const uid of entry.userIds) if (uid) busy.delete(uid);
  battles.delete(bid);
  // whiteout: if the player's party is wiped out, heal and send to the spawn point
  for (const uid of entry.userIds) {
    if (!uid) continue;
    const c = conns.get(uid);
    if (!c) continue;
    const u = c.user;
    if (!u.party.some(m => m.hp > 0)) {
      sim.healParty(u.party);
      const spawn = world.MAPS.town.spawn;
      const from = u.mapId;
      Object.assign(u, { mapId: 'town', x: spawn.x, y: spawn.y });
      send(uid, { type: 'whiteout' });
      if (from !== 'town') send(uid, { type: 'world', ...worldMsg(u) });
      syncMap(u);
    }
    if (b.caught && b.winner === 0 && entry.userIds[0] === uid) {
      if (u.party.length < 6) { u.party.push(b.caught); send(uid, { type: 'info', text: `${b.caught.name} joined your party!` }); }
      else send(uid, { type: 'info', text: `${b.caught.name} was caught, but your party is full (6 max).` });
    }
    send(uid, { type: 'battle_end', winner: b.winner === null ? null : (b.winner === 0 ? 'you' : 'them'), fled: !!b.fled, caught: !!b.caught });
    send(uid, { type: 'party', party: u.party });
    store.touch(u);
  }
}

function handleBattleAction(user, msg) {
  const bid = busy.get(user.id);
  const entry = bid && battles.get(bid);
  if (!entry) return sendErr(conns.get(user.id).ws, 'You are not in a battle.');
  const sideIdx = entry.battle.sides.findIndex(s => s.playerId === user.id);
  if (sideIdx < 0) return;
  const act = msg.action || {};
  if (act.type === 'ball') {
    if (user.balls <= 0) return sendErr(conns.get(user.id).ws, 'No Poke Balls left!');
    user.balls--;
    store.touch(user);
  }
  const res = sim.submit(entry.battle, sideIdx, act);
  if (res.error) {
    if (act.type === 'ball') { user.balls++; store.touch(user); }
    return sendErr(conns.get(user.id).ws, res.error);
  }
  if (res.resolved) {
    sendBattle(bid, res.events);
    if (entry.battle.over) endBattle(bid);
  } else {
    sendBattle(bid, [{ kind: 'info', text: 'Waiting for your opponent...' }]);
  }
}

function leaveBattleForDisconnect(user) {
  const bid = busy.get(user.id);
  const entry = bid && battles.get(bid);
  if (!entry) return;
  const b = entry.battle;
  const idx = b.sides.findIndex(s => s.playerId === user.id);
  if (b.kind === 'pvp') {
    b.over = true; b.winner = 1 - idx; b.fled = false;
    const other = entry.userIds.find(x => x && x !== user.id);
    if (other) send(other, { type: 'info', text: `${user.name} disconnected. You win!` });
  } else {
    b.over = true; b.winner = null; b.fled = true;
  }
  endBattle(bid);
}

// ---- trades ----
function tradeState(t) {
  const [a, b] = t.users;
  const pick = u => t.offers[u.id] == null ? null : u.party[t.offers[u.id]];
  return [a, b].map((me, i) => {
    const other = i === 0 ? b : a;
    return {
      type: 'trade_state',
      withName: other.name,
      mine: pick(me) && summary(pick(me)), theirs: pick(other) && summary(pick(other)),
      myConfirm: !!t.confirms[me.id], theirConfirm: !!t.confirms[other.id],
    };
  });
}
const summary = m => ({ uid: m.uid, speciesId: m.speciesId, name: m.name, level: m.level });

function endTrade(t, reason) {
  for (const u of t.users) trades.delete(u.id);
  for (const u of t.users) send(u.id, { type: 'trade_end', reason });
}

// ---- connection handling ----
wss.on('connection', ws => {
  let userId = null;
  const reply = (msg) => ws.send(JSON.stringify(msg));
  reply({ type: 'hello' });

  const enter = (user) => {
    userId = user.id;
    const old = conns.get(user.id);
    if (old && old.ws !== ws) { try { old.ws.close(4000, 'logged in elsewhere'); } catch (e) {} }
    conns.set(user.id, { ws, user, lastMove: 0 });
    reply({ type: 'auth_ok', name: user.name, token: user.token });
    if (!user.party.length) return reply({ type: 'choose_starter', options: STARTERS });
    reply(worldMsg(user));
    syncMap(user);
  };

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (e) { return sendErr(ws, 'bad message'); }
    const user = userId && conns.get(userId) && conns.get(userId).user;
    switch (msg.type) {
      case 'register': {
        const name = String(msg.name || '');
        const pw = String(msg.password || '');
        if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return sendErr(ws, 'Name: 3-16 letters, numbers or _');
        if (pw.length < 6) return sendErr(ws, 'Password must be at least 6 characters.');
        try { enter(store.createUser(name, pw)); } catch (e) { sendErr(ws, e.message); }
        break;
      }
      case 'login': {
        const u = store.verify(String(msg.name || ''), String(msg.password || ''));
        if (!u) return sendErr(ws, 'Wrong name or password.');
        enter(u);
        break;
      }
      case 'auth': {
        const u = store.byToken(msg.token);
        if (!u) return reply({ type: 'auth_failed' });
        enter(u);
        break;
      }
      case 'logout': {
        if (user) { store.rotateToken(user); leaveBattleForDisconnect(user); conns.delete(user.id); }
        reply({ type: 'logged_out' });
        break;
      }
      case 'choose_starter': {
        if (!user || user.party.length) return;
        if (!STARTERS.includes(msg.speciesId)) return sendErr(ws, 'Pick a starter.');
        user.party.push(sim.makeMon(msg.speciesId, 5));
        store.touch(user);
        reply(worldMsg(user)); syncMap(user);
        break;
      }
      case 'move': {
        if (!user) return;
        const c = conns.get(user.id);
        const now = Date.now();
        if (now - c.lastMove < 120) return;
        c.lastMove = now;
        if (busy.has(user.id) || trades.has(user.id)) return;
        const d = DIRS[msg.dir];
        if (!d) return;
        user.dir = msg.dir;
        const nx = user.x + d[0], ny = user.y + d[1];
        const blockedByPlayer = [...conns.values()].some(o => o.user.id !== user.id && o.user.mapId === user.mapId && o.user.x === nx && o.user.y === ny);
        if (!world.WALKABLE.has(world.tileAt(user.mapId, nx, ny)) || blockedByPlayer) {
          return syncMap(user);
        }
        user.x = nx; user.y = ny;
        store.touch(user);
        const warp = world.warpAt(user.mapId, nx, ny);
        if (warp) {
          user.mapId = warp.to; user.x = warp.tx; user.y = warp.ty;
          reply(worldMsg(user));
          return syncMap(user);
        }
        const tile = world.tileAt(user.mapId, nx, ny);
        if (tile === world.T.CENTER) {
          sim.healParty(user.party);
          reply({ type: 'info', text: 'Your Pokemon were healed at the Center!' });
          reply({ type: 'party', party: user.party });
        }
        const map = world.MAPS[user.mapId];
        syncMap(user);
        if (tile === world.T.TALL && map.encounters && Math.random() < map.encounterRate && user.party.some(m => m.hp > 0)) {
          startWild(user);
        }
        break;
      }
      case 'battle_action': {
        if (user) handleBattleAction(user, msg);
        break;
      }
      case 'challenge': {
        if (!user) return;
        const target = conns.get(msg.targetId) && conns.get(msg.targetId).user;
        if (!target || !sameMap(user, target) || dist(user, target) > 4) return sendErr(ws, 'Nobody nearby to challenge.');
        if (busy.has(user.id) || busy.has(target.id) || trades.has(user.id) || trades.has(target.id)) return sendErr(ws, 'One of you is busy.');
        if (!user.party.some(m => m.hp > 0) || !target.party.some(m => m.hp > 0)) return sendErr(ws, 'Both trainers need a healthy Pokemon.');
        challenges.set(target.id, user.id);
        send(target.id, { type: 'challenge_in', fromId: user.id, fromName: user.name });
        reply({ type: 'info', text: `Challenge sent to ${target.name}.` });
        break;
      }
      case 'challenge_response': {
        if (!user) return;
        const fromId = challenges.get(user.id);
        challenges.delete(user.id);
        if (msg.fromId !== fromId) return sendErr(ws, 'That challenge expired.');
        const from = conns.get(fromId) && conns.get(fromId).user;
        if (!msg.accept) { if (from) send(from.id, { type: 'info', text: `${user.name} declined.` }); break; }
        if (!from || !sameMap(user, from) || busy.has(user.id) || busy.has(from.id)) return sendErr(ws, 'Battle could not start.');
        const b = sim.createBattle(crypto.randomUUID(), 'pvp',
          [{ playerId: from.id, name: from.name, party: from.party }, { playerId: user.id, name: user.name, party: user.party }]);
        battles.set(b.id, { battle: b, userIds: [from.id, user.id] });
        busy.set(from.id, b.id); busy.set(user.id, b.id);
        sendBattle(b.id, [{ kind: 'info', text: `${from.name} and ${user.name} are battling!` }]);
        break;
      }
      case 'trade_request': {
        if (!user) return;
        const target = conns.get(msg.targetId) && conns.get(msg.targetId).user;
        if (!target || !sameMap(user, target) || dist(user, target) > 4) return sendErr(ws, 'Nobody nearby to trade with.');
        if (busy.has(user.id) || busy.has(target.id) || trades.has(user.id) || trades.has(target.id)) return sendErr(ws, 'One of you is busy.');
        tradeReqs.set(target.id, user.id);
        send(target.id, { type: 'trade_in', fromId: user.id, fromName: user.name });
        reply({ type: 'info', text: `Trade request sent to ${target.name}.` });
        break;
      }
      case 'trade_response': {
        if (!user) return;
        const fromId = tradeReqs.get(user.id);
        tradeReqs.delete(user.id);
        if (msg.fromId !== fromId) return sendErr(ws, 'That request expired.');
        const from = conns.get(fromId) && conns.get(fromId).user;
        if (!msg.accept) { if (from) send(from.id, { type: 'info', text: `${user.name} declined the trade.` }); break; }
        if (!from || !sameMap(user, from)) return sendErr(ws, 'Trade could not start.');
        const t = { users: [from, user], offers: {}, confirms: {} };
        trades.set(from.id, t); trades.set(user.id, t);
        tradeState(t).forEach((st, i) => send(t.users[i].id, st));
        break;
      }
      case 'trade_offer': {
        if (!user) return;
        const t = trades.get(user.id);
        if (!t) return sendErr(ws, 'No active trade.');
        if (user.party.length < 2) return sendErr(ws, 'Keep at least one Pokemon besides the one you offer.');
        const idx = Number(msg.index);
        if (!Number.isInteger(idx) || !user.party[idx]) return sendErr(ws, 'Pick a Pokemon from your party.');
        t.offers[user.id] = idx; t.confirms = {};
        tradeState(t).forEach((st, i) => send(t.users[i].id, st));
        break;
      }
      case 'trade_confirm': {
        if (!user) return;
        const t = trades.get(user.id);
        if (!t) return sendErr(ws, 'No active trade.');
        const [a, b] = t.users;
        if (t.offers[a.id] == null || t.offers[b.id] == null) return sendErr(ws, 'Both sides must offer a Pokemon first.');
        t.confirms[user.id] = true;
        if (t.confirms[a.id] && t.confirms[b.id]) {
          if (a.party.length < 2 || b.party.length < 2) { endTrade(t, 'A trainer would be left with no other Pokemon.'); break; }
          const ma = a.party.splice(t.offers[a.id], 1)[0];
          const mb = b.party.splice(t.offers[b.id], 1)[0];
          a.party.push(mb); b.party.push(ma);
          store.touch(a); store.touch(b);
          send(a.id, { type: 'party', party: a.party }); send(b.id, { type: 'party', party: b.party });
          send(a.id, { type: 'info', text: `Traded ${ma.name} for ${mb.name}!` });
          send(b.id, { type: 'info', text: `Traded ${mb.name} for ${ma.name}!` });
          endTrade(t, 'complete');
        } else {
          tradeState(t).forEach((st, i) => send(t.users[i].id, st));
        }
        break;
      }
      case 'trade_cancel': {
        if (!user) return;
        const t = trades.get(user.id);
        if (t) endTrade(t, 'cancelled');
        break;
      }
      case 'dev': {
        // Test-only commands, enabled with DEV=1
        if (!DEV || !user) return sendErr(ws, 'dev commands are disabled');
        if (msg.cmd === 'give' && user.party.length < 6) {
          if (!sim.SPECIES.has(msg.speciesId)) return sendErr(ws, 'unknown species');
          user.party.push(sim.makeMon(msg.speciesId, Math.min(100, Math.max(1, msg.level || 5))));
          store.touch(user);
          reply({ type: 'party', party: user.party });
        } else if (msg.cmd === 'balls') {
          user.balls = Math.max(0, Math.min(99, msg.n | 0));
          store.touch(user);
          reply(worldMsg(user));
        } else if (msg.cmd === 'warp' && world.MAPS[msg.mapId]) {
          Object.assign(user, { mapId: msg.mapId, x: msg.x | 0, y: msg.y | 0 });
          store.touch(user);
          reply(worldMsg(user)); syncMap(user);
        } else if (msg.cmd === 'heal') {
          sim.healParty(user.party);
          reply({ type: 'party', party: user.party });
        }
        break;
      }
      default:
        sendErr(ws, 'unknown message');
    }
  });

  ws.on('close', () => {
    if (!userId) return;
    const c = conns.get(userId);
    if (!c || c.ws !== ws) return;
    const user = c.user;
    leaveBattleForDisconnect(user);
    const t = trades.get(user.id);
    if (t) endTrade(t, 'The other trainer disconnected.');
    conns.delete(user.id);
    store.saveNow();
    syncMap(user);
  });
});

async function main() {
  console.log(`accounts: ${await store.init()}`);
  server.listen(PORT, () => console.log(`PokeMMO prototype on http://localhost:${PORT}`));
}
if (require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
  const shutdown = async () => { await store.saveNow(); process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
module.exports = { server, wss };
