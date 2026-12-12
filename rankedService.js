// Orquesta el Ranking: cola de emparejamiento, partidas en curso y entrega de puntos.
// No sabe de WebSockets concretos: server.js le pasa cómo enviar mensajes y cómo crear la sala.
const crypto = require('crypto');
const R = require('./ranked');

const TICK_MS = 1000;
const PING_EVERY_MS = 5000;
const REPAIR_EVERY_MS = 60_000;

/**
 * opts: {
 *   store            guarda los puntos (FirebaseStore o MemoryStore); si es null el Ranking no está disponible
 *   send(ws, obj)    envía un mensaje a un jugador
 *   makeRoom(host, guest)  crea la sala de la pareja; devuelve el código
 *   ping(ws)         mide la latencia (opcional)
 *   rtt(ws)          última latencia medida en ms (opcional)
 *   now()            reloj (para pruebas)
 *   log(...)         registro
 * }
 */
function createRankedService(opts) {
  const { store, send, makeRoom } = opts;
  const now = opts.now || Date.now;
  const log = opts.log || (() => {});
  const waiting = new Map();  // ws -> entrada de la cola
  const active = new Map();   // id -> { match, sockets: {a, b} }
  const busyUids = new Set(); // cuentas buscando o jugando: una sola partida a la vez
  const history = new R.PairHistory();
  let lastRepair = 0;

  const available = () => !!store;

  async function find(ws, token) {
    if (!store) return send(ws, { t: 'error', msg: 'El Ranking no está disponible por ahora.' });
    if (ws.rankedBusy) return;
    ws.rankedBusy = true; // evita dos "find" a la vez mientras se verifica la cuenta
    let profile;
    try {
      const uid = await store.verifyToken(token);
      profile = await store.profile(uid);
    } catch (e) {
      ws.rankedBusy = false;
      return send(ws, { t: 'error', msg: 'No se pudo verificar tu cuenta. Inténtalo de nuevo.' });
    }
    ws.rankedBusy = false;
    if (ws.closedByClient) return;
    if (!profile) return send(ws, { t: 'error', msg: 'Tu cuenta todavía no está registrada. Espera unos segundos e inténtalo de nuevo.' });
    if (busyUids.has(profile.uid)) return send(ws, { t: 'error', msg: 'Ya tienes una búsqueda o partida de Ranking abierta.' });
    busyUids.add(profile.uid);
    waiting.set(ws, { id: ws, uid: profile.uid, code: profile.code, name: profile.name, points: profile.points, joinedAt: now(), rtt: 0, pingedAt: 0 });
    send(ws, { t: 'searching' });
    pair();
  }

  function dequeue(ws) {
    const e = waiting.get(ws);
    if (!e) return false;
    waiting.delete(ws);
    busyUids.delete(e.uid);
    return true;
  }

  function pair() {
    const t = now();
    for (const e of waiting.values()) if (opts.rtt) e.rtt = opts.rtt(e.id) || 0;
    for (const [x, y] of R.findPairs([...waiting.values()], t, history)) {
      waiting.delete(x.id); waiting.delete(y.id); // siguen en busyUids hasta que termine la partida
      history.record(x.code, y.code, t);
      const id = `${t.toString(36).padStart(9, '0')}-${crypto.randomBytes(4).toString('hex')}`; // ordenable por fecha
      const match = new R.RankedMatch(id, { uid: x.uid, code: x.code, name: x.name, points: x.points }, { uid: y.uid, code: y.code, name: y.name, points: y.points }, t);
      active.set(id, { match, sockets: { a: x.id, b: y.id } });
      x.id.rankedMatch = { id, side: 'a' }; y.id.rankedMatch = { id, side: 'b' };
      makeRoom(x.id, y.id);
      const view = (e) => ({ name: e.name, points: e.points, rank: R.rankOf(e.points).label });
      send(x.id, { t: 'matched', role: 'host', ranked: true, opponent: view(y) });
      send(y.id, { t: 'matched', role: 'guest', ranked: true, opponent: view(x) });
    }
  }

  function entry(ws) {
    const info = ws.rankedMatch;
    const a = info && active.get(info.id);
    return a ? { a, side: info.side } : null;
  }

  function began(ws) { const e = entry(ws); if (e) e.a.match.began(); }
  function result(ws, w) {
    const e = entry(ws);
    if (!e) return;
    const claim = w === 'me' ? 'win' : w === 'them' ? 'loss' : w === 'draw' ? 'draw' : null;
    if (claim) conclude(e.a, e.a.match.report(e.side, claim, now()));
  }
  function ack(ws) { const e = entry(ws); if (e) e.a.match.ack(e.side); }
  function forfeit(ws) { const e = entry(ws); if (e) conclude(e.a, e.a.match.forfeit(e.side, now())); }

  /** Se cerró la conexión de alguien: si estaba en la cola sale; si estaba en una partida cuenta como caída. */
  function closed(ws) {
    ws.closedByClient = true;
    dequeue(ws);
    const e = entry(ws);
    if (e) conclude(e.a, e.a.match.drop(e.side, now()));
  }

  function tick() {
    const t = now();
    for (const e of waiting.values()) {
      if (opts.ping && t - e.pingedAt >= PING_EVERY_MS) { e.pingedAt = t; opts.ping(e.id); }
    }
    if (waiting.size > 1) pair();
    for (const a of [...active.values()]) conclude(a, a.match.tick(t));
    if (store && t - lastRepair >= REPAIR_EVERY_MS) { lastRepair = t; repair().catch((e) => log('repair', e.message)); }
  }

  /** Una partida terminó (o se canceló): entrega puntos si toca y avisa a los jugadores. */
  function conclude(a, outcome) {
    if (!outcome) return;
    active.delete(a.match.id);
    busyUids.delete(a.match.a.uid); busyUids.delete(a.match.b.uid);
    for (const ws of [a.sockets.a, a.sockets.b]) if (ws) ws.rankedMatch = null;
    if (outcome.kind === 'cancelled') return;
    settle(a, outcome).catch((e) => log('settle', e.message));
  }

  function notify(a, side, payload) {
    const ws = a.sockets[side];
    if (ws) send(ws, { t: 'rankedResult', ...payload });
  }

  async function settle(a, outcome) {
    const m = a.match;
    const base = { match: m.id, a: m.a.code, b: m.b.code, at: now() };
    if (outcome.kind === 'review' || outcome.kind === 'void') {
      try { await store.recordMatch(m.id, { ...base, status: outcome.kind, reason: outcome.reason, applied: true }); } catch (e) { log('record', e.message); }
      for (const side of ['a', 'b']) notify(a, side, { outcome: outcome.kind, delta: 0, points: side === 'a' ? m.a.points : m.b.points });
      return;
    }
    const data = { ...base, status: 'settled', names: { a: m.a.name, b: m.b.name }, result: outcome.result, deltas: { a: outcome.deltaA, b: outcome.deltaB }, reasons: { a: outcome.reasonA, b: outcome.reasonB }, applied: false };
    let created;
    try {
      created = await store.recordMatch(m.id, data);
    } catch (e) {
      // Sin poder dejar constancia no se toca ningún punto: la partida se anula por error del servidor
      log('record', e.message);
      for (const side of ['a', 'b']) notify(a, side, { outcome: 'void', delta: 0, points: side === 'a' ? m.a.points : m.b.points });
      return;
    }
    if (!created) return; // ya se había contado: una partida cuenta una sola vez
    await applyBoth(m.id, data, (side, points) => notify(a, side, { outcome: outcome[side === 'a' ? 'reasonA' : 'reasonB'], delta: outcome[side === 'a' ? 'deltaA' : 'deltaB'], points }));
  }

  /** Suma los puntos a los dos jugadores (sin repetir si se reintenta) y marca la partida como aplicada. */
  async function applyBoth(id, data, onPoints) {
    const players = { a: data.a, b: data.b };
    for (const side of ['a', 'b']) {
      const points = await store.applyPoints(players[side], (data.names && data.names[side]) || undefined, id, data.deltas[side]);
      if (onPoints) onPoints(side, points);
    }
    await store.markApplied(id);
  }

  /** Si el servidor se cayó entre registrar una partida y entregar los puntos, se termina de entregar. */
  async function repair() {
    for (const m of await store.unapplied()) {
      log('reparando partida', m.id);
      await applyBoth(m.id, m);
    }
  }

  return { available, find, dequeue, began, result, ack, forfeit, closed, tick, repair, _waiting: waiting, _active: active, _history: history, TICK_MS };
}

module.exports = { createRankedService, TICK_MS };
