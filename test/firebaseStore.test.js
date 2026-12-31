// Offline test of the Firebase adapter's transactions and projection. Actual rules
// authorization is tested separately by firebase/test/rules.test.js in the emulator.
const test=require('node:test'),assert=require('node:assert/strict');
const {FirebaseStore}=require('../store');
function fake(initial) {
  const tree=structuredClone(initial);
  const nodes=p=>p.split('/');
  const at=p=>nodes(p).reduce((x,k)=>x?.[k],tree);
  const put=(p,v)=>{const k=nodes(p);let x=tree;for(let i=0;i<k.length-1;i++)x=x[k[i]]??={};x[k.at(-1)]=structuredClone(v);};
  const snap=v=>({val:()=>v===undefined?null:structuredClone(v),exists:()=>v!==undefined&&v!==null});
  const db={ref:p=>({get:async()=>snap(at(p)),transaction:async fn=>{
    const old=at(p);const result=fn(old===undefined?null:structuredClone(old));
    if(result===undefined)return {committed:false,snapshot:snap(old)};
    put(p,result);return {committed:true,snapshot:snap(at(p))};
  },set:async v=>put(p,v)})};
  return {store:new FirebaseStore({database:()=>db}),tree};
}
test('adapter migrates legacy points, pays atomically, publishes compact public ranking and replays safely',async()=>{
  const {store,tree}=fake({ranking:{A:{name:'Ana',points:490,games:6,wins:3,recent:{old:25}}},uids:{u:'A'},users:{A:{name:'Ana'}}});
  assert.equal((await store.profile('u')).points,490);
  const meta={version:1,at:Date.parse('2026-12-16T12:00:00Z'),outcome:'win',kind:'completed',opponent:'B',elapsed:40000};
  await store.applyPoints('A','Ana','m',25,meta);
  await store.applyPoints('A','Ana','m',25,meta);
  assert.equal(tree.rankedAccounts.A.progress.totalGold,340);
  assert.equal(tree.rankedAccounts.A.progress.totalCrystals,7);
  assert.deepEqual(tree.ranking.A,{name:'Ana',points:515,games:7,wins:4,revision:1});
  assert.equal(tree.rankedAccounts.A.receipts.m.gold,340);
  await store.applyPoints('A','Ana','old',25);
  assert.equal(tree.rankedAccounts.A.points,515);
  assert.equal((await store.profile('u')).points,515);
});
