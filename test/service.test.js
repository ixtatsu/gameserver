const test = require('node:test');
const assert = require('node:assert/strict');
const { createRankedService } = require('../rankedService');
const { MemoryStore } = require('../store');

function setup(opts = {}) {
  const store = opts.noStore ? null : new MemoryStore();
  let t = 1_000_000;
  const sent = new Map();
  const rooms = [];
  const sock = (name) => { const ws = { name }; sent.set(ws, []); return ws; };
  const svc = createRankedService({
    store,
    send: (ws, o) => sent.get(ws)?.push(o),
    makeRoom: (h, g) => rooms.push([h, g]),
    now: () => t,
    log: () => {},
  });
  const msgs = (ws, type) => sent.get(ws).filter((m) => m.t === type);
  return { store, svc, sock, msgs, rooms, advance: (ms) => { t += ms; svc.tick(); }, clock: () => t };
}
const flush = () => new Promise((r) => setImmediate(r));

async function startMatch(env, pa = 1000, pb = 1000) {
  env.store.addAccount('ta', 'ua', 'CODEA', 'Ana', pa);
  env.store.addAccount('tb', 'ub', 'CODEB', 'Beto', pb);
  const a = env.sock('a'), b = env.sock('b');
  await env.svc.find(a, 'ta');
  await env.svc.find(b, 'tb');
  env.svc.began(a); env.svc.began(b);
  return { a, b };
}

test('sin Firebase el Ranking no está disponible', async () => {
  const env = setup({ noStore: true });
  const a = env.sock('a');
  await env.svc.find(a, 'x');
  assert.match(env.msgs(a, 'error')[0].msg, /no está disponible/);
});

test('una cuenta con token falso no entra a la cola', async () => {
  const env = setup();
  const a = env.sock('a');
  await env.svc.find(a, 'falso');
  assert.equal(env.msgs(a, 'error').length, 1);
  assert.equal(env.svc._waiting.size, 0);
});

test('dos jugadores de puntuación parecida se emparejan y reciben datos del rival', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1050);
  assert.equal(env.rooms.length, 1);
  const ma = env.msgs(a, 'matched')[0], mb = env.msgs(b, 'matched')[0];
  assert.deepEqual([ma.role, mb.role], ['host', 'guest']);
  assert.equal(ma.ranked, true);
  assert.deepEqual(ma.opponent, { name: 'Beto', points: 1050, rank: 'Oro III' });
});

test('no se empareja a quien está lejos hasta que pasa el tiempo', async () => {
  const env = setup();
  env.store.addAccount('ta', 'ua', 'CODEA', 'Ana', 0);
  env.store.addAccount('tb', 'ub', 'CODEB', 'Beto', 900);
  const a = env.sock('a'), b = env.sock('b');
  await env.svc.find(a, 'ta'); await env.svc.find(b, 'tb');
  assert.equal(env.rooms.length, 0);
  env.advance(30_000); assert.equal(env.rooms.length, 0);
  env.advance(60_000); assert.equal(env.rooms.length, 1);
});

test('una cuenta no puede buscar dos veces a la vez', async () => {
  const env = setup();
  env.store.addAccount('ta', 'ua', 'CODEA', 'Ana', 0);
  const a1 = env.sock('a1'), a2 = env.sock('a2');
  await env.svc.find(a1, 'ta'); await env.svc.find(a2, 'ta');
  assert.equal(env.msgs(a2, 'error').length, 1);
  assert.equal(env.rooms.length, 0);
});

test('victoria: los dos confirman y los puntos se guardan una sola vez (+25 / -15)', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1000);
  env.svc.result(a, 'me'); env.svc.result(b, 'them');
  await flush(); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1025);
  assert.equal(env.store.players.get('CODEB').points, 985);
  assert.equal(env.msgs(a, 'rankedResult')[0].outcome, 'win');
  assert.equal(env.msgs(a, 'rankedResult')[0].points, 1025);
  assert.equal(env.msgs(a, 'rankedResult')[0].delta, 25);
  assert.equal(env.msgs(b, 'rankedResult')[0].outcome, 'loss');
  assert.equal(env.msgs(b, 'rankedResult')[0].points, 985);
  assert.equal(env.msgs(b, 'rankedResult')[0].delta, -15);
  // repetir los avisos no suma otra vez
  env.svc.result(a, 'me'); env.svc.result(b, 'them'); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1025);
  assert.equal(env.store.matches.size, 1);
});

