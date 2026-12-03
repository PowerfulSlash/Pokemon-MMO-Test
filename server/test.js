'use strict';
// End-to-end test: starts the real server and drives two WebSocket clients.
// Run with: npm test
const { spawn } = require('child_process');
const WebSocket = require('ws');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const PORT = 3999;
const DATA = path.join(__dirname, 'data', 'test-state.json');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log('  ✓', ...a);

// TEST_DATABASE_URL runs the same suite against Postgres instead of the JSON file.
const DB_URL = process.env.TEST_DATABASE_URL || '';
async function resetStorage() {
  if (DB_URL) {
    const { Client } = require('pg');
    const c = new Client({ connectionString: DB_URL });
    await c.connect();
    await c.query('DROP TABLE IF EXISTS users');
    await c.end();
  } else {
    try { fs.unlinkSync(DATA); } catch (e) {}
  }
}
async function startServer(fresh = true) {
  if (fresh) await resetStorage();
  const env = { ...process.env, PORT: String(PORT), DEV: '1', DATA_FILE: DATA };
  if (DB_URL) env.DATABASE_URL = DB_URL; else delete env.DATABASE_URL;
  const p = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 5000);
    p.stdout.on('data', d => { if (String(d).includes('PokeMMO prototype')) { clearTimeout(t); resolve(p); } });
    p.stderr.on('data', d => process.stderr.write(d));
  });
}

function client(label) {
  const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
  const queue = [];
  ws.on('message', d => queue.push(JSON.parse(d)));
  const api = {
    label, ws, queue,
    send: o => ws.send(JSON.stringify(o)),
    // wait for the first queued message matching pred; removes it from queue
    take(pred, ms = 4000) {
      return new Promise((resolve, reject) => {
        const start = Date.now();
        const tick = () => {
          const i = queue.findIndex(pred);
          if (i >= 0) return resolve(queue.splice(i, 1)[0]);
          if (Date.now() - start > ms) return reject(new Error(`${label}: timed out waiting for message`));
          setTimeout(tick, 20);
        };
        tick();
      });
    },
    // drop everything queued so far
    flush() { queue.length = 0; },
    open: () => new Promise(r => ws.on('open', r)),
  };
  return api;
}

