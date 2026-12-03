'use strict';
// Battle and creature logic. Pure functions (apart from the injectable RNG), so it can be unit tested.
const crypto = require('crypto');
const GD = require('./data/gamedata.json');

const SPECIES = new Map(GD.pokedex.map(p => [p.id, p]));
const MOVES = GD.moves;
const CHART = GD.typechart;

let rand = () => crypto.randomInt(0, 1e9) / 1e9;
function setRng(fn) { rand = fn; }

const xpForLevel = L => L * L * L;               // "cubic" growth curve
const statCalc = (base, L) => Math.floor((2 * base + 15) * L / 100) + 5;
const hpCalc = (base, L) => Math.floor((2 * base + 15) * L / 100) + L + 10;
const STAGE_STATS = ['attack', 'defense', 'special-attack', 'special-defense', 'speed', 'accuracy', 'evasion'];
const blankStages = () => Object.fromEntries(STAGE_STATS.map(s => [s, 0]));
const stageMul = s => (s >= 0 ? (2 + s) / 2 : 2 / (2 - s));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const pretty = s => String(s).split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

// Gen I differs from the modern chart in four matchups (Bulbapedia, "Type chart").
// Gen I is the default, since this game is based on the Gen I species and sprites.
const GEN1_OVERRIDES = { bug: { poison: 2 }, poison: { bug: 2 }, ghost: { psychic: 0 }, ice: { fire: 1 } };
let chartRules = 'gen1';
function setChartRules(r) { chartRules = r === 'modern' ? 'modern' : 'gen1'; }

function effectiveness(moveType, defTypes) {
  let m = 1;
  for (const d of defTypes) {
    const o = chartRules === 'gen1' && GEN1_OVERRIDES[moveType] ? GEN1_OVERRIDES[moveType][d] : undefined;
    const v = o !== undefined ? o : (CHART[moveType] || {})[d];
    m *= v !== undefined ? v : 1;
  }
  return m;
}

function newMove(name) {
  const m = MOVES[name];
  const pp = Math.max(1, m.pp || 5);
  return { name, pp, maxPp: pp };
}

function knownMovesAt(sp, level) {
  const known = [];
  for (const e of sp.learnset) {
    if (e.level > level) continue;
    const i = known.indexOf(e.move);
    if (i >= 0) known.splice(i, 1);
    known.push(e.move);
  }
  return known.slice(-4).map(newMove);
}

function rawStats(sp, L) {
  const b = sp.base;
  return {
    attack: statCalc(b.attack, L), defense: statCalc(b.defense, L),
    'special-attack': statCalc(b['special-attack'], L),
    'special-defense': statCalc(b['special-defense'], L),
    speed: statCalc(b.speed, L),
  };
}

function makeMon(speciesId, level) {
  const sp = SPECIES.get(speciesId);
  if (!sp) throw new Error('unknown species ' + speciesId);
  const maxHp = hpCalc(sp.base.hp, level);
  return {
    uid: crypto.randomUUID(), speciesId, name: pretty(sp.name), level,
    xp: xpForLevel(level), hp: maxHp, maxHp,
    types: sp.types.slice(), stats: rawStats(sp, level),
    moves: knownMovesAt(sp, level),
    status: null,        // persistent: 'burn' | 'poison' | 'paralysis' | 'sleep' | 'freeze' | null
    sleepTurns: 0,
    stages: blankStages(), // battle-only, reset at the start of each battle
  };
}

function baseTotal(speciesId) {
  const b = SPECIES.get(speciesId).base;
  return Object.values(b).reduce((a, v) => a + v, 0);
}

