'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createSocialService101,nextSocialRate101}=require('../socialService101');
const {MemoryStore}=require('../store');
const A='AAAAAAAAAA',B='BBBBBBBBBB',C='CCCCCCCCCC';
function setup(){const store=new MemoryStore();for(const code of[A,B,C])store.addAccount(code,code,code,code);return {store,social:createSocialService101({store,now:()=>1000})};}

test('social request and acceptance update both sides atomically and cannot invent friendship',async()=>{
  const {store,social}=setup();
  assert.equal((await social.execute(A,'accept',B)).ok,false);
  assert.equal((await social.execute(A,'send',B)).ok,true);
  assert.equal(store.social101.outgoing[A][B],true);
  assert.equal((await social.execute(B,'accept',A)).accepted,true);
  assert.equal(store.social101.friends[A][B],true);assert.equal(store.social101.friends[B][A],true);
  assert.equal(store.social101.requests[B][A],undefined);assert.equal(store.social101.outgoing[A][B],undefined);
});

test('simultaneous senders cannot exceed the last friendship slot',async()=>{
  const {store,social}=setup();
  store.social101.friends[A]=Object.fromEntries(Array.from({length:99},(_,i)=>['F'+i,true]));
  store.social101.requests[A]={[B]:{name:B,at:0},[C]:{name:C,at:0}};
  const results=await Promise.all([social.execute(A,'accept',B),social.execute(A,'accept',C)]);
  assert.equal(results.filter(r=>r.ok).length,1);assert.equal(Object.keys(store.social101.friends[A]).length,100);
});

test('outgoing and target quotas are enforced by the service, not the submitted client data',async()=>{
  const {store,social}=setup();
  store.social101.outgoing[A]=Object.fromEntries(Array.from({length:20},(_,i)=>['P'+i,true]));
  assert.equal((await social.execute(A,'send',B)).reason,'too_many');
  store.social101.outgoing[A]={};store.social101.friends[B]=Object.fromEntries(Array.from({length:100},(_,i)=>['F'+i,true]));
  assert.equal((await social.execute(A,'send',B)).reason,'target_busy');
  assert.equal((await social.execute(A,'send',A)).reason,'self');
});

test('ten requests per minute persist and rollback cannot reset the quota',async()=>{
  const {social}=setup();for(let i=0;i<10;i++)await social.execute(A,'send',B);
  assert.equal((await social.execute(A,'send',C)).reason,'rate');
  assert.equal(nextSocialRate101({start:1000,count:10},999),undefined);
  assert.deepEqual(nextSocialRate101({start:1000,count:10},61_000),{start:61_000,count:1});
});

test('a failed social write leaves no half-friendship and can be retried',async()=>{
  const {store,social}=setup();store.social101.requests[A]={[B]:{name:B,at:0}};store.failNext=1;
  await assert.rejects(social.execute(A,'accept',B));
  assert.equal(store.social101.friends[A],undefined);assert.equal(store.social101.friends[B],undefined);
  assert.equal((await social.execute(A,'accept',B)).ok,true);
});
