// Servidor de salas de Puzzle Legends.
// Empareja a dos jugadores con un código de 4 letras y reenvía entre ellos los mensajes "relay".
// No conoce las reglas del juego: cada teléfono simula la partida y aquí solo se intercambian los movimientos.
//
// Protocolo (JSON, un objeto por mensaje WebSocket):
//   cliente -> servidor   {"t":"find","mode":"pvp"|"coop","boss":"MANTIS"}  busca partida sola (en COOP solo con quien eligió el mismo jefe)    -> {"t":"searching"} y, al encontrar a alguien,
//                                                                {"t":"matched","role":"host"|"guest"} (el que llevaba más tiempo esperando es "host")
//                         {"t":"find","mode":"ranked","token":"<ID token de Firebase>"}  busca partida de Ranking (ver rankedService.js)
//                         {"t":"began"} / {"t":"result","w":"me"|"them"|"draw"} / {"t":"forfeit"} / {"t":"peerGoneAck"}   solo en Ranking: empezó, cómo terminó, abandono, "ya sé que el otro se fue"
//   servidor -> cliente   {"t":"rankedResult","outcome":"win|loss|draw|abandon|disconnect|review|void","delta":25,"points":525}
//                         {"t":"cancel"}                          deja de buscar
//                         {"t":"create","mode":"pvp"|"coop"}     crea una sala con código (para jugar con un amigo) -> {"t":"created","code":"ABCD"}
//                         {"t":"join","code":"ABCD","mode":"pvp"} entra en una sala      -> {"t":"joined"} (y al anfitrión {"t":"peer"})
//                         {"t":"relay", ...}                       se reenvía tal cual al otro jugador
//   servidor -> cliente   {"t":"error","msg":"..."}               código inexistente, sala llena, modo distinto...
//                         {"t":"peerLeft"}                         el otro jugador se fue

const http = require('http');
const { WebSocketServer } = require('ws');
const { createRankedService, TICK_MS } = require('./rankedService');
const { FirebaseStore } = require('./store');

const PORT = process.env.PORT || 8080;
const ROOM_TTL_MS = 30 * 60 * 1000;     // una sala sin segundo jugador se borra a los 30 min
const MAX_MESSAGE_BYTES = 8 * 1024;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // sin I ni O, para no confundirlas con 1 y 0

const rooms = new Map(); // code -> { host, guest, mode, createdAt }
// Jugadores buscando partida, una cola por modo y, en COOP, por jefe elegido ("coop:MANTIS"): solo se empareja a quienes eligieron el mismo.
// El primero de cada cola es el que lleva más esperando.
const queues = new Map();

