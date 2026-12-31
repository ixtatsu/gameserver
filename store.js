// V18: points, currency grants, progression and permanent match idempotency in one
// per-account transaction. Public ranking is a small, versioned projection.
const { applyDelta } = require('./ranked');
const { applyRewards, progressOf, emptyReward } = require('./rankedRewards');
const {nextSocialRate101}=require('./socialService101');
const {nextGiftRate134,nextGiftState134,giftResult134}=require('./giftService134');

/** Pure shared reducer for Firebase and the test store. Copies previous V17 'recent'
 * during migration so a pending legacy repair cannot award points again. No retroactive currency.
 */
function nextPlayerState(cur, name, matchId, delta, meta) {
  const s = cur && typeof cur === 'object' ? { ...cur } : {};
  const receipts = { ...(s.receipts || {}) };
  if (Object.prototype.hasOwnProperty.call(receipts, matchId) || Object.prototype.hasOwnProperty.call(s.recent || {}, matchId)) return s;
  const previous = Number(s.points) || 0;
  s.name = String(name || s.name || 'Jugador').slice(0, 30);
  s.points = applyDelta(previous, delta);
  s.games = (s.games || 0) + 1;
  if (delta > 0) s.wins = (s.wins || 0) + 1;
  const { rewards, receipt } = applyRewards(s, meta, previous, s.points);
  s.rewards = rewards;
  s.revision = (s.revision || 0) + 1;
  // Permanent match key (not a rolling 30-match window). Receipt + totals and points
  // are committed together, so transaction retries cannot duplicate a grant.
  receipts[matchId] = { ...receipt, delta, points: s.points };
  s.receipts = receipts;
  s.progress = progressOf(s);
  return s;
}

function resultOf(state, matchId) {
  const receipt = state.receipts?.[matchId] || { ...emptyReward('legacy'), points: state.points || 0 };
  return { points: Number(state.points) || 0, reward: { gold: receipt.gold, crystals: receipt.crystals, items: receipt.items || [], status: receipt.status }, progress: state.progress || progressOf(state) };
}
function publicOf(s) {
  return { name:s.name || 'Jugador', points:Number(s.points)||0, games:Number(s.games)||0, wins:Number(s.wins)||0, revision:Number(s.revision)||0 };
}

class MemoryStore {
  constructor() { this.players = new Map(); this.matches = new Map(); this.tokens = new Map(); this.profiles = new Map(); this.failNext = 0; this.social101={friends:{},requests:{},outgoing:{}};this.socialRates101=new Map();this.giftCodes134=new Map();this.giftRates134=new Map(); }
  addAccount(token, uid, code, name, points = 0) {
    this.tokens.set(token, uid); this.profiles.set(uid, { code, name });
    if (points && !this.players.has(code)) this.players.set(code, { name, points });
  }
  maybeFail() { if (this.failNext > 0) { this.failNext--; throw new Error('Firebase no responde'); } }
  async verifyToken(token) { const uid = this.tokens.get(token); if (!uid) throw new Error('token inválido'); return uid; }
  async profile(uid) {
    const p = this.profiles.get(uid);
    if (!p) return null;
    return { uid, code:p.code, name:p.name, points:(this.players.get(p.code)||{}).points||0 };
  }
  async recordMatch(id, data) { this.maybeFail(); if (this.matches.has(id)) return false; this.matches.set(id,{...data}); return true; }
  async applyPoints(code, name, matchId, delta, meta) {
    this.maybeFail();
    const next = nextPlayerState(this.players.get(code), name, matchId, delta, meta);
    this.players.set(code,next); return resultOf(next, matchId);
  }
  async markApplied(id) { const m=this.matches.get(id); if(m)m.applied=true; }
  async unapplied() { return [...this.matches].filter(([,m])=>m.applied===false&&m.deltas).map(([id,m])=>({id,...m})); }
  async consumeSocialRate101(uid,now) {
    const next=nextSocialRate101(this.socialRates101.get(uid),now);
    if(!next)return false;this.socialRates101.set(uid,next);return true;
  }
  async consumeGiftRate134(uid,now) {
    const state=nextGiftRate134(this.giftRates134.get(uid),now);
    if(!state)return false;
    this.giftRates134.set(uid,state);return true;
  }
  async redeemGift134(uid,hash,now) {
    this.maybeFail();
    const previous=this.giftCodes134.get(hash);
    const updated=nextGiftState134(previous,uid,now);
    if(updated)this.giftCodes134.set(hash,updated);
    return giftResult134(updated||previous,uid,hash,!!updated,now);
  }
  async socialState101(code) {
    const p=[...this.profiles.values()].find(v=>v.code===code);
    return {exists:!!p,name:p?.name||'Jugador',friends:{...this.social101.friends[code]},requests:{...this.social101.requests[code]},outgoing:{...this.social101.outgoing[code]}};
  }
  async socialApply101(updates) {
    this.maybeFail();
    for(const [path,value] of Object.entries(updates)){
      const [kind,code,target]=path.split('/');const map=this.social101[kind][code] ||= {};
      if(value===null)delete map[target];else map[target]=value;
    }
  }
}

