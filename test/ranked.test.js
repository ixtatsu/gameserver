const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../ranked');

const label = (p) => R.rankOf(p).label;

test('puntos: +25, -15, -25, -25 y sin puntos por empate', () => {
  assert.deepEqual(R.POINTS, { win: 25, loss: -15, abandon: -25, disconnect: -25, draw: 0 });
});

test('los puntos nunca bajan de cero', () => {
  assert.equal(R.applyDelta(10, -25), 0);
  assert.equal(R.applyDelta(0, -15), 0);
  assert.equal(R.applyDelta(0, 25), 25);
});

test('rangos: todos los límites de la tabla', () => {
  const cases = {
    0: 'Bronce III', 166: 'Bronce III', 167: 'Bronce II', 333: 'Bronce II', 334: 'Bronce I', 499: 'Bronce I',
    500: 'Plata III', 666: 'Plata III', 667: 'Plata II', 833: 'Plata II', 834: 'Plata I', 999: 'Plata I',
    1000: 'Oro III', 1166: 'Oro III', 1167: 'Oro II', 1333: 'Oro II', 1334: 'Oro I', 1499: 'Oro I',
    1500: 'Platino III', 1666: 'Platino III', 1667: 'Platino II', 1833: 'Platino II', 1834: 'Platino I', 1999: 'Platino I',
    2000: 'Diamante III', 2166: 'Diamante III', 2167: 'Diamante II', 2333: 'Diamante II', 2334: 'Diamante I', 2499: 'Diamante I',
    2500: 'Maestro', 2999: 'Maestro', 3000: 'Gran Maestro', 12345: 'Gran Maestro',
  };
  for (const [p, l] of Object.entries(cases)) assert.equal(label(Number(p)), l, `${p} puntos`);
});

test('se asciende y se desciende solo con los puntos (sin protección de rango)', () => {
  assert.equal(label(R.applyDelta(490, 25)), 'Plata III');
  assert.equal(label(R.applyDelta(500, -15)), 'Bronce I');
  assert.equal(label(R.applyDelta(3000, -15)), 'Maestro');
});

const p = (id, points, waited = 0, extra = {}) => ({ id, uid: 'u' + id, code: 'c' + id, points, joinedAt: 100000 - waited, rtt: 50, ...extra });

test('emparejamiento: primero rivales a ±100 puntos', () => {
  const pairs = R.findPairs([p(1, 1000), p(2, 1500), p(3, 1080)], 100000, new R.PairHistory());
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0].map((e) => e.id).sort(), [1, 3]);
});

test('emparejamiento: sin rival cercano no se junta a quien está lejos… hasta que el margen crece', () => {
  const far = [p(1, 0), p(2, 700)];
  assert.equal(R.findPairs(far, 100000, new R.PairHistory()).length, 0);
  assert.equal(R.marginFor(0), 100);
  assert.equal(R.marginFor(10_000), 200);
  assert.equal(R.marginFor(60_000), 700);
  const later = [p(1, 0, 60_000), p(2, 700)];
  assert.equal(R.findPairs(later, 100000, new R.PairHistory()).length, 1);
});

test('emparejamiento: elige al más cercano y el que lleva más esperando es el anfitrión (primero de la pareja)', () => {
  const pairs = R.findPairs([p(1, 1000, 5000), p(2, 1090), p(3, 1020)], 100000, new R.PairHistory());
  assert.equal(pairs[0][0].id, 1);
  assert.equal(pairs[0][1].id, 3);
});

test('emparejamiento: prefiere conexión estable', () => {
  const pairs = R.findPairs([p(1, 1000, 5000), p(2, 1010, 0, { rtt: 900 }), p(3, 1060)], 100000, new R.PairHistory());
  assert.equal(pairs[0][1].id, 3); // 3 está más lejos en puntos pero 2 tiene mala conexión
});

test('emparejamiento: una cuenta no juega contra sí misma', () => {
  const a = p(1, 1000), b = { ...p(2, 1000), uid: a.uid };
  assert.equal(R.findPairs([a, b], 100000, new R.PairHistory()).length, 0);
  const c = { ...p(3, 1000), code: a.code };
  assert.equal(R.findPairs([a, c], 100000, new R.PairHistory()).length, 0);
});

test('emparejamiento: no se repite la misma pareja una y otra vez', () => {
  const h = new R.PairHistory();
  const a = p(1, 1000), b = p(2, 1000);
  h.record(a.code, b.code, 100000 - 60_000);
  // ya se enfrentaron una vez: si hay otro rival, se prefiere
  const c = p(3, 1090);
  const pairs = R.findPairs([a, b, c], 100000, h);
  assert.ok(!(pairs[0].includes(b) && pairs[0].includes(a) && pairs[0][1] !== c) || false);
  assert.ok(pairs[0].some((e) => e.id === 3));
  // dos veces: ya no se juntan
  h.record(b.code, a.code, 100000 - 30_000);
  assert.equal(R.findPairs([a, b], 100000, h).length, 0);
  // pasada una hora, se olvida
  assert.equal(R.findPairs([a, b], 100000 + 61 * 60 * 1000, h).length, 1);
});

