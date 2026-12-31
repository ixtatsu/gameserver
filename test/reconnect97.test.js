'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createRankedReconnect97,GRACE_MS}=require('../rankedReconnect97');
const {createRankedService}=require('../rankedService');
const {MemoryStore}=require('../store');
const flush=()=>new Promise(resolve=>setImmediate(resolve));

async function fixture({legacy=false}={}) {
  let time=1_000_000,manager,room;
  const store=new MemoryStore(),messages=new Map();
  function sock(name) { const ws={name,room:null,open:true,reconnectVersion97:1};messages.set(ws,[]);return ws; }
  function send(ws,msg) {
    if(!ws)return;
    ws=manager?.captureResult(ws,msg)||ws;
    while(ws.replacement97)ws=ws.replacement97;
    if(ws.open)messages.get(ws)?.push(msg);
  }
  const ranked=createRankedService({store,send,now:()=>time,pauseMs:(ws,at)=>manager.pausedDuration(ws,at),
    makeRoom:(host,guest)=>{room={host,guest,mode:'ranked',code:'TEST'};host.room=room;guest.room=room;manager.attach(room);return'TEST';}});
  manager=createRankedReconnect97({send,now:()=>time,replaceSocket:ranked.replaceSocket,canReconnect:ranked.canReconnect,
    onExpired:(r,missing)=>{for(const side of missing)ranked.closed(side==='a'?r.host:r.guest);r.host.room=null;r.guest.room=null;}});
  store.addAccount('ta','ua','CODEA','Ana',1000);store.addAccount('tb','ub','CODEB','Beto',1000);
  const a=sock('a'),b=sock('b');if(legacy)b.reconnectVersion97=0;
  await ranked.find(a,'ta');await ranked.find(b,'tb');
  ranked.began(a);manager.began(a);ranked.began(b);manager.began(b);
  const token=ws=>messages.get(ws).find(m=>m.t==='resumeTicket97')?.token;
  const get=(ws,t)=>messages.get(ws).filter(m=>m.t===t);
  return{a,b,store,ranked,manager,room,sock,get,token,
    advance(ms){time+=ms;manager.tick();ranked.tick();},
    close(ws){ws.open=false;return manager.closed(ws);},
    resume(old,received=0){const next=sock(old.name+'r');manager.message(next,{t:'resume97',token:token(old)||room.resume97.tokens[old.resumeSide97],received});return next;},
    ready(ws,sent=0,received=0){manager.message(ws,{t:'resumeReady97',sent,received});}
  };
}
const frame=(seq,u,c=[])=>({t:'relay',k:'in',seq97:seq,u,c});

