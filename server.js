// Servidor de salas de Puzzle Legends.
// Empareja a dos jugadores con un código de 4 letras y reenvía entre ellos los mensajes "relay".
// No conoce las reglas del juego: cada teléfono simula la partida y aquí solo se intercambian los movimientos.
//
// Protocolo (JSON, un objeto por mensaje WebSocket):
//   cliente -> servidor   {"t":"find","mode":"pvp"|"coop","boss":"MANTIS"}  busca partida sola (en COOP solo con quien eligió el mismo jefe)    -> {"t":"searching"} y, al encontrar a alguien,
//                                                                {"t":"matched","role":"host"|"guest"} (el que llevaba más tiempo esperando es "host")
//                         {"t":"find","mode":"ranked","token":"<ID token de Firebase>"}  busca partida de Ranking (ver rankedService.js)
//                         {"t":"began"} / {"t":"result","w":"me"|"them"|"draw"} / {"t":"forfeit"} / {"t":"peerGoneAck"}   solo en Ranking: empezó, cómo terminó, abandono, "ya sé que el otro se fue"
//   servidor -> cliente   {"t":"rankedResult","outcome":"win|loss|draw|abandon|disconnect|review|void|pending","delta":25,"points":525,"reward":{"gold":140,"crystals":2,"items":[]}}
//                         {"t":"cancel"}                          deja de buscar
//                         {"t":"create","mode":"pvp"|"coop"}     crea una sala con código (para jugar con un amigo) -> {"t":"created","code":"ABCD"}
//                         {"t":"join","code":"ABCD","mode":"pvp"} entra en una sala      -> {"t":"joined"} (y al anfitrión {"t":"peer"})
//                         {"t":"relay", ...}                       se reenvía tal cual al otro jugador
//   servidor -> cliente   {"t":"error","msg":"..."}               código inexistente, sala llena, modo distinto...
//                         {"t":"peerLeft"}                         el otro jugador se fue

const http = require('http');
const {seasonSnapshot120} = require('./season120');
const { WebSocketServer } = require('ws');
const { createRankedService, TICK_MS } = require('./rankedService');
const { FirebaseStore } = require('./store');
const { createRankedReconnect97 } = require('./rankedReconnect97');
const {PROTOCOL_VERSION, validateMessage101, TokenBucket101, AccountQuota101} = require('./protocol101');
const {createAppCheckVerifier101} = require('./appCheck101');
const {createSocialService101} = require('./socialService101');
const {createGiftService134} = require('./giftService134');
function createServer97(options = {}) {
let reconnect97 = null;
let draining = false;
let closing = null;
const metrics = Object.create(null);
const metric = name => { metrics[name] = (metrics[name] || 0) + 1; };
const bounded = (value, fallback, min, max) => Number.isFinite(Number(value)) ? Math.max(min, Math.min(max, Math.floor(Number(value)))) : fallback;

const PORT = options.port ?? process.env.PORT ?? 8080;
const ROOM_TTL_MS = 30 * 60 * 1000;     // una sala sin segundo jugador se borra a los 30 min
const MAX_MESSAGE_BYTES = 8 * 1024;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // sin I ni O, para no confundirlas con 1 y 0
const limits = {
  connections:bounded(options.maxConnections ?? process.env.MAX_CONNECTIONS,512,2,100_000),
  perIp:bounded(options.maxConnectionsPerIp ?? process.env.MAX_CONNECTIONS_PER_IP,64,2,10_000),
  bufferedBytes:bounded(options.maxBufferedBytes ?? process.env.MAX_BUFFERED_BYTES,256*1024,1024,16*1024*1024),
  messagesPerSecond:bounded(options.messagesPerSecond ?? process.env.MESSAGES_PER_SECOND,120,10,1000),
  messageBurst:bounded(options.messageBurst ?? process.env.MESSAGE_BURST,240,10,2000)
};
const connectionsByIp = new Map();
const globalMessages = new TokenBucket101(20_000,10_000);
const requireRanked = options.requireRanked ?? process.env.REQUIRE_RANKED === 'true';
const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === 'true';
const socialEnabled = options.socialApiEnabled ?? process.env.SOCIAL_API_ENABLED === 'true';
const giftEnabled134 = options.giftApiEnabled ?? process.env.GIFT_API_ENABLED !== 'false';
const httpBudget = new AccountQuota101({capacity:30,perMinute:30});

const rooms = new Map(); // code -> { host, guest, mode, createdAt }
// Jugadores buscando partida, una cola por modo y, en COOP, por jefe elegido ("coop:MANTIS"): solo se empareja a quienes eligieron el mismo.
// El primero de cada cola es el que lleva más esperando.
const queues = new Map();

const server = http.createServer((req, res) => {
  const path = req.url?.split('?')[0];
  // Server-authoritative calendar anchor for offline monthly Tower and Awakening quotas.
  // Does NOT prove the outcome of a local battle, nor grant any reward itself.
  if (path === '/v1/season' && req.method === 'GET') {
    res.writeHead(200, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',
      'Access-Control-Allow-Origin':'*'});
    return res.end(JSON.stringify(seasonSnapshot120()));
  }

  if (path === '/v1/gifts/redeem' && req.method === 'POST') {
    handleGift134(req,res).catch(error=>{
      if(res.writableEnded||res.destroyed)return;
      res.writeHead(error.message==='json'?400:503,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify({ok:false,reason:error.message==='json'?'invalid':'offline'}));
    });
    return;
  }

  if (path === '/v1/social' && req.method === 'POST') {
    handleSocial101(req,res).catch(error=>{
      if(res.writableEnded || res.destroyed)return;
      const invalid=error.message==='json';
      res.writeHead(invalid?400:503,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify({ok:false,reason:invalid?'invalid':'offline'}));
    });
    return;
  }
  const rankedHealth = ranked.health();
  if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
  if (!['/','/healthz','/readyz','/readyz/ranked'].includes(path)) { res.writeHead(404); return res.end(); }
  const ready = !draining && appCheck.configured && (!socialEnabled || !!social) && (!requireRanked || rankedHealth.ready);
  const status = path === '/readyz/ranked' ? (!draining && rankedHealth.ready && appCheck.configured ? 200 : 503) : path === '/readyz' ? (ready ? 200 : 503) : 200;
  res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify({service:'puzzle-legends-online',protocol101:PROTOCOL_VERSION,
    live:true,ready,draining,rooms:rooms.size,connections:wss.clients.size,
    ranked:{...rankedHealth,verification:'client-report'},socialApi101:!!social,giftsApi134:!!gifts134,appCheck:appCheck.mode,metrics}));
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
  if (!ws) return;
  if (reconnect97) ws = reconnect97.captureResult(ws,obj);
  // Each interruption may need several replacement transports before the bounded grace expires.
  while (ws.replacement97) ws = ws.replacement97;
  if (ws.readyState === ws.OPEN) {
    if (ws.bufferedAmount > limits.bufferedBytes) {
      metric('slow_client_closed'); ws.close(1013,'Conexión demasiado lenta');
      const timeout = setTimeout(()=>ws.terminate(),1000); timeout.unref();
      return;
    }
    ws.send(JSON.stringify(obj));
  }
}