// Grant XP and handle level-ups. Returns an array of event objects.
function giveXp(mon, amount) {
  const events = [];
  mon.xp += amount;
  const sp = SPECIES.get(mon.speciesId);
  while (mon.level < 100 && mon.xp >= xpForLevel(mon.level + 1)) {
    mon.level++;
    const newMax = hpCalc(sp.base.hp, mon.level);
    mon.hp = Math.min(newMax, mon.hp + (newMax - mon.maxHp));
    mon.maxHp = newMax;
    mon.stats = rawStats(sp, mon.level);
    events.push({ kind: 'levelup', text: `${mon.name} grew to level ${mon.level}!` });
    for (const e of sp.learnset) {
      if (e.level !== mon.level) continue;
      if (mon.moves.some(m => m.name === e.move)) continue;
      const nm = newMove(e.move);
      if (mon.moves.length < 4) mon.moves.push(nm);
      else mon.moves[0] = nm;
      events.push({ kind: 'learn', text: `${mon.name} learned ${e.move}!` });
    }
  }
  return events;
}

function healParty(party) {
  for (const m of party) {
    m.hp = m.maxHp;
    m.status = null; m.sleepTurns = 0;
    for (const mv of m.moves) mv.pp = mv.maxPp;
  }
}

const alive = m => m.hp > 0;
const hasAlive = party => party.some(alive);
const firstAlive = party => Math.max(0, party.findIndex(alive));

// sides: [{ playerId, name, party, ai }]
function createBattle(id, kind, sides, wildLevel = 0) {
  for (const s of sides) for (const m of s.party) m.stages = blankStages();
  return {
    id, kind, turn: 0, over: false, winner: null, wildLevel,
    participants: new Set(),
    sides: sides.map(s => ({
      playerId: s.playerId || null, name: s.name, party: s.party, ai: !!s.ai,
      active: firstAlive(s.party), action: null,
    })),
    log: [],
  };
}

function activeOf(side) { return side.party[side.active]; }

function validAction(b, sideIdx, act) {
  const side = b.sides[sideIdx];
  const mon = activeOf(side);
  if (!act || typeof act !== 'object') return 'bad action';
  if (act.type === 'move') {
    if (!alive(mon)) return 'must switch';
    const mv = mon.moves[act.index];
    if (!mv) return 'no such move';
    if (mv.pp <= 0) return 'no PP left';
    return null;
  }
  if (act.type === 'switch') {
    const t = side.party[act.index];
    if (!t || !alive(t)) return 'cannot switch there';
    if (act.index === side.active) return 'already active';
    return null;
  }
  if (act.type === 'ball') {
    if (b.kind !== 'wild') return "can't catch a trainer's Pokemon";
    if (!alive(mon)) return 'must switch';
    return null;
  }
  if (act.type === 'run') {
    if (b.kind !== 'wild') return "can't run from a trainer battle";
    if (!alive(mon)) return 'must switch';
    return null;
  }
  return 'unknown action';
}

function aiAction(side) {
  const mon = activeOf(side);
  if (!alive(mon)) return { type: 'switch', index: firstAlive(side.party) };
  const options = mon.moves.map((m, i) => ({ m, i })).filter(o => o.m.pp > 0);
  if (!options.length) return { type: 'move', index: 0 };
  return { type: 'move', index: options[Math.floor(rand() * options.length)].i };
}

// Submit an action for a side. Returns { error } or { resolved, events }.
function submit(b, sideIdx, act) {
  if (b.over) return { error: 'battle is over' };
  const side = b.sides[sideIdx];
  const err = validAction(b, sideIdx, act);
  if (err) return { error: err };
  side.action = act;
  b.sides.forEach((s) => { if (s.ai && !s.action) s.action = aiAction(s); });
  const needed = b.sides.some(s => !s.action && hasAlive(s.party));
  if (needed) return { resolved: false, events: [] };
  return { resolved: true, events: resolveTurn(b) };
}

