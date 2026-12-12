// Dónde se guardan los puntos del Ranking. Solo este servidor escribe en la clasificación (las reglas de Firebase
// impiden que lo haga cualquier jugador), así que un punto solo existe si el servidor validó el resultado.
const { applyDelta } = require('./ranked');

const KEEP_RECENT = 30; // partidas recientes que se recuerdan por jugador, para no contar dos veces la misma

/** Cálculo del nuevo estado de un jugador (lo usan Firebase y la prueba en memoria, para que hagan lo mismo). */
function nextPlayerState(cur, name, matchId, delta) {
  const s = cur && typeof cur === 'object' ? { ...cur } : {};
  const recent = { ...(s.recent || {}) };
  if (recent[matchId] !== undefined) return s; // esta partida ya se contó
  s.name = String(name || s.name || 'Jugador').slice(0, 30);
  s.points = applyDelta(Number(s.points) || 0, delta);
  s.games = (s.games || 0) + 1;
  if (delta > 0) s.wins = (s.wins || 0) + 1;
  recent[matchId] = delta;
  const ids = Object.keys(recent).sort();
  while (ids.length > KEEP_RECENT) delete recent[ids.shift()];
  s.recent = recent;
  return s;
}

/** Todo en memoria: para las pruebas. */
class MemoryStore {
  constructor() { this.players = new Map(); this.matches = new Map(); this.tokens = new Map(); this.profiles = new Map(); this.failNext = 0; }
  addAccount(token, uid, code, name, points = 0) {
    this.tokens.set(token, uid);
    this.profiles.set(uid, { code, name });
    if (points) this.players.set(code, { name, points });
  }
  maybeFail() { if (this.failNext > 0) { this.failNext--; throw new Error('Firebase no responde'); } }
  async verifyToken(token) { const uid = this.tokens.get(token); if (!uid) throw new Error('token inválido'); return uid; }
  async profile(uid) {
    const p = this.profiles.get(uid);
    if (!p) return null;
    return { uid, code: p.code, name: p.name, points: (this.players.get(p.code) || {}).points || 0 };
  }
  async recordMatch(id, data) { this.maybeFail(); if (this.matches.has(id)) return false; this.matches.set(id, { ...data }); return true; }
  async applyPoints(code, name, matchId, delta) {
    this.maybeFail();
    const next = nextPlayerState(this.players.get(code), name, matchId, delta);
    this.players.set(code, next);
    return next.points;
  }
  async markApplied(id) { const m = this.matches.get(id); if (m) m.applied = true; }
  async unapplied() { return [...this.matches].filter(([, m]) => m.applied === false && m.deltas).map(([id, m]) => ({ id, ...m })); }
}

/** Firebase Realtime Database con el SDK de administración (se salta las reglas, por eso solo vive en el servidor). */
class FirebaseStore {
  constructor(admin) { this.admin = admin; this.db = admin.database(); }

  static fromEnv() {
    const json = process.env.FIREBASE_SERVICE_ACCOUNT;
    const url = process.env.FIREBASE_DATABASE_URL;
    if (!json || !url) return null;
    const admin = require('firebase-admin');
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(json)), databaseURL: url });
    return new FirebaseStore(admin);
  }

  async verifyToken(token) { return (await this.admin.auth().verifyIdToken(String(token || ''))).uid; }

  async profile(uid) {
    const code = (await this.db.ref(`uids/${uid}`).get()).val();
    if (!code) return null;
    const [name, rank] = await Promise.all([this.db.ref(`users/${code}/name`).get(), this.db.ref(`ranking/${code}/points`).get()]);
    return { uid, code, name: name.val() || 'Jugador', points: Number(rank.val()) || 0 };
  }

  /** Crea el registro de la partida una sola vez. Devuelve false si ya existía (entonces no se vuelve a contar). */
  async recordMatch(id, data) {
    const r = await this.db.ref(`rankedMatches/${id}`).transaction((cur) => (cur === null ? data : undefined));
    return r.committed;
  }

  async applyPoints(code, name, matchId, delta) {
    const r = await this.db.ref(`ranking/${code}`).transaction((cur) => nextPlayerState(cur, name, matchId, delta));
    return Number((r.snapshot.val() || {}).points) || 0;
  }

  async markApplied(id) { await this.db.ref(`rankedMatches/${id}/applied`).set(true); }

  async unapplied() {
    const s = await this.db.ref('rankedMatches').orderByChild('applied').equalTo(false).limitToFirst(50).get();
    const out = [];
    s.forEach((c) => { const v = c.val(); if (v && v.deltas) out.push({ id: c.key, ...v }); });
    return out;
  }
}

module.exports = { MemoryStore, FirebaseStore, nextPlayerState };