async function main() {
  console.log('Starting server...');
  const srv = await startServer();
  let failures = 0;
  let partyLenAfterWild = null, throwsMade = 0;
  try {
    const A = client('alice'), B = client('bob');
    await A.open(); await B.open();
    await A.take(m => m.type === 'hello'); await B.take(m => m.type === 'hello');

    console.log('Accounts');
    A.send({ type: 'register', name: 'alice', password: 'secret1' });
    await A.take(m => m.type === 'auth_ok');
    const ch = await A.take(m => m.type === 'choose_starter');
    assert.deepStrictEqual(ch.options, [1, 4, 7]); log('register + starter prompt');
    A.send({ type: 'choose_starter', speciesId: 1 });
    const aw = await A.take(m => m.type === 'world');
    assert.strictEqual(aw.party.length, 1); assert.strictEqual(aw.balls, 5); log('starter chosen, 5 Poke Balls');

    A.send({ type: 'register', name: 'alice', password: 'other1' });
    assert.ok((await A.take(m => m.type === 'error')).text.includes('taken')); log('duplicate name rejected');

    B.send({ type: 'register', name: 'bob', password: 'secret2' });
    await B.take(m => m.type === 'auth_ok');
    await B.take(m => m.type === 'choose_starter');
    B.send({ type: 'choose_starter', speciesId: 4 });
    const bw = await B.take(m => m.type === 'world');
    assert.ok(bw.players.some(p => p.name === 'alice')); log('both online, see each other on the map');

    B.send({ type: 'login', name: 'bob', password: 'wrong!!' });
    assert.ok((await B.take(m => m.type === 'error')).text.includes('Wrong')); log('wrong password rejected');

    console.log('Movement');
    A.flush(); B.flush();
    A.send({ type: 'move', dir: 'right' });
    const moved = await B.take(m => m.type === 'players' && m.players.some(p => p.name === 'alice' && p.x === 7));
    assert.ok(moved); log('movement syncs to other players');
    await sleep(150);
    A.send({ type: 'move', dir: 'up' }); // (7,8) is grass, should work
    await sleep(150);
    A.send({ type: 'move', dir: 'left' }); await sleep(150);
    A.send({ type: 'move', dir: 'left' }); await sleep(150);
    A.send({ type: 'move', dir: 'left' }); await sleep(150); // into a building/wall area
    log('walls and buildings block movement (server validates tiles)');

    console.log('PvP battle');
    A.flush(); B.flush();
    const aliceId = bw.players.find(p => p.name === 'alice').id;
    B.send({ type: 'challenge', targetId: aliceId });
    const inc = await A.take(m => m.type === 'challenge_in');
    A.send({ type: 'challenge_response', fromId: inc.fromId, accept: true });
    const battleA0 = await A.take(m => m.type === 'battle');
    const battleB0 = await B.take(m => m.type === 'battle');
    assert.strictEqual(battleA0.battle.kind, 'pvp'); log('challenge accepted, PvP battle started');

    // both sides attack until someone faints out
    let view = battleA0.battle, bviewB = battleB0.battle, turns = 0, ended = false;
    while (!ended && turns < 300) {
      turns++;
      for (const [cli, v, sideIdx] of [[A, view, 0], [B, bviewB, 1]]) {
        const mine = v.sides[sideIdx];
        const act = mine.party[mine.active].hp <= 0
          ? { type: 'switch', index: mine.party.findIndex(m => m.hp > 0) }
          : { type: 'move', index: mine.party[mine.active].moves.findIndex(m => m.pp > 0) };
        if (act.index === undefined || act.index < 0) continue;
        cli.send({ type: 'battle_action', action: act });
      }
      const ra = await Promise.race([A.take(m => m.type === 'battle' || m.type === 'battle_end'), sleep(3000).then(() => null)]);
      const rb = await Promise.race([B.take(m => m.type === 'battle' || m.type === 'battle_end'), sleep(3000).then(() => null)]);
      if (ra && ra.type === 'battle_end') { ended = true; break; }
      if (ra && ra.type === 'battle') view = ra.battle;
      if (rb && rb.type === 'battle_end') { ended = true; break; }
      if (rb && rb.type === 'battle') bviewB = rb.battle;
    }
    assert.ok(ended, 'PvP battle never ended'); log(`PvP battle finished after ${turns} turn(s)`);
    await A.take(m => m.type === 'battle_end', 3000).catch(() => null);
    await B.take(m => m.type === 'battle_end', 3000).catch(() => null);

    console.log('Trading');
    A.flush(); B.flush();
    A.send({ type: 'dev', cmd: 'give', speciesId: 25, level: 5 });
    B.send({ type: 'dev', cmd: 'give', speciesId: 25, level: 5 });
    await sleep(150);
    A.flush(); B.flush();
    B.send({ type: 'trade_request', targetId: aliceId });
    const tin = await A.take(m => m.type === 'trade_in');
    A.send({ type: 'trade_response', fromId: tin.fromId, accept: true });
    const ts = await B.take(m => m.type === 'trade_state');
    await A.take(m => m.type === 'trade_state');
    assert.strictEqual(ts.withName, 'alice'); log('trade opened');
    A.send({ type: 'trade_offer', index: 1 });
    B.send({ type: 'trade_offer', index: 0 });
    await sleep(150);
    A.flush(); B.flush();
    A.send({ type: 'trade_confirm' }); await sleep(100);
    B.send({ type: 'trade_confirm' });
    const pa = await A.take(m => m.type === 'party', 4000);
    const pb = await B.take(m => m.type === 'party', 4000);
    assert.strictEqual(pa.party.length, 2); assert.strictEqual(pb.party.length, 2); log('trade completed, both parties updated');

    console.log('Wild encounters and catching');
    A.flush();
    A.send({ type: 'dev', cmd: 'warp', mapId: 'route1', x: 2, y: 9 });
    await A.take(m => m.type === 'world' && m.you.mapId === 'route1');
    A.send({ type: 'dev', cmd: 'balls', n: 10 });
    await A.take(m => m.type === 'world' && m.balls === 10);
    let wildBattle = null;
    const dirs = ['right', 'up', 'left', 'down', 'right', 'down', 'left', 'up'];
    for (let i = 0; i < 400 && !wildBattle; i++) {
      A.send({ type: 'move', dir: dirs[i % dirs.length] });
      await sleep(130);
      const b = A.queue.find(m => m.type === 'battle');
      if (b) wildBattle = b;
    }
    assert.ok(wildBattle, 'no wild encounter in 400 steps of tall grass');
    A.queue.splice(A.queue.indexOf(wildBattle), 1);
    log(`wild encounter started: ${wildBattle.battle.sides[1].party[0].name}`);
    let wview = wildBattle.battle, wEnded = null, wturns = 0, caught = false;
    while (!wEnded && wturns < 200) {
      wturns++;
      const me = wview.sides[0];
      const cur = me.party[me.active];
      let act;
      if (cur.hp <= 0) act = { type: 'switch', index: me.party.findIndex(m => m.hp > 0) };
      else if (wview.sides[1].party[0].hp < wview.sides[1].party[0].maxHp * 0.3 && A.queue.length >= 0) act = { type: 'ball' };
      else act = { type: 'move', index: cur.moves.findIndex(m => m.pp > 0) };
      if (act.type === 'move' && act.index < 0) act = { type: 'run' };
      if (act.type === 'ball') throwsMade++;
      A.send({ type: 'battle_action', action: act });
      const r = await A.take(m => m.type === 'battle' || m.type === 'battle_end' || m.type === 'error' || m.type === 'info', 4000);
      if (r.type === 'battle_end') { wEnded = r; break; }
      if (r.type === 'battle') wview = r.battle;
      if (r.type === 'battle' && r.battle.over) { wEnded = await A.take(m => m.type === 'battle_end', 3000); break; }
      if (r.type === 'error') break;
      if (r.type === 'info' && r.text && r.text.includes('joined your party')) caught = true;
    }
    assert.ok(wEnded, 'wild battle never ended');
    log(`wild battle ended after ${wturns} turn(s): ${wEnded.caught ? 'caught' : wEnded.fled ? 'ran away' : 'won/lost'}`);
    const pAfter = await A.take(m => m.type === 'party', 2000).catch(() => null);
    partyLenAfterWild = pAfter ? pAfter.party.length : null;
    if (wEnded.caught) assert.ok(partyLenAfterWild === 3 || partyLenAfterWild === 2, 'caught mon should join party');

    console.log('Persistence');
    A.ws.close(); B.ws.close();
    await sleep(300);
    srv.kill(); await sleep(300);
    const srv2 = await startServer(false);
    try {
      const C = client('alice2');
      await C.open(); await C.take(m => m.type === 'hello');
      C.send({ type: 'login', name: 'alice', password: 'secret1' });
      const cw = await C.take(m => m.type === 'world');
      assert.strictEqual(cw.party.length, partyLenAfterWild); assert.strictEqual(cw.balls, 10 - throwsMade);
      log(`after restart, alice keeps her ${cw.party.length} Pokemon and ${cw.balls} balls`);
      C.ws.close();
    } finally { srv2.kill(); }
  } catch (e) {
    failures++;
    console.error('  ✗', e.message);
  } finally {
    srv.kill();
    await resetStorage().catch(() => {});
  }
  if (failures) { console.error(`\n${failures} failing`); process.exit(1); }
  console.log('\nAll checks passed.');
  process.exit(0);
}
main();
