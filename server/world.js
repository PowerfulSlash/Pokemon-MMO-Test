'use strict';
// Hand-built maps. Tile codes: 0 grass, 1 wall, 2 tall grass (wild encounters),
// 3 path, 4 water, 5 building, 6 Pokemon Center (heals), 7 flowers (walkable).
const T = { GRASS: 0, WALL: 1, TALL: 2, PATH: 3, WATER: 4, BUILDING: 5, CENTER: 6, FLOWER: 7 };
const WALKABLE = new Set([T.GRASS, T.TALL, T.PATH, T.CENTER, T.FLOWER]);
const ENCOUNTERS = [16, 19, 10, 13, 21, 25, 29, 32, 41, 43, 69, 96, 100, 129];

function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}
function fillRect(t, x, y, w, h, v) {
  for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) t[j][i] = v;
}

function buildTown() {
  const W = 30, H = 20;
  const t = Array.from({ length: H }, () => Array(W).fill(T.GRASS));
  fillRect(t, 0, 0, W, 1, T.WALL); fillRect(t, 0, H - 1, W, 1, T.WALL);
  fillRect(t, 0, 0, 1, H, T.WALL); fillRect(t, W - 1, 0, 1, H, T.WALL);
  // town path (cross) and east-edge exits to Route 1
  fillRect(t, 1, 9, W - 2, 2, T.PATH);
  fillRect(t, W - 1, 9, 1, 2, T.PATH);
  fillRect(t, 14, 1, 2, H - 2, T.PATH);
  // Pokemon Center (building rows 3-5, healing mat in front on row 6)
  fillRect(t, 12, 3, 5, 3, T.BUILDING);
  fillRect(t, 13, 6, 3, 1, T.CENTER);
  // houses
  fillRect(t, 3, 3, 4, 3, T.BUILDING);
  fillRect(t, 22, 3, 4, 3, T.BUILDING);
  fillRect(t, 3, 13, 4, 3, T.BUILDING);
  fillRect(t, 22, 13, 4, 3, T.BUILDING);
  // pond
  fillRect(t, 24, 14, 3, 2, T.WATER);
  // flowers
  const r = lcg(7);
  for (let k = 0; k < 30; k++) {
    const x = 1 + Math.floor(r() * (W - 2)), y = 1 + Math.floor(r() * (H - 2));
    if (t[y][x] === T.GRASS) t[y][x] = T.FLOWER;
  }
  return {
    id: 'town', name: 'Pallet Village', w: W, h: H, tiles: t,
    warps: [
      { x: W - 1, y: 9, to: 'route1', tx: 1, ty: 9 },
      { x: W - 1, y: 10, to: 'route1', tx: 1, ty: 10 },
    ],
    spawn: { x: 6, y: 9 },
    encounters: null,
    buildings: [
      { x: 3, y: 3, w: 4, h: 3, kind: 'house', roof: 'red' },
      { x: 22, y: 3, w: 4, h: 3, kind: 'house', roof: 'blue' },
      { x: 3, y: 13, w: 4, h: 3, kind: 'house', roof: 'green' },
      { x: 22, y: 13, w: 4, h: 3, kind: 'house', roof: 'red' },
      { x: 12, y: 3, w: 5, h: 3, kind: 'center' },
    ],
  };
}

function buildRoute1() {
  const W = 30, H = 20;
  const t = Array.from({ length: H }, () => Array(W).fill(T.GRASS));
  fillRect(t, 0, 0, W, 1, T.WALL); fillRect(t, 0, H - 1, W, 1, T.WALL);
  fillRect(t, 0, 0, 1, 9, T.WALL); fillRect(t, 0, 11, 1, H - 11, T.WALL);
  fillRect(t, W - 1, 0, 1, H, T.WALL);
  fillRect(t, 1, 9, W - 2, 2, T.PATH);
  // tall grass patches
  const r = lcg(42);
  for (let k = 0; k < 14; k++) {
    const px = 3 + Math.floor(r() * (W - 8)), py = 2 + Math.floor(r() * (H - 6));
    const pw = 3 + Math.floor(r() * 3), ph = 2 + Math.floor(r() * 3);
    for (let j = py; j < py + ph && j < H - 1; j++) for (let i = px; i < px + pw && i < W - 1; i++) {
      if (t[j][i] === T.GRASS) t[j][i] = T.TALL;
    }
  }
  // a little pond and trees
  fillRect(t, 20, 3, 3, 2, T.WATER);
  for (let k = 0; k < 10; k++) {
    const x = 2 + Math.floor(r() * (W - 4)), y = 2 + Math.floor(r() * (H - 4));
    if (t[y][x] === T.GRASS && !(y >= 8 && y <= 11)) t[y][x] = T.WALL;
  }
  return {
    id: 'route1', name: 'Route 1', w: W, h: H, tiles: t,
    warps: [
      { x: 0, y: 9, to: 'town', tx: W - 2, ty: 9 },
      { x: 0, y: 10, to: 'town', tx: W - 2, ty: 10 },
    ],
    spawn: { x: 2, y: 9 },
    encounters: ENCOUNTERS, encounterRate: 0.12,
    buildings: [],
  };
}

const MAPS = { town: buildTown(), route1: buildRoute1() };

function tileAt(mapId, x, y) {
  const m = MAPS[mapId];
  if (!m || x < 0 || y < 0 || x >= m.w || y >= m.h) return T.WALL;
  return m.tiles[y][x];
}
function warpAt(mapId, x, y) {
  return MAPS[mapId].warps.find(w => w.x === x && w.y === y) || null;
}

// Client-facing snapshot (no encounter table internals besides a flag)
function mapView(mapId) {
  const m = MAPS[mapId];
  return { id: m.id, name: m.name, w: m.w, h: m.h, tiles: m.tiles, hasEncounters: !!m.encounters, buildings: m.buildings };
}

module.exports = { T, WALKABLE, MAPS, tileAt, warpAt, mapView, ENCOUNTERS };