function computeDamage(att, def, mv) {
  if (mv.class === 'status' || !mv.power) return { damage: 0, eff: 1 };
  const special = mv.class === 'special';
  let A = special ? att.stats['special-attack'] : att.stats.attack;
  let D = special ? def.stats['special-defense'] : def.stats.defense;
  A = Math.floor(A * stageMul(att.stages[special ? 'special-attack' : 'attack']));
  D = Math.floor(D * stageMul(def.stages[special ? 'special-defense' : 'defense']));
  if (!special && att.status === 'burn') A = Math.floor(A / 2);
  const L = att.level;
  let base = Math.floor(Math.floor(Math.floor(2 * L / 5 + 2) * mv.power * A / Math.max(1, D)) / 50) + 2;
  if (att.types.includes(mv.type)) base = Math.floor(base * 1.5);
  const eff = effectiveness(mv.type, def.types);
  base = Math.floor(base * eff);
  let dmg = Math.floor(base * (0.85 + rand() * 0.15));
  if (eff > 0 && dmg < 1) dmg = 1;
  return { damage: dmg, eff };
}

function effSpeed(m) {
  let s = m.stats.speed * stageMul(m.stages.speed);
  if (m.status === 'paralysis') s *= 0.5;
  return s;
}

// Immunities to status conditions (modern rules)
const STATUS_IMMUNE = {
  burn: ['fire'], freeze: ['ice'], paralysis: ['electric'], poison: ['poison', 'steel'],
};
const STATUS_TEXT = {
  burn: m => `${m.name} was burned!`,
  poison: m => `${m.name} was poisoned!`,
  paralysis: m => `${m.name} is paralyzed! It may be unable to move!`,
  sleep: m => `${m.name} fell asleep!`,
  freeze: m => `${m.name} was frozen solid!`,
};

function tryStatus(target, ailment, say) {
  if (!ailment || target.status || !STATUS_TEXT[ailment]) return false;
  if ((STATUS_IMMUNE[ailment] || []).some(t => target.types.includes(t))) return false;
  target.status = ailment;
  if (ailment === 'sleep') target.sleepTurns = 1 + Math.floor(rand() * 3);
  say(STATUS_TEXT[ailment](target), 'status');
  return true;
}

// Returns true if the mon cannot act this turn.
function statusBlocks(mon, say) {
  if (mon.status === 'sleep') {
    if (mon.sleepTurns <= 0) { mon.status = null; say(`${mon.name} woke up!`); return false; }
    mon.sleepTurns--; say(`${mon.name} is fast asleep.`); return true;
  }
  if (mon.status === 'freeze') {
    if (rand() < 0.2) { mon.status = null; say(`${mon.name} thawed out!`); return false; }
    say(`${mon.name} is frozen solid!`); return true;
  }
  if (mon.status === 'paralysis' && rand() < 0.25) { say(`${mon.name} is paralyzed! It can't move!`); return true; }
  return false;
}

function changeStage(mon, stat, delta, say) {
  const before = mon.stages[stat];
  const after = clamp(before + delta, -6, 6);
  const label = stat.replace('special-', 'special ');
  if (after === before) { say(`Nothing happened to ${mon.name}'s ${label}!`); return; }
  mon.stages[stat] = after;
  const sharp = Math.abs(delta) >= 2 ? ' sharply' : '';
  say(delta > 0 ? `${mon.name}'s ${label} rose${sharp}!` : `${mon.name}'s ${label} fell${sharp}!`, 'stat');
}

function applyEffects(att, def, eff, say, { damaged }) {
  // stat changes (status moves always apply; damaging moves roll statChance)
  if (eff.stats) {
    const chance = eff.statChance || 100;
    if (!damaged || rand() * 100 < chance) {
      for (const sc of eff.stats) {
        const target = eff.target === 'self' ? att : def;
        changeStage(target, sc.stat, sc.change, say);
      }
    }
  }
  if (eff.ailment && eff.target !== 'self') {
    const chance = eff.ailmentChance || 100;
    if (rand() * 100 < chance) tryStatus(def, eff.ailment, say);
    else if (!damaged) say('But it failed!');
  }
}