test('el perdedor con 10 puntos no baja de cero', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 60, 10);
  env.svc.result(a, 'me'); env.svc.result(b, 'them');
  await flush(); await flush();
  assert.equal(env.store.players.get('CODEB').points, 0);
});

test('abandono: -25 al que sale, +25 al otro, al instante', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1000);
  env.svc.forfeit(b);
  await flush(); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1025);
  assert.equal(env.store.players.get('CODEB').points, 975);
  assert.equal(env.msgs(b, 'rankedResult')[0].outcome, 'abandon');
});

test('cerrar la app en plena partida: derrota por desconexión tras el margen', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1000);
  env.svc.closed(b);
  env.advance(6000);
  await flush(); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1025);
  assert.equal(env.store.players.get('CODEB').points, 975);
  assert.equal(env.msgs(a, 'rankedResult')[0].outcome, 'win');
});

test('si el que se queda se va justo después, no pierde la victoria', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1000);
  env.svc.closed(b);
  env.svc.ack(a);   // el ganador ve "tu rival se desconectó" y sale al lobby
  env.svc.closed(a);
  env.advance(6000);
  await flush(); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1025);
});

test('se caen los dos a la vez: suspendida, nadie cambia', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1000);
  env.svc.closed(a); env.svc.closed(b);
  await flush(); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1000);
  assert.equal(env.store.players.get('CODEB').points, 1000);
  assert.equal([...env.store.matches.values()][0].status, 'review');
});

test('error de Firebase al registrar: partida anulada, nadie cambia', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1000);
  env.store.failNext = 1;
  env.svc.result(a, 'me'); env.svc.result(b, 'them');
  await flush(); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1000);
  assert.equal(env.store.players.get('CODEB').points, 1000);
  assert.equal(env.msgs(a, 'rankedResult')[0].outcome, 'void');
  assert.equal(env.store.matches.size, 0);
});

test('si el servidor falla entre registrar y entregar, se termina de entregar sin duplicar', async () => {
  const env = setup();
  const { a, b } = await startMatch(env, 1000, 1000);
  const original = env.store.applyPoints.bind(env.store);
  let calls = 0;
  env.store.applyPoints = async (...args) => { if (calls++ === 1) throw new Error('caída'); return original(...args); };
  env.svc.result(a, 'me'); env.svc.result(b, 'them');
  await flush(); await flush(); await flush();
  assert.equal(env.store.players.get('CODEA').points, 1025);
  assert.equal(env.store.players.get('CODEB')?.points ?? 1000, 1000); // el segundo no se aplicó
  await env.svc.repair();
  assert.equal(env.store.players.get('CODEA').points, 1025); // el primero no se suma otra vez
  assert.equal(env.store.players.get('CODEB').points, 985);
  assert.equal([...env.store.matches.values()][0].applied, true);
});

test('cancelar la búsqueda o romper la partida antes de jugar no cambia nada', async () => {
  const env = setup();
  env.store.addAccount('ta', 'ua', 'CODEA', 'Ana', 1000);
  env.store.addAccount('tb', 'ub', 'CODEB', 'Beto', 1000);
  const a = env.sock('a'), b = env.sock('b');
  await env.svc.find(a, 'ta'); await env.svc.find(b, 'tb');
  env.svc.closed(b); // aún eligiendo personaje
  env.advance(5000); await flush();
  assert.equal(env.store.matches.size, 0);
  assert.equal(env.svc._active.size, 0);
  // y la cuenta de A queda libre para buscar otra vez
  const a2 = env.sock('a2');
  await env.svc.find(a2, 'ta');
  assert.equal(env.msgs(a2, 'searching').length, 1);
});