// Ranking: solo disponible con Firebase configurado (FIREBASE_SERVICE_ACCOUNT y FIREBASE_DATABASE_URL), porque los puntos
// solo se entregan cuando el servidor valida el resultado y lo guarda en Firebase.
let rankedStore = options.store ?? null;
if (!Object.hasOwn(options,'store')) {
  try { rankedStore = FirebaseStore.fromEnv(); } catch (e) { console.error('Firebase no se pudo iniciar; el Ranking queda desactivado:', e.message); }
  if (!rankedStore) console.log('Ranking desactivado: faltan FIREBASE_SERVICE_ACCOUNT y FIREBASE_DATABASE_URL.');
}
const appCheck = createAppCheckVerifier101({store:rankedStore,mode:options.appCheckMode ?? process.env.APP_CHECK_MODE ?? 'off',metric});
const social = socialEnabled && rankedStore ? createSocialService101({store:rankedStore}) : null;
const gifts134 = giftEnabled134 && rankedStore ? createGiftService134({store:rankedStore}) : null;
const giftHttpBudget134 = new AccountQuota101({capacity:12,perMinute:12});
async function handleGift134(req,res) {
  const reply=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
  if(!gifts134||draining)return reply(503,{ok:false,reason:'offline'});
  const address=trustProxy&&typeof req.headers['x-forwarded-for']==='string'?req.headers['x-forwarded-for'].split(',')[0].trim():req.socket.remoteAddress;
  if(!giftHttpBudget134.take(address||'unknown'))return reply(429,{ok:false,reason:'rate'});
  const bearer=req.headers.authorization;
  if(typeof bearer!=='string'||!bearer.startsWith('Bearer ')||bearer.length>7100)return reply(401,{ok:false,reason:'auth'});
  const body=await new Promise((resolve,reject)=>{
    const parts=[];let bytes=0;
    req.setTimeout(10_000,()=>{reject(new Error('timeout'));req.destroy();});
    req.on('data',part=>{bytes+=part.length;if(bytes>256){reject(new Error('json'));req.destroy();}else parts.push(part);});
    req.on('error',reject);req.on('aborted',()=>reject(new Error('aborted')));
    req.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));}catch{reject(new Error('json'));}});
  });
  if(!body||typeof body!=='object'||Array.isArray(body)||typeof body.code!=='string')
    return reply(400,{ok:false,reason:'invalid'});
  let uid;
  try {await appCheck.verify(req.headers['x-firebase-appcheck']);uid=await rankedStore.verifyToken(bearer.slice(7));}
  catch {return reply(401,{ok:false,reason:'auth'});}
  const result=await gifts134.redeem(uid,body.code);
  metric(result.ok?'gift134_success':'gift134_rejected');
  return reply(result.reason==='rate'?429:200,result);
}