function resolveTurn(b) {
  const ev = [];
  const say = (text, kind = 'info') => ev.push({ kind, text });
  b.turn++;

  // 0. Poke Ball (wild battles only): catch chance rises as the target's HP falls
  const thrower = b.sides.findIndex(s => s.action.type === 'ball');
  if (thrower >= 0) {
    const target = activeOf(b.sides[1 - thrower]);
    const chance = Math.max(0.05, (3 * target.maxHp - 2 * target.hp) / (3 * target.maxHp)) * 0.6;
    say('You threw a Poke Ball!', 'info');
    if (rand() < chance) {
      say(`Gotcha! ${target.name} was caught!`, 'catch');
      b.caught = target; b.over = true; b.winner = thrower;
      b.sides.forEach(s => { s.action = null; });
      return ev;
    }
    say('Oh no, it broke out!');
    b.sides[thrower].action = { type: 'pass' };
  }

  // 1. Running (wild battles only)
  const runner = b.sides.findIndex(s => s.action.type === 'run');
  if (runner >= 0) {
    const me = activeOf(b.sides[runner]), foe = activeOf(b.sides[1 - runner]);
    const chance = Math.min(0.95, 0.5 + (effSpeed(me) - effSpeed(foe)) / 60);
    if (rand() < chance) {
      say('Got away safely!');
      b.over = true; b.winner = null; b.fled = true;
      b.sides.forEach(s => { s.action = null; });
      return ev;
    }
    say("Can't escape!");
    b.sides[runner].action = { type: 'pass' };
  }

  // 2. Switches happen first
  b.sides.forEach((s) => {
    if (s.action.type === 'switch') {
      s.active = s.action.index;
      const m = activeOf(s);
      b.participants.add(m.uid);
      say(`${s.name} sent out ${m.name}!`, 'switch');
    }
  });

  // 3. Moves, by priority then effective speed
  const moveActs = [];
  b.sides.forEach((s, i) => {
    if (s.action.type === 'move') {
      const mon = activeOf(s);
      const pri = MOVES[mon.moves[s.action.index].name].priority || 0;
      moveActs.push({ i, pri, spd: effSpeed(mon) + rand() * 0.01 });
    }
  });
  moveActs.sort((x, y) => (y.pri - x.pri) || (y.spd - x.spd));
  for (const { i } of moveActs) {
    const side = b.sides[i], foe = b.sides[1 - i];
    const att = activeOf(side), def = activeOf(foe);
    if (!alive(att)) continue;       // fainted earlier this turn
    if (!alive(def)) { say(`${att.name} has no target!`); continue; }
    const mv = att.moves[side.action.index];
    if (mv.pp <= 0) continue;
    mv.pp--;
    b.participants.add(att.uid);
    if (statusBlocks(att, say)) continue;
    say(`${att.name} used ${pretty(mv.name)}!`, 'move');
    const data = MOVES[mv.name];
    const eff = data.effect || { target: 'foe' };

    if (data.accuracy != null) {
      const acc = data.accuracy * stageMul(att.stages.accuracy) / stageMul(def.stages.evasion);
      if (rand() * 100 >= acc) { say('But it missed!'); continue; }
    }

    if (data.class === 'status' || !data.power) {
      if (eff.healing) {
        const amt = Math.floor(att.maxHp * eff.healing / 100);
        att.hp = Math.min(att.maxHp, att.hp + amt);
        say(`${att.name} regained health!`, 'heal');
      }
      if (eff.target === 'self' && !eff.stats) continue;
      applyEffects(att, def, eff, say, { damaged: false });
      continue;
    }

    // Damaging move: 1 hit, or several for multi-hit moves
    const hits = eff.hits ? eff.hits[0] + Math.floor(rand() * (eff.hits[1] - eff.hits[0] + 1)) : 1;
    let landed = 0, totalDealt = 0;
    for (let h = 0; h < hits && alive(def); h++) {
      const { damage, eff: mult } = computeDamage(att, def, data);
      if (mult === 0) { if (h === 0) say('It had no effect.'); break; }
      def.hp = Math.max(0, def.hp - damage);
      landed++; totalDealt += damage;
      if (h === 0) {
        if (mult > 1) say("It's super effective!");
        else if (mult < 1) say("It's not very effective...");
      }
      say(`${def.name} took ${damage} damage.`, 'damage');
      if (!alive(def)) say(`${def.name} fainted!`, 'faint');
    }
    if (hits > 1 && landed) say(`Hit ${landed} time(s)!`);
    if (landed && eff.drain && totalDealt) {
      const amt = Math.floor(totalDealt * eff.drain / 100);
      att.hp = Math.min(att.maxHp, att.hp + amt);
      say(`${att.name} drained health!`, 'heal');
    }
    if (landed && alive(def) && eff.stats) applyEffects(att, def, eff, say, { damaged: true });
    if (landed && alive(def) && eff.ailment) applyEffects(att, def, { ...eff, stats: undefined }, say, { damaged: true });
  }

  // 4. Residual damage from burn and poison (active mons only)
  b.sides.forEach((s) => {
    const m = activeOf(s);
    if (!alive(m)) return;
    if (m.status === 'burn') { m.hp = Math.max(0, m.hp - Math.max(1, Math.floor(m.maxHp / 16))); say(`${m.name} is hurt by its burn!`, 'damage'); }
    if (m.status === 'poison') { m.hp = Math.max(0, m.hp - Math.max(1, Math.floor(m.maxHp / 8))); say(`${m.name} is hurt by poison!`, 'damage'); }
    if (!alive(m)) say(`${m.name} fainted!`, 'faint');
  });

  // 5. Battle over, or fainted actives need switching
  b.sides.forEach(s => { s.action = null; });
  const deadSides = b.sides.map((s, i) => i).filter(i => !hasAlive(b.sides[i].party));
  if (deadSides.length) {
    b.over = true;
    b.winner = deadSides.length === 2 ? null : 1 - deadSides[0];
    ev.push(...rewards(b));
    return ev;
  }
  b.sides.forEach((s) => {
    if (!alive(activeOf(s)) && s.ai) {
      s.active = firstAlive(s.party);
      say(`${s.name} sent out ${activeOf(s).name}!`, 'switch');
      b.participants.add(activeOf(s).uid);
    }
  });
  return ev;
}

