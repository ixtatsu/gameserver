// Reglas del modo Ranking de Puzzle Legends: puntos, rangos, emparejamiento y validación del resultado.
// Todo aquí es lógica pura (sin red ni Firebase) para poder probarla; server.js la conecta con los jugadores y store.js con Firebase.

// ---------- puntos ----------
// Sistema fijo, sin multiplicadores por nivel, personaje, equipamiento ni diferencia de poder.
const POINTS = { win: 25, loss: -15, abandon: -25, disconnect: -25, draw: 0 };

/** Los puntos nunca bajan de cero. */
function applyDelta(points, delta) {
  return Math.max(0, points + delta);
}

// ---------- rangos ----------
const DIVISION_SIZE = 500 / 3; // cada rango de 500 puntos se reparte en 3 divisiones: 0–166, 167–333, 334–499
const TIERS = [
  { name: 'Bronce', min: 0, divisions: 3 },
  { name: 'Plata', min: 500, divisions: 3 },
  { name: 'Oro', min: 1000, divisions: 3 },
  { name: 'Platino', min: 1500, divisions: 3 },
  { name: 'Diamante', min: 2000, divisions: 3 },
  { name: 'Maestro', min: 2500, divisions: 1 },      // una sola división: 2500–2999
  { name: 'Gran Maestro', min: 3000, divisions: 0 }, // élite: 3000+ (sin divisiones)
];
const ROMAN = { 3: 'III', 2: 'II', 1: 'I' };

/** Rango de unos puntos: {tier, division (3, 2, 1 o 0 si no hay), label}. */
function rankOf(points) {
  const p = Math.max(0, Math.floor(points));
  let tier = TIERS[0];
  for (const t of TIERS) if (p >= t.min) tier = t;
  if (tier.divisions <= 1) return { tier: tier.name, division: 0, label: tier.name };
  const step = Math.min(tier.divisions - 1, Math.floor((p - tier.min) / Math.ceil(DIVISION_SIZE)));
  const division = tier.divisions - step; // 3 = III (la más baja), 1 = I (la más alta)
  return { tier: tier.name, division, label: `${tier.name} ${ROMAN[division]}` };
}

// ---------- emparejamiento ----------
const BASE_MARGIN = 100;        // primero se buscan rivales a ±100 puntos
const WIDEN_EVERY_MS = 10_000;  // y cada 10 s de espera el margen crece…
const WIDEN_STEP = 100;         // …otros 100 puntos
const UNSTABLE_RTT_MS = 350;    // más latencia que esto = conexión poco estable
const UNSTABLE_PENALTY = 80;    // equivale a 80 puntos de diferencia: se prefiere a quien tenga buena conexión
const REPEAT_WINDOW_MS = 60 * 60 * 1000;
const REPEAT_MAX = 2;           // la misma pareja no se enfrenta más de 2 veces por hora
const REPEAT_PENALTY = 150;     // y si ya se enfrentaron una vez, se prefiere a cualquier otro

function marginFor(waitedMs) {
  return BASE_MARGIN + WIDEN_STEP * Math.floor(Math.max(0, waitedMs) / WIDEN_EVERY_MS);
}

/** Registro de quién se ha enfrentado con quién hace poco (por código de jugador, sin importar el orden). */
class PairHistory {
  constructor() { this.map = new Map(); }
  key(a, b) { return a < b ? `${a}|${b}` : `${b}|${a}`; }
  record(a, b, now) {
    const k = this.key(a, b);
    const list = (this.map.get(k) || []).filter((t) => now - t < REPEAT_WINDOW_MS);
    list.push(now);
    this.map.set(k, list);
  }
  recent(a, b, now) {
    const k = this.key(a, b);
    const list = (this.map.get(k) || []).filter((t) => now - t < REPEAT_WINDOW_MS);
    if (list.length) this.map.set(k, list); else this.map.delete(k);
    return list.length;
  }
}

