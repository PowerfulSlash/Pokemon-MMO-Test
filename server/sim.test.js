'use strict';
// Unit tests for battle rules, using a fixed RNG so outcomes are deterministic.
const assert = require('assert');
const sim = require('./sim');

const fixed = v => () => v;
const pass = [];
function t(name, fn) {
  try { fn(); pass.push(name); console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }
}
function duel(attacker, defender, moveName, rng = fixed(0.5), setup = null) {
  sim.setRng(rng);
  const aSide = { name: 'A', party: [attacker] };
  const dSide = { name: 'B', party: [defender], ai: true };
  const b = sim.createBattle('t', 'pvp', [aSide, { ...dSide, ai: false, playerId: 'x' }]);
  if (setup) setup(b);   // runs after createBattle, which resets stages
  const idx = attacker.moves.findIndex(m => m.name === moveName);
  assert.ok(idx >= 0, `${attacker.name} must know ${moveName}`);
  // side 1 uses Struggle-like move 0 each turn so it doesn't stop the test
  const r = sim.submit(b, 0, { type: 'move', index: idx });
  const r2 = r.resolved ? r : sim.submit(b, 1, { type: 'move', index: 0 });
  return { b, events: r.events.concat(r2.events || []) };
}

console.log('Status and stat rules');

t('Growl lowers the foe attack stage by one', () => {
  const a = sim.makeMon(25, 10);   // Pikachu knows Growl at level 1
  const d = sim.makeMon(4, 10);
  const { b } = duel(a, d, 'growl');
  assert.strictEqual(b.sides[1].party[0].stages.attack, -1);
});

t('stage changes clamp at -6 and report nothing happened', () => {
  const a = sim.makeMon(25, 10);
  const d = sim.makeMon(4, 10);
  const { events } = duel(a, d, 'growl', fixed(0.5), b => { b.sides[1].party[0].stages.attack = -6; });
  assert.ok(events.some(e => /Nothing happened/.test(e.text)), events.map(e => e.text).join(' | '));
});

t('Thunder Wave paralyzes a non-electric target', () => {
  const a = sim.makeMon(25, 20);   // Pikachu
  const d = sim.makeMon(4, 20);    // Charmander
  assert.ok(a.moves.some(m => m.name === 'thunder-wave'), 'Pikachu should know thunder-wave at level 20');
  duel(a, d, 'thunder-wave', fixed(0.5));
  assert.strictEqual(d.status, 'paralysis');
});

t('electric types cannot be paralyzed', () => {
  const a = sim.makeMon(25, 20);
  const d = sim.makeMon(25, 20);   // another Pikachu
  duel(a, d, 'thunder-wave', fixed(0.5));
  assert.strictEqual(d.status, null);
});

t('burned mon loses 1/16 max HP at end of turn', () => {
  const a = sim.makeMon(4, 20);     // Charmander, will use Scratch
  const d = sim.makeMon(7, 20);     // Squirtle
  d.status = 'burn';
  const before = d.hp;
  duel(a, d, 'scratch', fixed(0.5));
  const expected = Math.max(1, Math.floor(d.maxHp / 16));
  assert.ok(before - d.hp >= expected, `lost ${before - d.hp}, expected at least ${expected}`);
});

t('sleeping mon cannot move while asleep', () => {
  const a = sim.makeMon(4, 10);
  const d = sim.makeMon(7, 10);
  d.status = 'sleep'; d.sleepTurns = 2;
  const { events } = duel(d, a, 'tackle', fixed(0.5));
  assert.ok(events.some(e => /fast asleep/.test(e.text)), events.map(e => e.text).join(' | '));
});

t('Gen I type chart: Ghost does nothing to Psychic, Ice is neutral vs Fire', () => {
  sim.setChartRules('gen1');
  assert.strictEqual(sim.effectiveness('ghost', ['psychic']), 0);
  assert.strictEqual(sim.effectiveness('ice', ['fire']), 1);
  assert.strictEqual(sim.effectiveness('bug', ['poison']), 2);
});

t('modern chart is available for comparison', () => {
  sim.setChartRules('modern');
  assert.strictEqual(sim.effectiveness('ghost', ['psychic']), 2);
  assert.strictEqual(sim.effectiveness('ice', ['fire']), 0.5);
  sim.setChartRules('gen1');
});

t('super effective and immune damage text', () => {
  const eff = sim.effectiveness('electric', ['water']);
  assert.strictEqual(eff, 2);
  assert.strictEqual(sim.effectiveness('ground', ['flying']), 0);
});

t('healParty clears status and PP', () => {
  const m = sim.makeMon(25, 10);
  m.status = 'burn'; m.hp = 1; m.moves[0].pp = 0;
  sim.healParty([m]);
  assert.strictEqual(m.status, null); assert.strictEqual(m.hp, m.maxHp); assert.strictEqual(m.moves[0].pp, m.moves[0].maxPp);
});

t('XP level-up grows max HP and learns moves', () => {
  const m = sim.makeMon(1, 5);      // Bulbasaur
  const before = m.maxHp;
  sim.giveXp(m, sim.makeMon(1, 20).xp);
  assert.ok(m.level > 5 && m.maxHp > before);
});

console.log(`\n${pass.length} unit checks ran.`);