function rewards(b) {
  const out = [];
  if (b.winner === null || b.fled) return out;
  const win = b.sides[b.winner];
  if (!win.ai) {
    const foe = b.sides[1 - b.winner];
    if (foe.ai && b.wildLevel) {
      const foeMon = foe.party[0];
      const gain = Math.floor(baseTotal(foeMon.speciesId) * b.wildLevel / 7);
      const parts = win.party.filter(m => b.participants.has(m.uid));
      const share = Math.max(1, Math.floor(gain / Math.max(1, parts.length)));
      for (const m of parts) {
        for (const e of giveXp(m, share)) out.push(e);
        out.push({ kind: 'xp', text: `${m.name} gained ${share} XP.` });
      }
    }
  }
  return out;
}

// Serializable view for clients
function viewOf(b) {
  return {
    id: b.id, kind: b.kind, turn: b.turn, over: b.over, winner: b.winner, fled: !!b.fled,
    sides: b.sides.map(s => ({
      name: s.name, playerId: s.playerId, active: s.active,
      party: s.party.map(m => ({
        uid: m.uid, speciesId: m.speciesId, name: m.name, level: m.level, hp: m.hp, maxHp: m.maxHp,
        moves: m.moves.map(mv => ({ ...mv, type: MOVES[mv.name].type, cls: MOVES[mv.name].class })),
        types: m.types, status: m.status, stages: m.stages,
      })),
    })),
  };
}

module.exports = {
  pretty, SPECIES, MOVES, makeMon, createBattle, submit, viewOf, healParty, setRng, setChartRules,
  giveXp, hasAlive, alive, activeOf, computeDamage, effectiveness, stageMul,
};
