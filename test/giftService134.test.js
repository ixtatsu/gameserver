'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {MemoryStore}=require('../store');
const {createGiftService134,giftCodeHash134,normalizeGiftCode134,generateGiftCode134,
  nextGiftRate134}=require('../giftService134');

function setup(at=100_000) {
  const store=new MemoryStore();
  let time=at;
  const service=createGiftService134({store,now:()=>time});
  function seed(raw,reward={gold:250,crystals:15,tickets:9},maxUses=3,options={}) {
    store.giftCodes134.set(giftCodeHash134(raw),{active:true,startsAt:0,expiresAt:0,maxUses,uses:0,reward,...options});
  }
  return {store,service,seed,setNow:t=>time=t};
}
test('gift codes are hashed, and the admin generates long unpredictable input',()=>{
  const raw=generateGiftCode134();
  assert.match(raw,/^[A-Z0-9]{18}$/);
  assert.equal(normalizeGiftCode134(' abcd-1234 '),'ABCD1234');
  assert.match(giftCodeHash134(raw),/^[a-f0-9]{64}$/);
  assert.equal(giftCodeHash134('abcd-1234'),giftCodeHash134('ABCD1234'));
  assert.equal(giftCodeHash134('bad!'),null);
});
test('one account gets one immutable receipt, across retry and client reinstall',async()=>{
  const s=setup();s.seed('TEST-ABCD1234');
  const a=await s.service.redeem('uidA','test-abcd1234');
  assert.equal(a.ok,true);assert.equal(a.already,false);
  assert.deepEqual(a.reward,{gold:250,crystals:15,tickets:9,awakeningTickets:0});
  const b=await s.service.redeem('uidA','TESTABCD1234');
  assert.equal(b.ok,true);assert.equal(b.already,true);
  assert.equal(b.receiptId,a.receiptId);
  assert.deepEqual(b.reward,a.reward);
  assert.equal(s.store.giftCodes134.get(a.receiptId).uses,1);
});
test('global max uses, expiration, start time, disabled codes and missing codes',async()=>{
  const s=setup();s.seed('TEST-LIMIT134',undefined,2);
  assert.equal((await s.service.redeem('A','TESTLIMIT134')).ok,true);
  assert.equal((await s.service.redeem('B','TESTLIMIT134')).ok,true);
  assert.equal((await s.service.redeem('C','TESTLIMIT134')).reason,'exhausted');
  assert.equal((await s.service.redeem('A','TESTLIMIT134')).already,true);
  s.seed('TEST-EXPIRE134',undefined,5,{expiresAt:100_001});
  s.setNow(100_002);
  assert.equal((await s.service.redeem('D','TESTEXPIRE134')).reason,'expired');
  s.seed('TEST-FUTURE134',undefined,5,{startsAt:110_000});
  assert.equal((await s.service.redeem('D','TESTFUTURE134')).reason,'inactive');
  s.seed('TEST-OFF134',undefined,5,{active:false});
  assert.equal((await s.service.redeem('D','TESTOFF134')).reason,'inactive');
  assert.equal((await s.service.redeem('D','TESTNONE134')).reason,'invalid');
});
test('a claimed receipt preserves the original reward after admin changes',async()=>{
  const s=setup();s.seed('TEST-IMMUTABLE134');
  const result=await s.service.redeem('uidA','TESTIMMUTABLE134');
  const def=s.store.giftCodes134.get(result.receiptId);def.reward.gold=900_000;
  assert.equal((await s.service.redeem('uidA','TESTIMMUTABLE134')).reward.gold,250);
  assert.equal((await s.service.redeem('uidB','TESTIMMUTABLE134')).reward.gold,900_000);
});
test('rate limits are per account, persisted by store and reset after one minute',async()=>{
  const s=setup();
  for(let i=0;i<12;i++) assert.equal((await s.service.redeem('fast',`TESTCODE${100000+i}`)).reason,'invalid');
  assert.equal((await s.service.redeem('fast','TESTCODE112233')).reason,'rate');
  assert.equal((await s.service.redeem('other','TESTCODE112233')).reason,'invalid');
  s.setNow(160_001);
  assert.equal((await s.service.redeem('fast','TESTCODE112233')).reason,'invalid');
  assert.equal(nextGiftRate134({start:1,count:12},100),undefined);
});
test('invalid server reward is not claimable',async()=>{
  const s=setup();s.seed('TEST-BADCODE134',{gold:-12,crystals:0,tickets:0});
  assert.equal((await s.service.redeem('good','TESTBADCODE134')).reason,'invalid');
});

test('a ticket-only promotion is accepted by the database, issued once per account and immutable',async()=>{
  const s=setup();s.seed('TEST-AWAKEN144',{gold:0,crystals:0,tickets:0,awakeningTickets:1},2);
  const first=await s.service.redeem('heroOwner','TEST-AWAKEN144');
  assert.equal(first.ok,true);assert.equal(first.reward.awakeningTickets,1);
  const retry=await s.service.redeem('heroOwner','TESTAWAKEN144');
  assert.equal(retry.ok,true);assert.equal(retry.already,true);
  assert.equal(first.receiptId,retry.receiptId);
  const other=await s.service.redeem('otherPlayer','TESTAWAKEN144');
  assert.equal(other.ok,true);assert.equal(other.reward.awakeningTickets,1);
  assert.equal((await s.service.redeem('thirdPlayer','TESTAWAKEN144')).reason,'exhausted');
  assert.equal(s.store.giftCodes134.get(first.receiptId).uses,2);
});
test('malformed and excessive awakening ticket rewards cannot be redeemed',async()=>{
  const s=setup();s.seed('TEST-INVALID144',{gold:0,crystals:0,tickets:0,awakeningTickets:11});
  assert.equal((await s.service.redeem('A','TEST-INVALID144')).reason,'invalid');
});
