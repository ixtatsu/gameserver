'use strict';
// Integration test of the HTTP endpoint without starting a WebSocket client.
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const Module=require('node:module');
const realLoad=Module._load;
class EmptyWebSocketServer extends EventEmitter {
  constructor(){super();this.clients=new Set();}
  close(done){done?.();}
}
// The real deployment uses the ws module from package.json. The HTTP gift
// endpoint does not depend on any WebSocket operation, so use a no-op for tests.
Module._load=function(name,parent,main){
  if(name==='ws')return {WebSocketServer:EmptyWebSocketServer};
  return realLoad.apply(this,arguments);
};
const {createServer97}=require('../server');
Module._load=realLoad;
const {MemoryStore}=require('../store');
const {giftCodeHash134}=require('../giftService134');

async function start(t){
  const store=new MemoryStore();
  store.tokens.set('validtoken','userA');
  store.tokens.set('other','userB');
  const code='TESTGIFT1342';
  store.giftCodes134.set(giftCodeHash134(code),{
    active:true,uses:0,maxUses:1,reward:{gold:200,crystals:10,tickets:2},startsAt:0,expiresAt:0
  });
  const app=createServer97({store,port:0,host:'127.0.0.1',appCheckMode:'off'});
  t.after(()=>app.close());
  await new Promise(resolve=>app.listen(resolve));
  return {url:`http://127.0.0.1:${app.server.address().port}`,store,code};
}
function request(url,code,token){
  return fetch(url+'/v1/gifts/redeem',{
    method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:`Bearer ${token}`}:{})},
    body:JSON.stringify({code})
  });
}
test('HTTP gift endpoint requires auth and issues exactly one backend receipt',async t=>{
  const {url,store,code}=await start(t);
  assert.equal((await request(url,code,null)).status,401);
  assert.equal(store.giftCodes134.get(giftCodeHash134(code)).uses,0);
  const r1=await request(url,code,'validtoken');
  assert.equal(r1.status,200);const first=await r1.json();
  assert.equal(first.ok,true);assert.equal(first.already,false);
  assert.equal(first.reward.tickets,2);
  const r2=await request(url,code,'validtoken');
  const again=await r2.json();
  assert.equal(again.ok,true);assert.equal(again.already,true);
  assert.equal(again.receiptId,first.receiptId);
  const r3=await request(url,code,'other');
  const other=await r3.json();
  assert.equal(other.reason,'exhausted');
  assert.equal(store.giftCodes134.get(giftCodeHash134(code)).uses,1);
});
test('no Firebase store means no gift redemption service',async t=>{
  const app=createServer97({store:null,port:0,host:'127.0.0.1'});
  t.after(()=>app.close());await new Promise(resolve=>app.listen(resolve));
  const url=`http://127.0.0.1:${app.server.address().port}`;
  assert.equal((await request(url,'TESTGIFT1342','validtoken')).status,503);
});

test('HTTP endpoint returns the special ticket reward from database, not a client-side code table',async t=>{
  const {url,store}=await start(t);
  const code='SPECIALTICKET144';
  store.giftCodes134.set(giftCodeHash134(code),{
    active:true,uses:0,maxUses:5,reward:{awakeningTickets:1},startsAt:0,expiresAt:0
  });
  const result=await request(url,code,'validtoken');
  assert.equal(result.status,200);
  const data=await result.json();
  assert.deepEqual(data.reward,{gold:0,crystals:0,tickets:0,awakeningTickets:1});
});