/**
 * Entre los que esperan ([{id, uid, code, points, joinedAt, rtt}]) forma parejas.
 * Cada uno acepta rivales dentro de su margen (que crece con la espera); se elige el de menor "coste":
 * diferencia de puntos, más un recargo si la conexión es inestable o si ya se enfrentaron hace poco.
 * Nunca junta a una cuenta consigo misma. Va de los que más llevan esperando a los que menos.
 */
function findPairs(waiting, now, history) {
  const sorted = [...waiting].sort((x, y) => x.joinedAt - y.joinedAt);
  const used = new Set();
  const pairs = [];
  for (const a of sorted) {
    if (used.has(a)) continue;
    let best = null;
    let bestCost = Infinity;
    for (const b of sorted) {
      if (b === a || used.has(b)) continue;
      if (a.uid === b.uid || a.code === b.code) continue;
      const seen = history ? history.recent(a.code, b.code, now) : 0;
      if (seen >= REPEAT_MAX) continue;
      const diff = Math.abs(a.points - b.points);
      const margin = Math.max(marginFor(now - a.joinedAt), marginFor(now - b.joinedAt));
      if (diff > margin) continue;
      let cost = diff;
      if ((a.rtt || 0) > UNSTABLE_RTT_MS || (b.rtt || 0) > UNSTABLE_RTT_MS) cost += UNSTABLE_PENALTY;
      if (seen > 0) cost += REPEAT_PENALTY;
      if (cost < bestCost) { best = b; bestCost = cost; }
    }
    if (best) { used.add(a); used.add(best); pairs.push([a, best]); } // a espera desde antes: será el anfitrión
  }
  return pairs;
}

// ---------- validación del resultado ----------
const DISCONNECT_WINDOW_MS = 5000;     // si los dos se caen con menos de esto entre uno y otro: partida suspendida
const CONFIRM_TIMEOUT_MS = 30_000;     // tiempo que se espera la confirmación del otro jugador

/**
 * Estado de una partida de Ranking en el servidor. Los dos teléfonos simulan la partida, así que el servidor
 * no la ve: decide con lo que dicen los jugadores y con quién se fue.
 * Los lados son 'a' y 'b'. Cada método devuelve un resultado final o null si aún no hay nada que decidir.
 *
 * Resultado: {kind:'settled', result:'a'|'b'|'draw', reasonA, reasonB, deltaA, deltaB}
 *          | {kind:'review', reason}  suspendida, no cambia puntos
 *          | {kind:'void', reason}    anulada (error del servidor), no cambia puntos
 *          | {kind:'cancelled'}       se rompió antes de empezar a jugar: no cuenta
 */
class RankedMatch {
  constructor(id, a, b, now = Date.now()) {
    this.id = id; this.a = a; this.b = b;
    this.startedAt = now;
    this.phase = 'picking'; // picking → playing → settled
    this.claims = { a: null, b: null };
    this.firstClaimAt = 0;
    this.drops = { a: 0, b: 0 };
    this.acked = { a: false, b: false }; // el que se quedó avisó de que ya sabe que el otro se fue
    this.settled = null;
  }

  other(side) { return side === 'a' ? 'b' : 'a'; }

  began() { if (this.phase === 'picking') this.phase = 'playing'; }

  finish(outcome) {
    if (this.settled) return null;
    this.phase = 'settled';
    this.settled = outcome;
    return outcome;
  }

  /** Resultado con razones: [reasonA, reasonB] según quién gana. */
  decided(result, loserReason = 'loss') {
    const winner = result === 'draw' ? null : result;
    const reasonFor = (side) => (result === 'draw' ? 'draw' : side === winner ? 'win' : loserReason);
    const reasonA = reasonFor('a');
    const reasonB = reasonFor('b');
    return { kind: 'settled', result, reasonA, reasonB, deltaA: POINTS[reasonA], deltaB: POINTS[reasonB] };
  }

  /** Alguien dice cómo terminó la partida desde su punto de vista: 'win', 'loss' o 'draw'. */
  report(side, claim, now = Date.now()) {
    if (this.settled || this.phase !== 'playing' || this.claims[side] || !['win', 'loss', 'draw'].includes(claim)) return null;
    this.claims[side] = claim;
    if (!this.firstClaimAt) this.firstClaimAt = now;
    return this.evaluate(now);
  }

