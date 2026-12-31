'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {validateMessage101,TokenBucket101,AccountQuota101}=require('../protocol101');
const {createAppCheckVerifier101}=require('../appCheck101');
const {createRankedService}=require('../rankedService');
const {MemoryStore}=require('../store');
const flush=()=>new Promise(setImmediate);

test('V100 and V101 handshakes remain compatible; unsupported protocol and malformed heroes are rejected',()=>{
  assert.equal(validateMessage101({t:'find',mode:'ranked',token:'test',reconnect97:1}),null);
  assert.equal(validateMessage101({t:'find',mode:'ranked',token:'test',protocol101:1}),null);
  assert.equal(validateMessage101({t:'find',mode:'ranked',token:'test',protocol101:999}),'protocol_version');
  assert.equal(validateMessage101({t:'relay',k:'start',seed:1,hh:'VIENA',gh:'GOLEM'}),null);
  assert.equal(validateMessage101({t:'relay',k:'start',seed:1,hh:'NOT_A_HERO',gh:'GOLEM'}),'invalid_start');
  assert.equal(validateMessage101({t:'find',mode:'coop',boss:'MANTIS'}),null);
  assert.equal(validateMessage101({t:'relay',k:'ready',hero:'VIENA',boss:''}),null);
});

test('input schema bounds coordinates, command counts and sequences without discarding valid frames',()=>{
  const m={t:'relay',k:'in',seq97:1,u:5,c:[[3,0,11,2,0]]};
  assert.equal(validateMessage101(m),null);
  assert.equal(validateMessage101({...m,c:[[3,0,11,6,0]]}),'invalid_input');
  assert.equal(validateMessage101({...m,c:[[5,0,11,2,0]]}),'invalid_input');
  assert.equal(validateMessage101({...m,c:Array(65).fill([3,0,11,2,0])}),'invalid_input');
  assert.equal(validateMessage101({t:'resume97',token:'a'.repeat(64),received:0}),null);
  assert.equal(validateMessage101({t:'resume97',token:'a'.repeat(64),received:-1}),'invalid_resume');
});

test('token buckets refill, bound state and resist clock rollback',()=>{
  let time=10_000;const bucket=new TokenBucket101(2,1,()=>time);
  assert.equal(bucket.take(),true);assert.equal(bucket.take(),true);assert.equal(bucket.take(),false);
  time+=1000;assert.equal(bucket.take(),true);time-=5000;assert.equal(bucket.take(),false);
  const quota=new AccountQuota101({capacity:1,perMinute:1,maxEntries:1,now:()=>time});
  assert.equal(quota.take('a'),true);assert.equal(quota.take('b'),false);
  time+=11*60_000;assert.equal(quota.take('b'),true);assert.equal(quota.accounts.size,1);
});

test('cancel during pending authentication cannot enqueue or notify later',async()=>{
  const store=new MemoryStore();store.addAccount('token','uid','CODE','Name');
  let release;store.verifyToken=()=>new Promise(resolve=>{release=resolve;});
  const sent=[],service=createRankedService({store,send:(_,m)=>sent.push(m),makeRoom:()=>{}}),ws={};
  const search=service.find(ws,'token');service.dequeue(ws);release('uid');await search;
  assert.equal(service._waiting.size,0);assert.equal(ws.rankedBusy,false);assert.equal(sent.length,0);
});

test('cancelled request cannot clear or complete a newer search on the same socket',async()=>{
  const store=new MemoryStore();store.addAccount('token','uid','CODE','Name');
  const releases=[];store.verifyToken=()=>new Promise(resolve=>releases.push(resolve));
  const sent=[],service=createRankedService({store,send:(_,m)=>sent.push(m),makeRoom:()=>{}}),ws={};
  const old=service.find(ws,'token');service.dequeue(ws);const next=service.find(ws,'token');
  releases[0]('uid');await old;assert.equal(ws.rankedBusy,true);assert.equal(service._waiting.size,0);
  releases[1]('uid');await next;assert.equal(service._waiting.size,1);assert.equal(sent.filter(m=>m.t==='searching').length,1);
});

test('draining invalidates pending searches and active maintenance does not penalize players',async()=>{
  const store=new MemoryStore();store.addAccount('a','ua','A','A',100);store.addAccount('b','ub','B','B',100);
  const sent=[],service=createRankedService({store,send:(ws,m)=>sent.push(m),makeRoom:()=>{}});
  const a={},b={};await service.find(a,'a');await service.find(b,'b');service.began(a);service.began(b);
  await service.voidActive();await flush();
  assert.equal(service.health().active,0);assert.equal(service.health().accepting,false);
  assert.equal(store.players.get('A').points,100);assert.equal(store.players.get('B').points,100);
  assert.equal(sent.filter(m=>m.t==='rankedResult'&&m.outcome==='void').length,2);
});

test('App Check supports explicit off, monitor and enforce without silently enabling enforcement',async()=>{
  const metrics=[];
  await createAppCheckVerifier101({store:null}).verify(null);
  await createAppCheckVerifier101({store:null,mode:'monitor',metric:n=>metrics.push(n)}).verify(null);
  assert.deepEqual(metrics,['app_check_invalid']);
  await assert.rejects(createAppCheckVerifier101({store:null,mode:'enforce'}).verify(null));
  let checked=false;
  await createAppCheckVerifier101({store:{verifyAppCheck:async t=>{assert.equal(t,'valid');checked=true;}},mode:'enforce'}).verify('valid');
  assert.equal(checked,true);
});
