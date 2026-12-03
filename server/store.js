'use strict';
// Accounts + persistence.
// - If DATABASE_URL is set, users live in Postgres (survives free-host restarts).
// - Otherwise a JSON file is used (local dev).
// Reads come from an in-memory cache; writes are queued and flushed in the background.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'state.json');
const DATABASE_URL = process.env.DATABASE_URL || '';

const db = { users: {} };     // cache keyed by lowercase name
const dirty = new Set();      // keys needing a write
let pool = null;
let timer = null;
let flushing = Promise.resolve();

async function init() {
  if (DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: DATABASE_URL,
      ssl: process.env.DATABASE_SSL === 'false' ? false : (/localhost|127\.0\.0\.1/.test(DATABASE_URL) ? false : { rejectUnauthorized: false }),
    });
    await pool.query(`CREATE TABLE IF NOT EXISTS users (
      name_key TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
      salt TEXT NOT NULL, hash TEXT NOT NULL, token TEXT UNIQUE NOT NULL,
      party JSONB NOT NULL DEFAULT '[]', balls INT NOT NULL DEFAULT 5,
      map_id TEXT NOT NULL DEFAULT 'town', x INT NOT NULL DEFAULT 6, y INT NOT NULL DEFAULT 9,
      dir TEXT NOT NULL DEFAULT 'down')`);
    const { rows } = await pool.query('SELECT * FROM users');
    for (const r of rows) {
      db.users[r.name_key] = {
        id: r.id, name: r.name, salt: r.salt, hash: r.hash, token: r.token,
        party: r.party, balls: r.balls, mapId: r.map_id, x: r.x, y: r.y, dir: r.dir,
      };
    }
    return `postgres (${rows.length} accounts)`;
  }
  try { Object.assign(db.users, JSON.parse(fs.readFileSync(FILE, 'utf8')).users || {}); } catch (e) { /* first run */ }
  return `json file ${FILE} (${Object.keys(db.users).length} accounts)`;
}

async function writeDirty() {
  if (!dirty.size) return;
  const keys = [...dirty];
  dirty.clear();
  if (pool) {
    for (const k of keys) {
      const u = db.users[k];
      if (!u) continue;
      await pool.query(`INSERT INTO users (name_key,id,name,salt,hash,token,party,balls,map_id,x,y,dir)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
        ON CONFLICT (name_key) DO UPDATE SET name=EXCLUDED.name, hash=EXCLUDED.hash, token=EXCLUDED.token,
          party=EXCLUDED.party, balls=EXCLUDED.balls, map_id=EXCLUDED.map_id, x=EXCLUDED.x, y=EXCLUDED.y, dir=EXCLUDED.dir`,
        [k, u.id, u.name, u.salt, u.hash, u.token, JSON.stringify(u.party), u.balls, u.mapId, u.x, u.y, u.dir]);
    }
  } else {
    const tmp = FILE + '.tmp';
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, FILE);
  }
}

// Queue a flush; runs after the current one finishes so writes never overlap.
function flushNow() {
  flushing = flushing.then(writeDirty).catch(err => console.error('save failed:', err.message));
  return flushing;
}
function saveSoon(key) {
  if (key) dirty.add(key);
  else for (const k of Object.keys(db.users)) dirty.add(k);
  if (!timer) timer = setTimeout(() => { timer = null; flushNow(); }, 500);
}
function saveNow() { if (timer) { clearTimeout(timer); timer = null; } return flushNow(); }

const hash = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');
const key = name => name.toLowerCase();

function createUser(name, password) {
  if (db.users[key(name)]) throw new Error('That name is taken.');
  const salt = crypto.randomBytes(16).toString('hex');
  const user = {
    id: crypto.randomUUID(), name, salt, hash: hash(password, salt),
    token: crypto.randomBytes(24).toString('hex'),
    party: [], balls: 5, mapId: 'town', x: 6, y: 9, dir: 'down',
  };
  db.users[key(name)] = user;
  saveSoon(key(name));
  return user;
}

function verify(name, password) {
  const u = db.users[key(name)];
  if (!u) return null;
  const a = Buffer.from(hash(password, u.salt), 'hex');
  const b = Buffer.from(u.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? u : null;
}

function byToken(token) {
  if (!token) return null;
  return Object.values(db.users).find(u => u.token === token) || null;
}

function rotateToken(user) {
  user.token = crypto.randomBytes(24).toString('hex');
  saveSoon(key(user.name));
  return user.token;
}

// Mark a user as changed (call after any change to their party, position, etc.)
function touch(user) { saveSoon(key(user.name)); }

module.exports = { init, createUser, verify, byToken, rotateToken, touch, saveSoon, saveNow, db };