async function handleSocial101(req,res) {
  const answer=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(body));};
  if(!social)return answer(404,{ok:false,reason:'unavailable'});
  if(draining)return answer(503,{ok:false,reason:'offline'});
  const address=trustProxy&&typeof req.headers['x-forwarded-for']==='string'?req.headers['x-forwarded-for'].split(',')[0].trim():req.socket.remoteAddress;
  if(!httpBudget.take(address||'unknown'))return answer(429,{ok:false,reason:'rate'});
  const authorization=req.headers.authorization;
  if(typeof authorization!=='string'||!authorization.startsWith('Bearer ')||authorization.length>7100)return answer(401,{ok:false,reason:'offline'});
  const body=await new Promise((resolve,reject)=>{
    const parts=[];let bytes=0;
    req.setTimeout(10_000,()=>{reject(new Error('timeout'));req.destroy();});
    req.on('data',chunk=>{bytes+=chunk.length;if(bytes>2048){reject(new Error('too_large'));req.destroy();}else parts.push(chunk);});
    req.on('error',reject);req.on('aborted',()=>reject(new Error('aborted')));
    req.on('end',()=>{try{resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));}catch{reject(new Error('json'));}});
  });
  if(!body||Array.isArray(body)||typeof body!=='object')return answer(400,{ok:false,reason:'invalid'});
  let uid;
  try {await appCheck.verify(req.headers['x-firebase-appcheck']);uid=await rankedStore.verifyToken(authorization.slice(7));}
  catch{return answer(401,{ok:false,reason:'offline'});}
  const result=await social.execute(uid,body.action,body.target);
  metric(result.ok?'social_success':'social_rejected');
  return answer(200,result);
}
const ranked = createRankedService({
  store: rankedStore,
  send,
  makeRoom: (host, guest) => {
    const code = newCode() || ('R' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
    const room = { code, host, guest, mode: 'ranked', createdAt: Date.now() };
    rooms.set(code, room);
    host.room = room; guest.room = room;
    reconnect97?.attach(room);
    return code;
  },
  ping: (ws) => { ws.pingAt = Date.now(); try { ws.ping(); } catch (_) {} },
  rtt: (ws) => ws.rtt || 0,
  pauseMs: (ws,through) => reconnect97?.pausedDuration(ws,through) || 0,
  log: (...a) => console.error('[ranking]', ...a),
});
reconnect97 = createRankedReconnect97({
  send, replaceSocket: ranked.replaceSocket, canReconnect: ranked.canReconnect,
  onExpired: (room, missing) => {
    // Mark simultaneous missing peers before the legacy result window evaluates them.
    for (const side of missing) ranked.closed(side === 'a' ? room.host : room.guest);
    room.host.room = null; room.guest.room = null; rooms.delete(room.code);
  }
});
const rankedTimer97=setInterval(() => { reconnect97.tick(); ranked.tick(); }, TICK_MS);
if(rankedStore)ranked.repair().catch(e=>console.error('[ranking] Comprobación inicial:',e.message));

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
  reconnect97.remove(room);
  rooms.delete(room.code);
}

