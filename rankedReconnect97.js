'use strict';
const { randomBytes } = require('node:crypto');

const GRACE_MS = 15_000;
const TOTAL_BUDGET_MS = 30_000;
const MAX_INTERRUPTS = 2;
const MAX_PENDING = 2048;

/** In-memory transport continuity only. RankedService remains the sole result/reward authority. */
function createRankedReconnect97({ send, replaceSocket, canReconnect, onExpired, now = Date.now }) {
  const tokens = new Map();
  const rooms = new Set();
  const sideOf = (room, ws) => room.host === ws ? 'a' : room.guest === ws ? 'b' : null;
  const socket = (room, side) => side === 'a' ? room.host : room.guest;
  const other = side => side === 'a' ? 'b' : 'a';
  const inform = (room, msg) => { send(room.host, msg); send(room.guest, msg); };

  function attach(room) {
    if (room.mode !== 'ranked' || room.host?.reconnectVersion97 !== 1 || room.guest?.reconnectVersion97 !== 1) return false;
    const state = room.resume97 = {
      tokens: { a: randomBytes(32).toString('hex'), b: randomBytes(32).toString('hex') },
      offline: new Set(), syncing: new Set(), started: new Set(),
      seq: { a: 0, b: 0 }, limit: { a: 0, b: 0 }, ack: { a: 0, b: 0 },
      frames: { a: new Map(), b: new Map() }, pausedAt: 0, deadline: 0,
      usedMs: 0, interruptions: 0, intervals: [], settling: false, final: {}, finishedAt: 0, retired: false
    };
    rooms.add(room);
    for (const side of ['a', 'b']) {
      const ws = socket(room, side);
      ws.resumeRoom97 = room; ws.resumeSide97 = side;
      tokens.set(state.tokens[side], { room, side });
      send(ws, { t: 'resumeTicket97', token: state.tokens[side], graceMs: GRACE_MS, maxInterrupts: MAX_INTERRUPTS });
    }
    return true;
  }

  function remove(room) {
    if (!room?.resume97) return;
    const state = room.resume97;
    state.retired = true;
    tokens.delete(state.tokens.a); tokens.delete(state.tokens.b); rooms.delete(room);
  }

  function expire(room, reason = 'timeout') {
    const state = room.resume97;
    if (!state || state.retired) return;
    const missing = new Set([...state.offline, ...state.syncing]);
    if(state.intervals.length && !state.intervals.at(-1).end) state.intervals.at(-1).end=now();
    remove(room);
    for (const side of ['a', 'b']) send(socket(room, side), {
      t: 'resumeExpired97', own: missing.has(side), reason
    });
    onExpired(room, [...missing]);
  }

  function pause(room, side) {
    const state = room.resume97;
    state.offline.add(side); state.syncing.delete(side);
    if (!state.pausedAt) {
      state.interruptions++;
      state.pausedAt = now();
      state.intervals.push({start:now(),end:null});
      state.deadline = now() + Math.min(GRACE_MS, TOTAL_BUDGET_MS - state.usedMs);
      if (state.interruptions > MAX_INTERRUPTS || state.deadline <= now()) { expire(room, 'limit'); return; }
    }
    inform(room, { t: 'resumeWaiting97', remainingMs: Math.max(0, state.deadline - now()) });
  }

  function closed(ws) {
    if (ws.replaced97) return true; // late close/error from an obsolete transport
    const room = ws.room, state = room?.resume97;
    if (!state || state.retired || state.started.size !== 2) return false;
    const side = sideOf(room, ws);
    if (!side) return true;
    if (state.offline.has(side)) return true;
    pause(room, side);
    return true;
  }

  function began(ws) {
    const room = ws.room;
    if (room?.resume97) { const side = sideOf(room, ws); if (side) room.resume97.started.add(side); }
  }

  function captureResult(ws, payload) {
    const room = ws.resumeRoom97, side = ws.resumeSide97;
    if (payload.t === 'rankedResult' && room?.resume97 && side) {
      room.resume97.final[side] = payload;
      room.resume97.finishedAt ||= now();
    }
    // Settlement may finish after a reconnect replaced its originally captured socket.
    return ws.replacement97 || ws;
  }

  function acknowledge(room, side, received) {
    const state = room.resume97, source = other(side);
    if (!Number.isSafeInteger(received) || received < 0 || received > state.seq[source]) return false;
    state.ack[source] = Math.max(state.ack[source], received);
    for (const seq of state.frames[source].keys()) if (seq <= received) state.frames[source].delete(seq);
    return true;
  }

  function resume(ws, token, received = 0) {
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
      send(ws, { t: 'resumeRejected97' }); return false;
    }
    const found = tokens.get(token);
    if (!found) { send(ws, { t: 'resumeRejected97' }); return false; }
    const { room, side } = found, state = room.resume97;
    if (state.retired || state.started.size !== 2 || (state.deadline && now() >= state.deadline) || ws.room) {
      if (state.deadline && now() >= state.deadline) expire(room);
      send(ws, { t: 'resumeRejected97' }); return false;
    }
    const old = socket(room, side);
    if (!Number.isSafeInteger(received) || received<0 || received>state.seq[other(side)]) {
      send(ws,{t:'resumeRejected97'});return false;
    }
    if (!state.pausedAt) pause(room, side);
    if (state.retired) { send(ws, { t: 'resumeRejected97' }); return false; }
    if (!state.final[side] && !replaceSocket(old, ws)) {
      // The authority may already be persisting its result. Keep the socket redirect alive
      // for that immutable result instead of restarting or issuing another match.
      if(canReconnect(old)) { send(ws,{t:'resumeRejected97'});return false; }
      state.settling=true;
    }
    acknowledge(room, side, received);
    old.replaced97 = true; old.replacement97 = ws; old.room = null;
    ws.room = room; ws.resumeRoom97 = room; ws.resumeSide97 = side; ws.reconnectVersion97 = 1;
    if (side === 'a') room.host = ws; else room.guest = ws;
    state.offline.delete(side); state.syncing.add(side);
    send(ws, { t: 'resumeAccepted97', sentAck: state.seq[side], remainingMs: Math.max(0,state.deadline-now()) });
    for (const frame of state.frames[other(side)].values()) send(ws, frame);
    send(ws, { t: 'resumeReplayEnd97' });
    if (state.final[side]) send(ws, state.final[side]);
    return true;
  }

  function input(ws, msg) {
    const room = ws.room, state = room?.resume97;
    if (!state || state.retired) return false;
    const side = sideOf(room, ws);
    if (!side || state.offline.has(side)) return true;
    const seq = msg.seq97, limit = msg.u, cmds = msg.c;
    if (!Number.isSafeInteger(seq) || seq <= 0) return true;
    if (seq <= state.seq[side]) { send(ws,{t:'inputAck97',seq:state.seq[side]}); return true; }
    if (seq !== state.seq[side] + 1) { send(ws,{t:'inputResend97',after:state.seq[side]}); return true; }
    if (!Number.isSafeInteger(limit) || limit < state.limit[side] || limit > state.limit[side] + 600 ||
        limit > 10_000_000 || !Array.isArray(cmds) || cmds.length > 16 || cmds.some(c =>
          !Array.isArray(c) || c.length !== 5 || c.some(n => !Number.isSafeInteger(n) || n < 0 || n > 10_000_000) ||
          c[0] < state.limit[side] || c[0] >= limit || c[1] > 2 || c[2] > 15 || c[3] > 5)) return true;
    if (state.frames[side].size >= MAX_PENDING) { pause(room, other(side)); expire(room,'buffer'); return true; }
    const frame={t:'relay',k:'in',seq97:seq,u:limit,c:cmds};
    state.seq[side]=seq;state.limit[side]=limit;state.frames[side].set(seq,frame);
    send(socket(room,other(side)),frame);
    send(ws,{t:'inputAck97',seq});
    return true;
  }

  function message(ws, msg) {
    if (msg.t === 'resume97') { resume(ws,msg.token,msg.received); return true; }
    if (msg.t === 'heartbeat97') { send(ws,{t:'heartbeat97'}); return true; }
    const room=ws.room,state=room?.resume97,side=room&&sideOf(room,ws);
    if (!state || state.retired || !side) return false;
    if (msg.t === 'inputReceived97') { acknowledge(room,side,msg.seq);return true; }
    if (msg.t === 'resumeReady97') {
      if (!acknowledge(room,side,msg.received) || msg.sent !== state.seq[side] || state.offline.has(side)) return true;
      state.syncing.delete(side);
      if (!state.offline.size && !state.syncing.size && state.pausedAt && !state.settling) {
        state.usedMs+=Math.max(500,now()-state.pausedAt);
        state.intervals.at(-1).end=now();state.pausedAt=0;state.deadline=0;
        inform(room,{t:'resumeContinue97'});
      }
      return true;
    }
    return msg.t==='relay' && msg.k==='in' ? input(ws,msg) : false;
  }

  function tick() {
    for (const room of [...rooms]) {
      const s=room.resume97;
      if(s.deadline && now()>=s.deadline) expire(room);
      else if(s.finishedAt && now()-s.finishedAt>=60_000) remove(room);
    }
  }
  function pausedDuration(ws, through=now()) {
    return (ws.resumeRoom97?.resume97?.intervals || []).reduce((sum,p)=>sum+Math.max(0,Math.min(p.end || now(),through)-p.start),0);
  }
  return {attach,remove,closed,began,captureResult,message,tick,pausedDuration,_tokens:tokens,_rooms:rooms};
}
module.exports={createRankedReconnect97,GRACE_MS,TOTAL_BUDGET_MS,MAX_INTERRUPTS,MAX_PENDING};