class FirebaseStore {
  constructor(admin,options={}) { this.admin=admin; this.db=admin.database(); this.metric=options.metric||null; }
  static fromEnv() {
    const json=process.env.FIREBASE_SERVICE_ACCOUNT,url=process.env.FIREBASE_DATABASE_URL;
    if(!json||!url)return null;
    const admin=require('firebase-admin');
    admin.initializeApp({credential:admin.credential.cert(JSON.parse(json)),databaseURL:url});
    return new FirebaseStore(admin,{metric:process.env.RANKED_LEDGER_METRICS==='true'?data=>console.log(JSON.stringify({event:'ledger',...data})):undefined});
  }
  async verifyToken(token) { return (await this.admin.auth().verifyIdToken(String(token||''))).uid; }
  async verifyAppCheck(token) { return this.admin.appCheck().verifyToken(token); }
  async profile(uid) {
    const code=(await this.db.ref(`uids/${uid}`).get()).val();
    if(!code)return null;
    const [name, canonical, legacy]=await Promise.all([
      this.db.ref(`users/${code}/name`).get(),this.db.ref(`rankedAccounts/${code}/points`).get(),this.db.ref(`ranking/${code}/points`).get()
    ]);
    return {uid,code,name:name.val()||'Jugador',points:Number(canonical.exists()?canonical.val():legacy.val())||0};
  }
  async recordMatch(id,data) {
    const r=await this.db.ref(`rankedMatches/${id}`).transaction(cur=>cur===null?data:undefined);
    return r.committed;
  }
  async applyPoints(code,name,matchId,delta,meta) {
    const started=Date.now();
    // The legacy rank is used only when creating a new private account.
    // The transaction callback never has side effects, including on Firebase retries.
    const legacy=(await this.db.ref(`ranking/${code}`).get()).val();
    const r=await this.db.ref(`rankedAccounts/${code}`).transaction(cur=>nextPlayerState(cur||legacy,name,matchId,delta,meta));
    const state=r.snapshot.val()||{};
    // Publish only a compact scoreboard row. Revision prevents an old repair from
    // overwriting a newer projection if operations race.
    const projection=publicOf(state);
    await this.db.ref(`ranking/${code}`).transaction(cur=>(Number(cur?.revision)||0)>projection.revision?undefined:projection);
    this.metric?.({durationMs:Date.now()-started,receiptCount:Object.keys(state.receipts||{}).length,accountBytes:Buffer.byteLength(JSON.stringify(state))});
    return resultOf(state,matchId);
  }
  async markApplied(id) { await this.db.ref(`rankedMatches/${id}/applied`).set(true); }
  async unapplied() {
    const s=await this.db.ref('rankedMatches').orderByChild('applied').equalTo(false).limitToFirst(50).get();
    const out=[];s.forEach(c=>{const v=c.val();if(v&&v.deltas)out.push({id:c.key,...v});});return out;
  }
  async consumeSocialRate101(uid,now) {
    const result=await this.db.ref(`socialRate101/${uid}`).transaction(cur=>nextSocialRate101(cur,now));
    return result.committed;
  }
  async consumeGiftRate134(uid,now) {
    const result=await this.db.ref(`giftRatesV134/${uid}`).transaction(cur=>nextGiftRate134(cur,now));
    return result.committed;
  }
  async redeemGift134(uid,hash,now) {
    // Realtime Database transactions make the use counter and per-account receipt
    // atomic, even when several backend instances attempt to redeem at once.
    const result=await this.db.ref(`giftCodesV134/${hash}`)
      .transaction(cur=>nextGiftState134(cur,uid,now),undefined,false);
    return giftResult134(result.snapshot.val(),uid,hash,result.committed,now);
  }
  async socialState101(code) {
    const paths=[`codes/${code}`,`users/${code}/name`,`friends/${code}`,`requests/${code}`,`outgoing/${code}`];
    const [exists,name,friends,requests,outgoing]=await Promise.all(paths.map(p=>this.db.ref(p).get()));
    return {exists:exists.exists(),name:name.val()||'Jugador',friends:friends.val()||{},requests:requests.val()||{},outgoing:outgoing.val()||{}};
  }
  async socialApply101(updates) { await this.db.ref().update(updates); }
}
module.exports={MemoryStore,FirebaseStore,nextPlayerState,resultOf};