test('la misma pareja no se repite más de dos veces por hora', async () => {
  const env = setup();
  env.store.addAccount('ta', 'ua', 'CODEA', 'Ana', 1000);
  env.store.addAccount('tb', 'ub', 'CODEB', 'Beto', 1000);
  let met = 0;
  for (let i = 0; i < 3; i++) {
    const a = env.sock('a' + i), b = env.sock('b' + i);
    await env.svc.find(a, 'ta'); await env.svc.find(b, 'tb');
    if (env.rooms.length > met) { met = env.rooms.length; env.svc.began(a); env.svc.began(b); env.svc.forfeit(b); await flush(); await flush(); }
    else { env.svc.dequeue(a); env.svc.dequeue(b); }
  }
  assert.equal(met, 2);
});

test('recompensas se deciden en servidor y forman parte de la liquidación', async () => {
  const env = setup();
  const {a,b} = await startMatch(env, 1000, 1000);
  env.advance(31_000);
  env.svc.result(a,'me'); env.svc.result(b,'them');
  await flush(); await flush();
  const win = env.msgs(a,'rankedResult')[0], loss = env.msgs(b,'rankedResult')[0];
  assert.equal(win.reward.gold, 140); assert.equal(win.reward.crystals, 2);
  assert.equal(win.progress.totalGold, 140);
  assert.equal(loss.reward.gold, 20);
  assert.equal(win.progress.seasonWins,1);
  assert.equal(loss.progress.seasonWins,0);
});

test('los 30s de confirmación no se cuentan como tiempo jugado', async () => {
  const env = setup();
  const {a,b} = await startMatch(env, 1000, 1000);
  env.advance(5000); env.svc.result(b,'them');
  env.advance(31_000); await flush(); await flush();
  const win = env.msgs(a,'rankedResult')[0];
  assert.equal(win.points,1025); assert.equal(win.reward.gold,0);
});

test('salida del rival después de 45s: solo premio reducido, sin misión ni cristal', async () => {
  const env=setup(); const {a,b}=await startMatch(env);
  env.advance(46_000); env.svc.forfeit(b); await flush(); await flush();
  assert.equal(env.msgs(a,'rankedResult')[0].reward.gold,40);
  assert.equal(env.msgs(b,'rankedResult')[0].reward.gold,0);
  assert.equal(env.msgs(a,'rankedResult')[0].progress.seasonWins,0);
});

test('sin ambos avisos de comienzo no se dan monedas, aunque sí los puntos establecidos',async()=>{
  const env=setup();
  env.store.addAccount('ta','ua','CODEA','Ana',1000);env.store.addAccount('tb','ub','CODEB','Beto',1000);
  const a=env.sock('a'),b=env.sock('b');await env.svc.find(a,'ta');await env.svc.find(b,'tb');env.svc.began(a);
  env.advance(90_000);env.svc.result(a,'me');env.svc.result(b,'them');await flush();await flush();
  assert.equal(env.msgs(a,'rankedResult')[0].reward.gold,0);
});

test('recuperación de un premio válido después de guardar al primer jugador no duplica monedas',async()=>{
  const env=setup();const {a,b}=await startMatch(env,490,490);
  env.advance(31000);
  const original=env.store.applyPoints.bind(env.store);let calls=0;
  env.store.applyPoints=async(...args)=>{if(calls++===1)throw Error('interrupción');return original(...args);};
  env.svc.result(a,'me');env.svc.result(b,'them');await flush();await flush();
  assert.equal(env.store.players.get('CODEA').progress.totalGold,340);
  assert.equal(env.store.players.get('CODEA').progress.totalCrystals,7);
  await env.svc.repair();await env.svc.repair();
  assert.equal(env.store.players.get('CODEA').progress.totalGold,340);
  assert.equal(env.store.players.get('CODEB').progress.totalGold,20);
  assert.equal([...env.store.matches.values()][0].applied,true);
});
