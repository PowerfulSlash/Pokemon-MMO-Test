# PokéMMO-style prototype

A small multiplayer Pokémon game: accounts, a shared overworld, wild battles, player-vs-player battles, catching, and trading. Gen 1 species (1–151) with Pokémon Mystery Dungeon sprites.

Fan project, non-commercial. Pokémon is © Nintendo, Creatures Inc., and GAME FREAK inc. Not affiliated with them. Sprites: PMD SpriteCollab, CC BY-NC 4.0 (see `CREDITS.md` and `LICENSE-SpriteCollab-CC-BY-NC-4.0.md`). **Keep it non-commercial.**

## Run it

```bash
cd server
npm install
npm run dev      # DEV=1: enables test commands (give Pokémon, set balls, warp, heal)
# open http://localhost:3000
```

Production: `npm start` (no dev commands).

## Test it

```bash
cd server && npm test
```

The end-to-end part starts a real server and drives two WebSocket clients through: registration and login, starter choice, movement sync, walls, a PvP battle to completion, a trade, a wild encounter ending in a catch, and a restart with data kept.

## Controls

- Move: arrow keys or WASD.
- Battle: click Fight move, Throw Poke Ball, Run (wild only), or Switch.
- Trade or battle with a trainer within 4 tiles (the buttons in the sidebar).
- Heal: walk onto the red Center tile in Pallet Village.
- Wild Pokémon live in tall grass on Route 1 (east edge of the village).

## What's in the prototype

- Accounts: scrypt password hashing, token login. Storage is Postgres when `DATABASE_URL` is set (survives free-host restarts), otherwise a local JSON file.
- Server-authoritative movement, tile collisions, warps, wild encounters in tall grass.
- Battles: real stat formulas, Gen I type chart (with the four Gen I matchups), STAB, accuracy and evasion stages, priority, speed order, PP, switching, fainting, XP and level-ups with move learning, Poké Ball catching, running.
- Status moves: stat stages (-6 to +6) from moves like Growl, Swords Dance and Leer. Ailments: burn, poison, paralysis, sleep, freeze, with residual damage and move-blocking. Drain, healing (Recover), and multi-hit moves (Fury Attack) work.
- PvP battles that stay in sync between two players, and forfeit on disconnect.
- Trades: both sides offer a Pokémon, both confirm, the swap is validated and atomic.
- Whiteout: if your party faints, it's healed and you return to spawn.

## Known gaps

- Status immunities (e.g. Electric can't be paralyzed) use modern rules. Gen I had different typed-immunity rules.
- Gen I special stat is one stat; here it's split into Special Attack and Special Defense (modern rule).
- Wild AI picks random moves. No trainer AI, trainers, gyms or NPCs.
- Only confusion, flinch, recharge, and some move effects are not implemented. Moves with unsupported effects behave as plain damage or as stat/status moves only.
- IVs fixed at 15, no EVs, no held items, abilities, or natures.
- Moves are Gen I level-up learnsets only (no TMs, egg moves, or evolution).
- No evolution, no storage box (party capped at 6; catches are refused when full).
- Only Pallet Village and Route 1 exist. Maps are hand-drawn in `server/world.js`.
- No chat. Trades need 2+ Pokémon per side (so you always keep one).
- Hosting: deploy with `render.yaml` and set `DATABASE_URL` to a free Postgres (Neon or Supabase). Without it, accounts reset on redeploy.

## Testing

`npm test` runs unit checks for battle rules (`sim.test.js`), then the end-to-end suite (`test.js`). Set `TEST_DATABASE_URL` to run the end-to-end suite against Postgres.

## Layout

```
public/         client (index.html, app.js, style.css, sprites/, sprite-meta.js)
server/
  server.js     HTTP static + WebSocket game server
  sim.js        battle and creature logic (pure, tested)
  world.js      maps and tiles
  store.js      accounts and persistence
  sim.test.js   unit checks for battle rules
  test.js       end-to-end test
  data/gamedata.json   Gen 1 species, stats, moves, type chart (from PokeAPI)
render.yaml     one-click Render deploy blueprint
```