// ---------- validación del resultado ----------
const mk = () => new R.RankedMatch('m1', { code: 'A' }, { code: 'B' }, 0);
const playing = () => { const m = mk(); m.began(); return m; };

test('victoria confirmada por los dos: +25 y -15', () => {
  const m = playing();
  assert.equal(m.report('a', 'win', 1000), null);
  const o = m.report('b', 'loss', 1500);
  assert.equal(o.kind, 'settled'); assert.equal(o.result, 'a');
  assert.deepEqual([o.deltaA, o.deltaB], [25, -15]);
});

test('empate: nadie gana ni pierde puntos', () => {
  const m = playing();
  m.report('a', 'draw', 1); const o = m.report('b', 'draw', 2);
  assert.deepEqual([o.result, o.deltaA, o.deltaB], ['draw', 0, 0]);
});

test('los dos dicen que ganaron: suspendida y a revisión, sin puntos', () => {
  const m = playing();
  m.report('a', 'win', 1);
  assert.deepEqual(m.report('b', 'win', 2), { kind: 'review', reason: 'mismatch' });
});

test('abandono voluntario: -25 para quien se va y +25 para el otro', () => {
  const m = playing();
  const o = m.forfeit('b', 5);
  assert.deepEqual([o.result, o.deltaA, o.deltaB, o.reasonB], ['a', 25, -25, 'abandon']);
});

test('salir tras haber terminado no es abandonar', () => {
  const m = playing();
  m.report('b', 'loss', 1);
  assert.equal(m.forfeit('b', 2), null);
});

test('cerrar la app no evita la derrota: -25 por desconexión (+25 al otro)', () => {
  const m = playing();
  assert.equal(m.drop('a', 1000), null); // todavía puede caerse el otro
  assert.equal(m.tick(5500), null);
  const o = m.tick(6500);
  assert.deepEqual([o.result, o.deltaA, o.deltaB, o.reasonA], ['b', -25, 25, 'disconnect']);
});

test('si el que se quedó ya había contado que ganó, vale esa derrota normal (-15)', () => {
  const m = playing();
  m.report('b', 'win', 500);
  m.drop('a', 1000);
  const o = m.tick(7000);
  assert.deepEqual([o.result, o.deltaA, o.deltaB], ['b', -15, 25]);
});

test('los dos pierden la conexión: partida suspendida y a revisión', () => {
  const m = playing();
  m.drop('a', 1000);
  assert.deepEqual(m.drop('b', 4000), { kind: 'review', reason: 'both_disconnected' });
});

test('el que se queda y sale al lobby tras avisar no cuenta como otra caída', () => {
  const m = playing();
  m.drop('a', 1000);
  m.ack('b');
  assert.equal(m.drop('b', 2000), null);
  const o = m.tick(7000);
  assert.deepEqual([o.result, o.deltaA, o.deltaB], ['b', -25, 25]);
});

test('abandonar cuando el otro ya se había caído no te quita puntos de más', () => {
  const m = playing();
  m.drop('a', 1000);
  assert.equal(m.forfeit('b', 2000), null);
  const o = m.tick(7000);
  assert.deepEqual([o.deltaA, o.deltaB], [-25, 25]);
});

test('se cayó uno y el otro se fue después de enterarse: sigue contando como desconexión del primero', () => {
  const m = playing();
  m.drop('a', 1000);
  m.tick(6500); // ya liquidada
  assert.equal(m.drop('b', 7000), null);
  assert.equal(m.settled.deltaA, -25);
});

test('solo uno cuenta que ganó y el otro calla: no hay puntos (revisión); si cuenta que perdió, vale', () => {
  const m1 = playing();
  m1.report('a', 'win', 0);
  assert.equal(m1.tick(29_000), null);
  assert.deepEqual(m1.tick(31_000), { kind: 'review', reason: 'unconfirmed' });
  const m2 = playing();
  m2.report('a', 'loss', 0);
  const o = m2.tick(31_000);
  assert.deepEqual([o.result, o.deltaA, o.deltaB], ['b', -15, 25]);
});

test('una partida se cuenta una sola vez y no se puede repetir el aviso', () => {
  const m = playing();
  m.report('a', 'win', 1); m.report('b', 'loss', 2);
  assert.equal(m.report('a', 'win', 3), null);
  assert.equal(m.forfeit('b', 4), null);
  assert.equal(m.drop('a', 5), null);
});

test('romper la partida antes de empezar a jugar no cuenta', () => {
  const m = mk();
  assert.deepEqual(m.drop('a', 1), { kind: 'cancelled' });
});

test('error del servidor: anulada, sin puntos', () => {
  const m = playing();
  assert.deepEqual(m.voidIt('firebase'), { kind: 'void', reason: 'firebase' });
  assert.equal(m.report('a', 'win', 1), null);
});
