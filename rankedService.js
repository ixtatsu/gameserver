// Orquesta el Ranking: cola de emparejamiento, partidas en curso y entrega de puntos.
// No sabe de WebSockets concretos: server.js le pasa cómo enviar mensajes y cómo crear la sala.
const crypto = require('crypto');
const R = require('./ranked');
const { RULES_VERSION } = require('./rankedRewards');
const { AccountQuota101 } = require('./protocol101');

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
  const settling = new Set(); // prevent periodic repair from racing the live settlement
  const pending = new Map(); // match id -> two uids remain busy until a persisted result is applied
  const operations = new Set();
  const searchQuota = opts.searchQuota || new AccountQuota101({ now });
  let repairTask = null;
  let lastRepair = 0;
  let repairHealthy = false;
  let lastRepairSucceeded = 0;
  let lastRepairFailed = 0;
  let accepting = true;

  const available = () => !!store;

  async function find(ws, token, appCheckToken) {
    if (!store) return send(ws, { t: 'error', msg: 'El Ranking no está disponible por ahora.' });
    if (!accepting) return send(ws, { t: 'error', msg: 'El servidor está en mantenimiento. Vuelve en unos momentos.' });
    if (ws.rankedBusy) return;
    const generation = ws.searchGeneration101 = (ws.searchGeneration101 || 0) + 1;
    const current = () => ws.searchGeneration101 === generation && !ws.closedByClient && accepting;
    ws.rankedBusy = true; // evita dos "find" a la vez mientras se verifica la cuenta
    let profile;
    try {
      if (opts.verifyAppCheck) await opts.verifyAppCheck(appCheckToken);
      if (!current()) return;
      const uid = await store.verifyToken(token);
      if (!current()) return;
      if (!searchQuota.take(uid)) {
        send(ws, {t:'error', code:'rate', msg:'Has realizado muchas búsquedas. Espera un momento.'});
        return;
      }
      await repair(); // replay persisted incomplete settlements before admitting another match
      if (!current()) return;
      profile = await store.profile(uid);
    } catch (e) {
      if (current()) send(ws, { t: 'error', msg: 'No se pudo verificar tu cuenta. Inténtalo de nuevo.' });
      return;
    } finally {
      // A cancelled request must not clear the busy state of a later request.
      if (ws.searchGeneration101 === generation) ws.rankedBusy = false;
    }
    if (!current()) return;
    if (!profile) return send(ws, { t: 'error', msg: 'Tu cuenta todavía no está registrada. Espera unos segundos e inténtalo de nuevo.' });
    if (busyUids.has(profile.uid)) return send(ws, { t: 'error', msg: 'Ya tienes una búsqueda o partida de Ranking abierta.' });
    busyUids.add(profile.uid);
    waiting.set(ws, { id: ws, uid: profile.uid, code: profile.code, name: profile.name, points: profile.points, joinedAt: now(), rtt: 0, pingedAt: 0 });
    send(ws, { t: 'searching' });
    pair();
  }

  function dequeue(ws) {
    ws.searchGeneration101 = (ws.searchGeneration101 || 0) + 1;
    ws.rankedBusy = false;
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
      active.set(id, { match, sockets: { a: x.id, b: y.id }, started: new Set(), rewardStartedAt: null });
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

  function canReconnect(ws) {
    const e=entry(ws);
    return !!(e && e.a.sockets[e.side]===ws && e.a.started.size===2 && !e.a.match.settled);
  }
  function replaceSocket(old, replacement) {
    const e=entry(old);
    if(!e || e.a.sockets[e.side]!==old || e.a.match.settled) return false;
    replacement.rankedMatch={...old.rankedMatch}; replacement.closedByClient=false;
    e.a.sockets[e.side]=replacement; old.rankedMatch=null;
    return true;
  }

  function began(ws) {
    const e = entry(ws); if (!e) return;
    e.a.match.began(); // retain V17 point rules
    e.a.started.add(e.side);
    if (e.a.started.size === 2 && e.a.rewardStartedAt === null) e.a.rewardStartedAt = now();
  }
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
    for (const ws of [a.sockets.a, a.sockets.b]) if (ws) ws.rankedMatch = null;
    if (outcome.kind === 'cancelled') { release(a.match.id, [a.match.a.uid, a.match.b.uid]); return; }
    pending.set(a.match.id, [a.match.a.uid, a.match.b.uid]);
    settling.add(a.match.id);
    const operation = settle(a, outcome).then(() => release(a.match.id)).catch((e) => {
      // a recorded but unapplied result is repaired later, with both accounts held
      log('settle', e.message);
      for (const side of ['a','b']) notify(a, side, { outcome: 'pending', delta: 0, points: side === 'a' ? a.match.a.points : a.match.b.points });
    }).finally(() => { settling.delete(a.match.id); operations.delete(operation); });
    operations.add(operation);
  }

  function release(id, fallback = []) {
    for (const uid of pending.get(id) || fallback) busyUids.delete(uid);
    pending.delete(id);
  }

  function notify(a, side, payload) {
    const ws = a.sockets[side];
    if (ws) send(ws, { t: 'rankedResult', ...payload });
  }

  async function settle(a, outcome) {
    const m = a.match;
    const base = { match: m.id, a: m.a.code, b: m.b.code, at: now() };
    // The reward clock starts only when both clients have begun. End at the first
    // report/drop, not after its verification timeout: waiting cannot farm time.
    const finishAt = Math.min(base.at, ...[m.firstClaimAt, m.drops.a, m.drops.b].filter(t => t > 0));
    const elapsed = a.rewardStartedAt === null ? 0 : Math.max(0, finishAt - a.rewardStartedAt - (opts.pauseMs?.(a.sockets.a,finishAt) || 0));
    if (outcome.kind === 'review' || outcome.kind === 'void') {
      try { await store.recordMatch(m.id, { ...base, status: outcome.kind, reason: outcome.reason, applied: true }); } catch (e) { log('record', e.message); }
      for (const side of ['a', 'b']) notify(a, side, { outcome: outcome.kind, delta: 0, points: side === 'a' ? m.a.points : m.b.points });
      return;
    }
    const confirmed = !!(m.claims.a && m.claims.b);
    const loser = outcome.result === 'a' ? 'b' : 'a';
    const loserReason = loser === 'a' ? outcome.reasonA : outcome.reasonB;
    const interrupted = outcome.result !== 'draw' && (['abandon','disconnect'].includes(loserReason) || (!!m.drops[loser] && !m.drops[outcome.result]));
    const rewardKind = confirmed ? 'completed' : interrupted ? 'interrupted' : 'unconfirmed';
    const rewardMeta = { version: RULES_VERSION, at: finishAt, elapsed, kind: rewardKind };
    const data = { ...base, rewardMeta, status: 'settled', names: { a: m.a.name, b: m.b.name }, result: outcome.result, deltas: { a: outcome.deltaA, b: outcome.deltaB }, reasons: { a: outcome.reasonA, b: outcome.reasonB }, applied: false };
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
    await applyBoth(m.id, data, (side, result) => notify(a, side, { matchId: m.id, outcome: outcome[side === 'a' ? 'reasonA' : 'reasonB'], delta: outcome[side === 'a' ? 'deltaA' : 'deltaB'], ...result }));
  }

  /** Suma los puntos a los dos jugadores (sin repetir si se reintenta) y marca la partida como aplicada. */
  async function applyBoth(id, data, onPoints) {
    const players = { a: data.a, b: data.b };
    const results = {};
    for (const side of ['a', 'b']) {
      const meta = data.rewardMeta ? { ...data.rewardMeta, outcome: data.reasons?.[side], opponent: players[side === 'a' ? 'b' : 'a'] } : undefined;
      const result = await store.applyPoints(players[side], (data.names && data.names[side]) || undefined, id, data.deltas[side], meta);
      results[side] = result;
    }
    await store.markApplied(id);
    if (onPoints) for (const side of ['a','b']) onPoints(side, results[side]);
  }

  /** Si el servidor se cayó entre registrar una partida y entregar los puntos, se termina de entregar. */
  async function repair() {
    if (!store) return;
    if (repairTask) return repairTask;
    repairTask = (async () => {
      for (const m of await store.unapplied()) {
        if (settling.has(m.id)) continue;
        settling.add(m.id);
        try { log('reparando partida', m.id); await applyBoth(m.id, m); release(m.id); }
        finally { settling.delete(m.id); }
      }
    })();
    try { await repairTask; repairHealthy=true; lastRepairSucceeded=now(); }
    catch (e) { repairHealthy=false; lastRepairFailed=now(); throw e; }
    finally { repairTask = null; }
  }

  function drain() {
    accepting=false;
    for (const ws of [...waiting.keys()]) {
      dequeue(ws); send(ws,{t:'error',code:'maintenance',msg:'El servidor está en mantenimiento. La búsqueda se ha cancelado.'});
    }
  }
  async function voidActive(reason='maintenance') {
    drain();
    for (const a of [...active.values()]) conclude(a,{kind:'void',reason});
    await Promise.allSettled([...operations]);
  }
  function health() {
    return {available:!!store,ready:!!store&&repairHealthy&&accepting,accepting,
      waiting:waiting.size,active:active.size,pending:pending.size,settling:operations.size,
      lastRepairSucceeded,lastRepairFailed};
  }

  return { available, find, dequeue, began, result, ack, forfeit, closed, tick, repair, drain, voidActive, health,
    canReconnect, replaceSocket, _waiting: waiting, _active: active, _history: history, TICK_MS };
}

module.exports = { createRankedService, TICK_MS };
