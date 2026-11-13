// Servidor de salas de Puzzle Legends.
// Empareja a dos jugadores con un código de 4 letras y reenvía entre ellos los mensajes "relay".
// No conoce las reglas del juego: cada teléfono simula la partida y aquí solo se intercambian los movimientos.
//
// Protocolo (JSON, un objeto por mensaje WebSocket):
//   cliente -> servidor   {"t":"find","mode":"pvp"|"coop"}       busca partida sola    -> {"t":"searching"} y, al encontrar a alguien,
//                                                                {"t":"matched","role":"host"|"guest"} (el que llevaba más tiempo esperando es "host")
//                         {"t":"cancel"}                          deja de buscar
//                         {"t":"create","mode":"pvp"|"coop"}     crea una sala con código (para jugar con un amigo) -> {"t":"created","code":"ABCD"}
//                         {"t":"join","code":"ABCD","mode":"pvp"} entra en una sala      -> {"t":"joined"} (y al anfitrión {"t":"peer"})
//                         {"t":"relay", ...}                       se reenvía tal cual al otro jugador
//   servidor -> cliente   {"t":"error","msg":"..."}               código inexistente, sala llena, modo distinto...
//                         {"t":"peerLeft"}                         el otro jugador se fue

const http = require('http');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 8080;
const ROOM_TTL_MS = 30 * 60 * 1000;     // una sala sin segundo jugador se borra a los 30 min
const MAX_MESSAGE_BYTES = 8 * 1024;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // sin I ni O, para no confundirlas con 1 y 0

const rooms = new Map(); // code -> { host, guest, mode, createdAt }
const queues = { pvp: [], coop: [] }; // jugadores buscando partida, por modo (el primero de la cola es el que lleva más esperando)

const server = http.createServer((req, res) => {
  // Respuesta simple para que las plataformas de alojamiento comprueben que el servidor está vivo
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Puzzle Legends online · salas abiertas: ${rooms.size}\n`);
});
const wss = new WebSocketServer({ server, maxPayload: MAX_MESSAGE_BYTES });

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

function dequeue(ws) {
  for (const q of Object.values(queues)) {
    const i = q.indexOf(ws);
    if (i >= 0) q.splice(i, 1);
  }
}

function leave(ws) {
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
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    if (msg.t === 'find') {
      if (ws.room) leave(ws);
      dequeue(ws);
      const mode = msg.mode === 'coop' ? 'coop' : 'pvp';
      const queue = queues[mode];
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
