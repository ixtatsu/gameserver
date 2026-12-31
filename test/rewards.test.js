const test=require('node:test'),assert=require('node:assert/strict');
const {nextPlayerState,resultOf,MemoryStore}=require('../store');
const RR=require('../rankedRewards');
const day=Date.parse('2026-12-16T12:00:00Z');
const calc=(cur,id,outcome='win',at=day,opponent='R'+id,kind='completed',elapsed=31_000,delta=({win:25,loss:-15,draw:0,abandon:-25,disconnect:-25})[outcome]) =>
  nextPlayerState(cur,'Ana',id,delta,{version:1,at,opponent,kind,elapsed,outcome});
const r=(s,id)=>resultOf(s,id).reward;
test('first win, base, loss and draw',()=>{
  let s=calc(null,'a'); assert.equal(r(s,'a').gold,140);assert.equal(r(s,'a').crystals,2);
  s=calc(s,'b','loss');assert.equal(r(s,'b').gold,20);assert.equal(s.progress.streak,0);
  s=calc(s,'c','draw');assert.equal(r(s,'c').gold,30);assert.equal(s.progress.totalGold,190);
});
test('streak 3/5 and monthly 5 reward once, additive',()=>{
  let s;for(let i=1;i<=5;i++)s=calc(s,'m'+i);
  assert.equal(r(s,'m3').gold,130);assert.equal(r(s,'m3').crystals,1);
  assert.equal(r(s,'m5').gold,330);assert.equal(r(s,'m5').crystals,6);
  s=calc(s,'m6');assert.equal(r(s,'m6').gold,80);
  assert.equal(s.progress.seasonWins,6);
});
test('promotion once, no retroactive rewards, recrossing does not pay',()=>{
  let s=calc({points:490},'a');
  assert.equal(r(s,'a').gold,340);assert.equal(r(s,'a').crystals,7); // +60 +200 +80
  s=calc(s,'b','loss');s=calc(s,'c','loss');s=calc(s,'d');
  assert.equal(r(s,'d').gold,80);
  assert.equal(s.rewards.highestPromotion,500);
  s=calc({points:1000},'new');assert.equal(r(s,'new').gold,140);
});
test('same rival twice then no reward, points keep counting, applies after restart',()=>{
  let s=calc(null,'a','win',day,'R');s=calc(s,'b','win',day,'R');s=calc(JSON.parse(JSON.stringify(s)),'c','win',day,'R');
  assert.equal(r(s,'c').status,'repeat_opponent');assert.equal(s.points,75);assert.equal(s.progress.dailyMatches,2);assert.equal(s.progress.seasonWins,2);
});
test('10 daily games only, new UTC day bonus resets, season stays',()=>{
  let s;for(let i=0;i<11;i++)s=calc(s,'d'+i);
  assert.equal(r(s,'d10').status,'daily_limit');assert.equal(s.progress.dailyMatches,10);assert.equal(s.progress.seasonWins,10);
  s=calc(s,'next','win',day+86400000);
  assert.equal(r(s,'next').gold,140);assert.equal(s.progress.dailyMatches,1);assert.equal(s.progress.seasonWins,11);
});
test('monthly milestones 15 and 30 and new month',()=>{
  let s;
  for(let i=0;i<30;i++)s=calc(s,'p'+i,'win',day+Math.floor(i/5)*86400000);
  assert.ok(r(s,'p14').items.some(x=>x.id==='month_15'));
  assert.ok(r(s,'p29').items.some(x=>x.id==='month_30'));
  s=calc(s,'jan','win',Date.parse('2027-01-01T00:00:00Z'));
  assert.equal(s.progress.season,'2027-01');assert.equal(s.progress.seasonWins,1);
});
test('unconfirmed, short, quit, disconnect, no reward; interrupted qualified win only',()=>{
  let s=calc(null,'short','win',day,'R1','completed',29_999);
  s=calc(s,'unconfirmed','win',day,'R2','unconfirmed',100000);
  s=calc(s,'quit','abandon',day,'R3','interrupted',50000);
  s=calc(s,'drop','disconnect',day,'R4','interrupted',50000);
  assert.equal(s.progress.totalGold,0);assert.equal(s.progress.seasonWins,0);
  s=calc(s,'early','win',day,'R5','interrupted',44_999);
  assert.equal(r(s,'early').gold,0);
  s=calc(s,'late','win',day,'R6','interrupted',45_000);
  assert.equal(r(s,'late').gold,40);assert.equal(r(s,'late').crystals,0);
  assert.equal(s.progress.seasonWins,0);assert.equal(s.progress.dailyWins,0);
});
test('same match cannot be credited even after 40 subsequent matches',()=>{
  let s=calc(null,'first');for(let i=0;i<40;i++)s=calc(s,'x'+i,'win',day+Math.floor(i/5)*86400000);
  const json=JSON.stringify(s);s=calc(s,'first');assert.equal(JSON.stringify(s),json);
});
test('late repair from previous month does not erase new month or day counters',()=>{
  let s=calc(null,'jan','win',Date.parse('2027-01-01T03:00:00Z'));
  s=calc(s,'late','win',day);
  assert.equal(s.progress.season,'2027-01');assert.equal(s.progress.seasonWins,1);assert.equal(s.progress.dailyMatches,1);
  assert.equal(s.progress.totalGold,280);
});
test('old V17 points apply but no retro rewards; copied recent IDs not repeated',()=>{
  let s=nextPlayerState({points:100,recent:{old:25}},'Ana','old',25);
  assert.equal(s.points,100);
  s=nextPlayerState(s,'Ana','legacy',25);assert.equal(s.points,125);assert.equal(s.progress.totalGold,0);
});
test('repair retry returns stable reward and latest cumulative totals',async()=>{
  const store=new MemoryStore(); await store.applyPoints('A','Ana','m',25,{version:1,at:day,outcome:'win',kind:'completed',opponent:'B',elapsed:40000});
  const x=await store.applyPoints('A','Ana','m',25,{version:1,at:day,outcome:'win',kind:'completed',opponent:'B',elapsed:40000});
  assert.equal(x.points,25);assert.equal(x.progress.totalGold,140);assert.equal(x.reward.gold,140);
});