  /** Alguien abandona de forma voluntaria (sale de la partida sin haberla terminado). */
  forfeit(side, now = Date.now()) {
    if (this.settled) return null;
    if (this.phase === 'picking') return this.finish({ kind: 'cancelled' });
    if (this.claims[side]) return null; // ya había dicho cómo terminó: salir después no es abandonar
    if (this.drops[this.other(side)]) return null; // el otro ya se había caído: eso decide la partida
    return this.finish(this.decided(this.other(side), 'abandon'));
  }

  /** Quien se quedó avisa de que ya sabe que el otro se fue y sale por su cuenta: su salida no cuenta como otra caída. */
  ack(side) { this.acked[side] = true; }

  /** Se cerró la conexión de un jugador (cerrar la app incluido). */
  drop(side, now = Date.now()) {
    if (this.settled) return null;
    if (this.phase === 'picking') return this.finish({ kind: 'cancelled' });
    if (!this.drops[side] && !(this.acked[side] && this.drops[this.other(side)])) this.drops[side] = now;
    return this.evaluate(now);
  }

  /** El servidor falló y no puede validar la partida: se anula sin tocar puntos. */
  voidIt(reason, now = Date.now()) {
    if (this.settled) return null;
    return this.finish({ kind: 'void', reason });
  }

  /** Con el paso del tiempo (se llama cada segundo). */
  tick(now = Date.now()) {
    if (this.settled || this.phase !== 'playing') return null;
    return this.evaluate(now);
  }

  evaluate(now) {
    if (this.settled) return null;
    const { a, b } = this.claims;
    const dropA = this.drops.a, dropB = this.drops.b;

    // Los dos dicen cómo terminó: tiene que encajar
    if (a && b) {
      const ok = (a === 'win' && b === 'loss') || (a === 'loss' && b === 'win') || (a === 'draw' && b === 'draw');
      if (!ok) return this.finish({ kind: 'review', reason: 'mismatch' });
      return this.finish(this.decided(a === 'win' ? 'a' : a === 'loss' ? 'b' : 'draw'));
    }

    // Se cayeron los dos casi a la vez (red, servidor…): suspendida, a revisión
    if (dropA && dropB && Math.abs(dropA - dropB) <= DISCONNECT_WINDOW_MS) return this.finish({ kind: 'review', reason: 'both_disconnected' });

    // Se cayó uno y pasó el margen sin que se cayera el otro
    const first = dropA && (!dropB || dropA <= dropB) ? 'a' : dropB ? 'b' : null;
    if (first) {
      const at = this.drops[first];
      if (now - at <= DISCONNECT_WINDOW_MS) return null; // aún puede caerse el otro
      const stay = this.other(first);
      const claim = this.claims[stay];
      // Si el que se quedó contó cómo terminó, vale (cerrar la app no evita una derrota); si no, el que se fue pierde por desconexión
      if (claim === 'win') return this.finish(this.decided(stay));
      if (claim === 'loss') return this.finish(this.decided(first));
      if (claim === 'draw') return this.finish(this.decided('draw'));
      return this.finish(this.decided(stay, 'disconnect'));
    }

    // Uno dijo cómo terminó y el otro calla
    const claimer = a ? 'a' : b ? 'b' : null;
    if (claimer && now - this.firstClaimAt >= CONFIRM_TIMEOUT_MS) {
      // Solo se acepta sin confirmación lo que va en contra de quien lo dice: "perdí"
      if (this.claims[claimer] === 'loss') return this.finish(this.decided(this.other(claimer)));
      return this.finish({ kind: 'review', reason: 'unconfirmed' });
    }
    return null;
  }
}

module.exports = {
  POINTS, applyDelta, TIERS, rankOf,
  BASE_MARGIN, WIDEN_EVERY_MS, WIDEN_STEP, UNSTABLE_RTT_MS, UNSTABLE_PENALTY, REPEAT_MAX, REPEAT_PENALTY,
  marginFor, PairHistory, findPairs,
  DISCONNECT_WINDOW_MS, CONFIRM_TIMEOUT_MS, RankedMatch,
};
