'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {WebSocket}=require('ws');
const {createServer97}=require('../server');
const {MemoryStore}=require('../store');

function client(url) {
  const ws=new WebSocket(url),messages=[],waiters=[];
  ws.on('message',raw=>{
    const message=JSON.parse(raw.toString());messages.push(message);
    for(const waiter of [...waiters]) if(waiter.type===message.t) {
      waiters.splice(waiters.indexOf(waiter),1);clearTimeout(waiter.timer);waiter.resolve(message);
    }
  });
  return {
    ws,messages,
    open:()=>new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);}),
    send:msg=>ws.send(JSON.stringify(msg)),
    next(type) {
      const found=messages.find(m=>m.t===type && !m.read97);
      if(found){found.read97=true;return Promise.resolve(found);}
      return new Promise((resolve,reject)=>{
        const waiter={type,resolve:m=>{m.read97=true;resolve(m);}};
        waiter.timer=setTimeout(()=>{waiters.splice(waiters.indexOf(waiter),1);reject(new Error('timeout: '+type));},4000);
        waiters.push(waiter);
      });
    }
  };
}

test('real WebSockets resume original ranked room and replay a lost input before continuing',{timeout:12000},async t=>{
  const store=new MemoryStore();
  store.addAccount('ta','ua','CODEA','Ana',1000);store.addAccount('tb','ub','CODEB','Beto',1000);
  const app=createServer97({store,port:0,host:'127.0.0.1'});
  t.after(()=>app.close());
  await new Promise(resolve=>app.listen(resolve));
  const url=`ws://127.0.0.1:${app.server.address().port}`;
  const a=client(url),b=client(url);await Promise.all([a.open(),b.open()]);
  a.send({t:'find',mode:'ranked',token:'ta',reconnect97:1});
  await a.next('searching');b.send({t:'find',mode:'ranked',token:'tb',reconnect97:1});
  const ticket=await b.next('resumeTicket97');await Promise.all([a.next('matched'),b.next('matched')]);
  const room=[...app.rooms.values()][0],matchId=room.host.rankedMatch.id;
  a.send({t:'relay',k:'start',seed:97,hh:'VIENA',gh:'GOLEM'});
  assert.equal((await b.next('relay')).seed,97);
  a.send({t:'began'});b.send({t:'began'});
  a.send({t:'heartbeat97'});b.send({t:'heartbeat97'});
  await Promise.all([a.next('heartbeat97'),b.next('heartbeat97')]);
  a.send({t:'relay',k:'in',seq97:1,u:1,c:[[0,0,11,2,0]]});
  await a.next('inputAck97');
  const first=await b.next('relay');assert.equal(first.seq97,1);
  // Simulate losing the receiver acknowledgement and then its transport.
  b.ws.terminate();await a.next('resumeWaiting97');
  const resumed=client(url);await resumed.open();
  resumed.send({t:'resume97',token:ticket.token,received:0});
  assert.equal((await resumed.next('resumeAccepted97')).sentAck,0);
  const replay=await resumed.next('relay');assert.deepEqual(replay.c,[[0,0,11,2,0]]);
  await resumed.next('resumeReplayEnd97');
  resumed.send({t:'inputReceived97',seq:1});resumed.send({t:'resumeReady97',sent:0,received:1});
  await Promise.all([a.next('resumeContinue97'),resumed.next('resumeContinue97')]);
  assert.equal(app.rooms.size,1);assert.equal(room.guest.rankedMatch.id,matchId);
  assert.equal(resumed.messages.filter(m=>m.t==='relay' && m.k==='start').length,0);
  assert.equal(room.resume97.frames.a.size,0);
  a.send({t:'result',w:'me'});resumed.send({t:'result',w:'them'});
  const result=await resumed.next('rankedResult');assert.equal(result.outcome,'loss');
  assert.equal(store.matches.size,1);assert.equal(store.players.get('CODEA').points,1025);
  resumed.send({t:'result',w:'them'});a.send({t:'result',w:'me'});
  a.send({t:'heartbeat97'});await a.next('heartbeat97');
  assert.equal(store.players.get('CODEA').games,1);
});