const server = http.createServer((req, res) => {
  // Respuesta simple para que las plataformas de alojamiento comprueben que el servidor está vivo
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Puzzle Legends online · salas abiertas: ${rooms.size}\n`);
});
// Sin compresión: los mensajes son diminutos y comprimirlos solo añade tiempo (y CPU) a cada reenvío
const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false });

function newCode() {
  for (let tries = 0; tries < 50; tries++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += LETTERS[Math.floor(Math.random() * LETTERS.length)];
    if (!rooms.has(code)) return code;
  }
  return null;
}

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

// Ranking: solo disponible con Firebase configurado (FIREBASE_SERVICE_ACCOUNT y FIREBASE_DATABASE_URL), porque los puntos
// solo se entregan cuando el servidor valida el resultado y lo guarda en Firebase.
let rankedStore = null;
try { rankedStore = FirebaseStore.fromEnv(); } catch (e) { console.error('Firebase no se pudo iniciar; el Ranking queda desactivado:', e.message); }
if (!rankedStore) console.log('Ranking desactivado: faltan FIREBASE_SERVICE_ACCOUNT y FIREBASE_DATABASE_URL.');
const ranked = createRankedService({
  store: rankedStore,
  send,
  makeRoom: (host, guest) => {
    const code = newCode() || ('R' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    const room = { code, host, guest, mode: 'ranked', createdAt: Date.now() };
    rooms.set(code, room);
    host.room = room; guest.room = room;
    return code;
  },
  ping: (ws) => { ws.pingAt = Date.now(); try { ws.ping(); } catch (_) {} },
  rtt: (ws) => ws.rtt || 0,
  log: (...a) => console.error('[ranking]', ...a),
});
setInterval(() => ranked.tick(), TICK_MS);

function dequeue(ws) {
  ranked.dequeue(ws);
  for (const [key, q] of queues) {
    const i = q.indexOf(ws);
    if (i >= 0) q.splice(i, 1);
    if (q.length === 0) queues.delete(key);
  }
}

function leave(ws) {
  ranked.closed(ws); // en Ranking, irse de una partida en curso cuenta como derrota
  dequeue(ws);
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  const other = room.host === ws ? room.guest : room.host;
  if (other) {
    send(other, { t: 'peerLeft' });
    other.room = null;
  }
  rooms.delete(room.code);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.room = null;
  ws.on('pong', () => { ws.isAlive = true; if (ws.pingAt) { const ms = Date.now() - ws.pingAt; ws.rtt = ws.rtt ? Math.round((ws.rtt * 3 + ms) / 4) : ms; ws.pingAt = 0; } });

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'find' && msg.mode === 'ranked') {
      if (ws.room) leave(ws);
      dequeue(ws);
      return ranked.find(ws, msg.token);
    }

    if (msg.t === 'began') return ranked.began(ws);
    if (msg.t === 'result') return ranked.result(ws, msg.w);
    if (msg.t === 'forfeit') return ranked.forfeit(ws);
    if (msg.t === 'peerGoneAck') return ranked.ack(ws);

    if (msg.t === 'find') {
      if (ws.room) leave(ws);
      dequeue(ws);
      const mode = msg.mode === 'coop' ? 'coop' : 'pvp';
      // COOP: el jefe a vencer (nombre del personaje, solo letras y _); sin jefe (versiones antiguas de la app) va a la cola general
      const boss = mode === 'coop' && /^[A-Za-z_]{1,24}$/.test(String(msg.boss || '')) ? String(msg.boss).toUpperCase() : '';
      const key = boss ? `${mode}:${boss}` : mode;
      if (!queues.has(key)) queues.set(key, []);
      const queue = queues.get(key);
      // Se empareja con el que lleva más tiempo esperando (y sigue conectado)
      let other = null;
      while (queue.length) {
        const candidate = queue.shift();
        if (candidate !== ws && candidate.readyState === candidate.OPEN && !candidate.room) { other = candidate; break; }
      }
      if (!other) {
        queue.push(ws);
        return send(ws, { t: 'searching' });
      }
      const code = newCode() || ('M' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
      const room = { code, host: other, guest: ws, mode, createdAt: Date.now() };
      rooms.set(code, room);
      other.room = room;
      ws.room = room;
      send(other, { t: 'matched', role: 'host' });
      return send(ws, { t: 'matched', role: 'guest' });
    }

    if (msg.t === 'cancel') {
      dequeue(ws);
      return;
    }

    if (msg.t === 'create') {
      if (ws.room) leave(ws);
      dequeue(ws);
      const code = newCode();
      if (!code) return send(ws, { t: 'error', msg: 'No hay salas libres ahora mismo. Inténtalo de nuevo.' });
      const room = { code, host: ws, guest: null, mode: msg.mode === 'coop' ? 'coop' : 'pvp', createdAt: Date.now() };
      rooms.set(code, room);
      ws.room = room;
      return send(ws, { t: 'created', code });
    }

    if (msg.t === 'join') {
      if (ws.room) leave(ws);
      dequeue(ws);
      const code = String(msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room) return send(ws, { t: 'error', msg: 'No existe una sala con ese código.' });
      if (room.guest) return send(ws, { t: 'error', msg: 'Esa sala ya está completa.' });
      if (room.mode !== (msg.mode === 'coop' ? 'coop' : 'pvp')) {
        return send(ws, { t: 'error', msg: room.mode === 'coop' ? 'Esa sala es de COOP, no de PVP.' : 'Esa sala es de PVP, no de COOP.' });
      }
      room.guest = ws;
      ws.room = room;
      send(ws, { t: 'joined' });
      return send(room.host, { t: 'peer' });
    }

    if (msg.t === 'relay') {
      const room = ws.room;
      if (!room) return;
      const other = room.host === ws ? room.guest : room.host;
      send(other, msg);
    }
  });

  ws.on('close', () => leave(ws));
  ws.on('error', () => leave(ws));
});

// Cada 25 s se comprueba que los jugadores siguen ahí; también mantiene viva la conexión a través de proxys
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (!room.guest && now - room.createdAt > ROOM_TTL_MS) {
      send(room.host, { t: 'error', msg: 'La sala caducó. Crea otra.' });
      leave(room.host);
    }
  }
}, 25000);

server.listen(PORT, () => console.log(`Servidor de Puzzle Legends escuchando en el puerto ${PORT}`));
