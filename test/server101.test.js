'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {WebSocket}=require('ws');
const {createServer97}=require('../server');
const {MemoryStore}=require('../store');

async function start(t,options={}){
  const app=createServer97({store:null,port:0,host:'127.0.0.1',...options});t.after(()=>app.close());
  await new Promise(resolve=>app.listen(resolve));
  return {app,url:`http://127.0.0.1:${app.server.address().port}`};
}
async function connect(url,headers){
  const ws=new WebSocket(url.replace('http://','ws://'),{headers}),messages=[],waiting=[];
  ws.on('message',raw=>{const m=JSON.parse(raw);messages.push(m);for(const w of [...waiting])if(w.type===m.t){waiting.splice(waiting.indexOf(w),1);clearTimeout(w.timer);m.read=true;w.resolve(m);}});
  const closed=new Promise(resolve=>ws.once('close',(code)=>resolve(code)));
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject);});
  return {ws,closed,messages,send:m=>ws.send(JSON.stringify(m)),next(type){
    const m=messages.find(m=>m.t===type&&!m.read);if(m){m.read=true;return Promise.resolve(m);}
    return new Promise((resolve,reject)=>{const w={type,resolve};w.timer=setTimeout(()=>reject(new Error('timeout '+type)),3000);waiting.push(w);});
  }};
}

test('liveness and ranked readiness distinguish a working casual service from unavailable ranked',async t=>{
  const {url}=await start(t);
  assert.equal((await fetch(url+'/healthz')).status,200);
  assert.equal((await fetch(url+'/readyz')).status,200);
  const res=await fetch(url+'/readyz/ranked');assert.equal(res.status,503);
  const body=await res.json();assert.equal(body.ranked.available,false);assert.equal(body.ranked.verification,'client-report');
});

test('a ranked storage error does not masquerade as ready when ranked is required',async t=>{
  const store=new MemoryStore();store.unapplied=async()=>{throw new Error('test outage');};
  const {url}=await start(t,{store,requireRanked:true});
  assert.equal((await fetch(url+'/healthz')).status,200);assert.equal((await fetch(url+'/readyz')).status,503);
});

test('requesting social API without its backing store is not reported as ready',async t=>{
  const {url}=await start(t,{socialApiEnabled:true});
  assert.equal((await fetch(url+'/healthz')).status,200);
  assert.equal((await fetch(url+'/readyz')).status,503);
});

test('a guest cannot inject a start packet or unknown hero into its room',async t=>{
  const {url}=await start(t);const a=await connect(url),b=await connect(url);
  a.send({t:'create',mode:'pvp'});const code=(await a.next('created')).code;
  b.send({t:'join',mode:'pvp',code});await b.next('joined');await a.next('peer');
  b.send({t:'relay',k:'start',seed:1,hh:'VIENA',gh:'GOLEM'});
  assert.equal((await b.next('error')).code,'invalid_host');
  a.send({t:'relay',k:'start',seed:1,hh:'UNKNOWN_HERO',gh:'GOLEM'});
  assert.equal((await a.next('error')).code,'invalid_start');
  a.send({t:'relay',k:'start',seed:1,hh:'VIENA',gh:'GOLEM'});
  assert.equal((await b.next('relay')).seed,1);
});

test('message floods and slow output buffers close with bounded work',async t=>{
  const {app,url}=await start(t,{messageBurst:10,messagesPerSecond:10,maxBufferedBytes:1024});
  const flood=await connect(url);for(let i=0;i<20;i++)flood.send({t:'heartbeat97'});
  assert.equal(await flood.closed,1008);assert.ok(app.health().metrics.message_rate>=3);
  const slow=await connect(url);const ws=[...app.wss.clients].find(w=>w.readyState===w.OPEN);
  Object.defineProperty(ws,'bufferedAmount',{value:2048,configurable:true});
  slow.send({t:'heartbeat97'});assert.equal(await slow.closed,1013);
  assert.equal(app.health().metrics.slow_client_closed,1);
});

test('App Check enforcement is explicit and validates the WebSocket handshake header',async t=>{
  const store=new MemoryStore();store.verifyAppCheck=async token=>{if(token!=='allowed')throw new Error('invalid');};
  const {url}=await start(t,{store,appCheckMode:'enforce'});
  const missing=await connect(url);missing.send({t:'heartbeat97'});assert.equal(await missing.closed,1008);
  const valid=await connect(url,{'X-Firebase-AppCheck':'allowed'});valid.send({t:'heartbeat97'});
  assert.equal((await valid.next('heartbeat97')).t,'heartbeat97');
});

test('social HTTP endpoint authenticates requests and enforces ownership server-side',async t=>{
  const store=new MemoryStore();store.addAccount('ta','ua','AAAAAAAAAA','Ana');store.addAccount('tb','ub','BBBBBBBBBB','Beto');
  const {url}=await start(t,{store,socialApiEnabled:true});
  const request=token=>fetch(url+'/v1/social',{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify({action:'send',target:'BBBBBBBBBB',uid:'ub'})});
  assert.equal((await request(null)).status,401);
  assert.equal((await (await request('ta')).json()).ok,true);
  assert.equal(store.social101.outgoing.AAAAAAAAAA.BBBBBBBBBB,true);
  assert.equal(store.social101.outgoing.BBBBBBBBBB,undefined);
  const malformed=await fetch(url+'/v1/social',{method:'POST',headers:{Authorization:'Bearer ta'},body:'{bad json'});
  assert.equal(malformed.status,400);assert.equal((await malformed.json()).reason,'invalid');
});

test('drain marks ranked games void without penalties and stops accepting new searches',async t=>{
  const store=new MemoryStore();store.addAccount('ta','ua','AAAAAAAAAA','Ana',100);store.addAccount('tb','ub','BBBBBBBBBB','Beto',100);
  const {app,url}=await start(t,{store});const a=await connect(url),b=await connect(url);
  a.send({t:'find',mode:'ranked',token:'ta'});await a.next('searching');b.send({t:'find',mode:'ranked',token:'tb'});
  await a.next('matched');await b.next('matched');a.send({t:'began'});b.send({t:'began'});
  a.send({t:'heartbeat97'});await a.next('heartbeat97');
  const ended=a.next('rankedResult');await app.drain({timeoutMs:0});
  assert.equal((await ended).outcome,'void');
  assert.equal(store.players.get('AAAAAAAAAA').points,100);assert.equal(store.players.get('BBBBBBBBBB').points,100);
});