test('V97 requires both peers; a legacy opponent retains the existing protocol',async()=>{
  const e=await fixture({legacy:true});assert.equal(e.room.resume97,undefined);assert.equal(e.token(e.a),undefined);
  assert.equal(e.close(e.a),false);
});
test('resume keeps original match identity, seed relay, account and result receipt',async()=>{
  const e=await fixture(),id=e.a.rankedMatch.id;
  assert.equal(e.close(e.a),true);assert.equal(e.get(e.b,'resumeWaiting97').length,1);
  e.advance(1200);const resumed=e.resume(e.a);assert.equal(resumed.rankedMatch.id,id);assert.equal(e.room.host,resumed);
  e.ready(resumed);assert.equal(e.get(e.b,'resumeContinue97').length,1);
  assert.equal(e.manager.closed(e.a),true);assert.equal(e.ranked._active.size,1);
  e.ranked.result(resumed,'me');e.ranked.result(e.b,'them');await flush();await flush();
  assert.equal(e.store.matches.size,1);assert.equal(e.store.players.get('CODEA').points,1025);
  e.ranked.result(resumed,'me');e.ranked.result(e.b,'them');await flush();
  assert.equal(e.store.players.get('CODEA').games,1);
});
test('unacknowledged inputs replay in sequence and duplicated retransmissions do not repeat swaps',async()=>{
  const e=await fixture();
  e.manager.message(e.a,frame(1,1,[[0,0,11,2,0]]));
  e.manager.message(e.a,frame(1,1,[[0,0,11,2,0]]));
  assert.equal(e.get(e.b,'relay').length,1);
  assert.equal(e.room.resume97.frames.a.size,1);
  e.close(e.b);e.manager.message(e.a,frame(2,3,[[2,1,10,3,0]]));
  const resumed=e.resume(e.b,0);
  assert.deepEqual(e.get(resumed,'relay').map(m=>m.seq97),[1,2]);
  e.manager.message(resumed,{t:'inputReceived97',seq:2});e.ready(resumed,0,2);
  assert.equal(e.room.resume97.frames.a.size,0);
  assert.equal(e.room.resume97.seq.a,2);
});
test('a lost sender ack resends safely and a sequence gap requests the missing frame',async()=>{
  const e=await fixture();
  e.manager.message(e.a,frame(1,1));e.close(e.a);
  const resumed=e.resume(e.a);
  assert.equal(e.get(resumed,'resumeAccepted97')[0].sentAck,1);
  e.manager.message(resumed,frame(3,5));assert.equal(e.get(resumed,'inputResend97')[0].after,1);
  e.manager.message(resumed,frame(1,1));e.manager.message(resumed,frame(2,3));e.manager.message(resumed,frame(3,5));
  assert.deepEqual(e.get(e.b,'relay').map(m=>m.seq97),[1,2,3]);
  e.ready(resumed,3,0);assert.equal(e.get(resumed,'resumeContinue97').length,1);
});
test('both peers disconnect and can recover together without extending the shared deadline',async()=>{
  const e=await fixture();e.close(e.a);e.advance(3000);e.close(e.b);
  assert.equal(e.room.resume97.deadline,1_000_000+GRACE_MS);
  const a=e.resume(e.a);e.ready(a);assert.equal(e.get(a,'resumeContinue97').length,0);
  const b=e.resume(e.b);e.ready(b);
  assert.equal(e.get(a,'resumeContinue97').length,1);assert.equal(e.get(b,'resumeContinue97').length,1);
  assert.equal(e.ranked._active.size,1);
});
test('one missing peer loses only after bounded grace and the established result window',async()=>{
  const e=await fixture();e.close(e.b);e.advance(GRACE_MS-1);
  assert.equal(e.store.matches.size,0);
  e.advance(2);assert.equal(e.get(e.a,'resumeExpired97')[0].own,false);
  e.advance(6000);await flush();await flush();
  assert.equal(e.store.players.get('CODEB').points,975);
  assert.equal(e.store.matches.size,1);assert.equal(e.manager._tokens.size,0);
});
test('both absent at expiry produces one review and no ranked currency or point gain',async()=>{
  const e=await fixture();e.close(e.a);e.close(e.b);e.advance(GRACE_MS+1);await flush();await flush();
  assert.equal(e.store.players.get('CODEA').points,1000);assert.equal(e.store.players.get('CODEB').points,1000);
  assert.equal([...e.store.matches.values()][0].status,'review');
});
test('two interruptions are allowed; a third cannot create an indefinite pause',async()=>{
  const e=await fixture();let current=e.a;
  for(let i=0;i<2;i++){e.close(current);e.advance(1000);current=e.resume(current);e.ready(current);}
  e.close(current);assert.equal(e.manager._tokens.size,0);
  assert.equal(e.get(e.b,'resumeExpired97').at(-1).reason,'limit');
});
test('invalid or expired tokens and invalid acknowledgements cannot replace another socket',async()=>{
  const e=await fixture(),intruder=e.sock('invalid'),id=e.a.rankedMatch.id;
  e.manager.message(intruder,{t:'resume97',token:'0'.repeat(64),received:0});
  assert.equal(e.get(intruder,'resumeRejected97').length,1);assert.equal(e.room.host,e.a);
  e.close(e.a);const invalid=e.resume(e.a,500);
  assert.equal(e.get(invalid,'resumeRejected97').length,1);assert.equal(e.a.rankedMatch.id,id);
  e.advance(GRACE_MS+1);const late=e.sock('late');
  e.manager.message(late,{t:'resume97',token:e.token(e.a),received:0});
  assert.equal(e.get(late,'resumeRejected97').length,1);
});
test('reconnect pauses cannot farm active reward time',async()=>{
  const e=await fixture();e.advance(20_000);e.close(e.a);e.advance(12_000);
  const resumed=e.resume(e.a);e.ready(resumed);e.advance(10_000);
  e.ranked.result(resumed,'me');e.ranked.result(e.b,'them');await flush();await flush();
  assert.equal([...e.store.matches.values()][0].rewardMeta.elapsed,30_000);
});
test('completed result can be delivered after disconnect without starting a new match',async()=>{
  const e=await fixture();
  e.ranked.result(e.a,'me');e.ranked.result(e.b,'them');await flush();await flush();
  const receipt=e.get(e.a,'rankedResult')[0];e.close(e.a);const resumed=e.resume(e.a);
  assert.deepEqual(e.get(resumed,'rankedResult')[0],receipt);
  assert.equal(e.store.matches.size,1);assert.equal(e.ranked._active.size,0);
});

test('an invalid acknowledgement cannot pause an active duel or consume its recovery budget',async()=>{
  const e=await fixture(),invalid=e.sock('invalid-ack');
  e.manager.message(invalid,{t:'resume97',token:e.token(e.a),received:500});
  assert.equal(e.get(invalid,'resumeRejected97').length,1);
  assert.equal(e.room.resume97.pausedAt,0);assert.equal(e.room.resume97.interruptions,0);
  assert.equal(e.room.resume97.offline.size,0);assert.equal(e.room.host,e.a);
});