wss.on('connection', (ws, req) => {
  // Only trust forwarded addresses when the deployment explicitly controls its proxy.
  const forwarded = trustProxy && req.headers['x-forwarded-for'];
  const ip = (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : req.socket.remoteAddress) || 'unknown';
  const count = connectionsByIp.get(ip) || 0;
  if (wss.clients.size > limits.connections || count >= limits.perIp) {
    metric('connection_limit'); ws.close(1013,'Servidor ocupado'); return;
  }
  connectionsByIp.set(ip,count+1);
  ws.once('close',()=>{ const left=(connectionsByIp.get(ip)||1)-1; if(left)connectionsByIp.set(ip,left);else connectionsByIp.delete(ip); });
  const budget = new TokenBucket101(limits.messageBurst,limits.messagesPerSecond);
  const controlBudget = new TokenBucket101(12,0.5);
  let violations = 0;
  let verified = appCheck.mode === 'off';
  let verifying = false;
  const pendingMessages = [];
  const deny = (code, message) => {
    metric(code); send(ws,{t:'error',code,msg:message});
    if (++violations >= 3) ws.close(1008,'Mensajes no válidos');
  };
  ws.isAlive = true;
  ws.room = null;
  ws.on('pong', () => { ws.isAlive = true; if (ws.pingAt) { const ms = Date.now() - ws.pingAt; ws.rtt = ws.rtt ? Math.round((ws.rtt * 3 + ms) / 4) : ms; ws.pingAt = 0; } });

  function handle(data, isBinary) {
    if (!budget.take() || !globalMessages.take()) return deny('message_rate','Demasiados mensajes. Espera un momento.');
    if (isBinary) return deny('invalid_message','Se esperaba un mensaje JSON.');
    let msg;
    try { msg = JSON.parse(data.toString()); } catch (_) { return deny('invalid_message','Mensaje no válido.'); }
    const invalid = validateMessage101(msg);
    if (invalid) return deny(invalid,'Mensaje o versión de protocolo no válido.');
    if (['find','join','create'].includes(msg.t)) {
      if (draining) return send(ws,{t:'error',code:'maintenance',msg:'Servidor en mantenimiento. Vuelve en unos momentos.'});
      if (!controlBudget.take()) return deny('control_rate','Has realizado muchas búsquedas. Espera un momento.');
    }
    if (msg.t === 'relay') {
      if (!ws.room) return;
      if (msg.k === 'start' && ws.room.host !== ws) return deny('invalid_host','Solo el anfitrión puede iniciar esta partida.');
    }
    if (reconnect97.message(ws,msg)) return;

    if (msg.t === 'find' && msg.mode === 'ranked') {
      if (ws.room) leave(ws);
      dequeue(ws);
      ws.reconnectVersion97 = msg.reconnect97 === 1 ? 1 : 0;
      return ranked.find(ws, msg.token);
    }

    if (msg.t === 'began') { ranked.began(ws); reconnect97.began(ws); return; }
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
  }
  ws.on('message',(data,isBinary)=>{
    if (verified) return handle(data,isBinary);
    // Bounded pending data while the one handshake attestation is checked.
    if (pendingMessages.length >= 4) { ws.close(1008,'Espera la verificación'); return; }
    pendingMessages.push([data,isBinary]);
    if (verifying) return;
    verifying=true;
    appCheck.verify(req.headers['x-firebase-appcheck']).then(()=>{
      if (ws.readyState !== ws.OPEN) return;
      verified=true;
      for (const args of pendingMessages.splice(0)) handle(...args);
    }).catch(()=>{ metric('app_check_rejected'); ws.close(1008,'No se pudo verificar la aplicación'); });
  });

  const dropped = () => { if (!reconnect97.closed(ws)) leave(ws); };
  ws.on('close', dropped);
  ws.on('error', dropped);
});

// Cada 5 s se comprueba que los jugadores siguen ahí; también mantiene viva la conexión a través de proxys
const heartbeatTimer97=setInterval(() => {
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
}, 5000);

return {
  server,wss,ranked,reconnect97,rooms,
  listen(callback) { return server.listen(PORT,options.host,callback); },
  health() { return {draining,ranked:ranked.health(),metrics:{...metrics}}; },
  async drain({timeoutMs=30_000}={}) {
    draining=true; ranked.drain();
    for(const q of queues.values())for(const ws of q)send(ws,{t:'error',code:'maintenance',msg:'Servidor en mantenimiento. La búsqueda se ha cancelado.'});
    queues.clear();
    const deadline=Date.now()+Math.max(0,timeoutMs);
    while(Date.now()<deadline) {
      const h=ranked.health();
      const casual=[...rooms.values()].some(r=>r.mode!=='ranked' && r.guest);
      if(!h.active&&!h.settling&&!casual)break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    await ranked.voidActive('maintenance');
    return this.close();
  },
  close() {
    if (closing) return closing;
    draining=true;
    clearInterval(rankedTimer97);clearInterval(heartbeatTimer97);
    for(const ws of wss.clients)ws.terminate();
    closing=new Promise(resolve=>wss.close(()=>server.close(resolve)));
    return closing;
  }
};
}
if(require.main===module) {
  const app=createServer97();
  app.listen(()=>console.log(`Servidor de Puzzle Legends escuchando en el puerto ${app.server.address().port}`));
  let ending=false;
  for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{
    if(ending)return;ending=true;
    app.drain({timeoutMs:30_000}).then(()=>{process.exitCode=0;}).catch(e=>{console.error('Cierre incompleto:',e.message);process.exitCode=1;});
  });
}
module.exports={createServer97};
