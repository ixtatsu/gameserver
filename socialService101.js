'use strict';

const FRIEND_LIMIT = 100;
const OUTGOING_LIMIT = 20;
const INCOMING_LIMIT = 100;
const RATE_LIMIT = 10;
const CODE = /^[A-Z0-9]{10}$/;

function nextSocialRate101(current, now) {
  const previous = current && typeof current === 'object' ? current : {start:now,count:0};
  const window = now >= previous.start + 60_000 ? {start:now,count:0} : previous;
  if (window.count >= RATE_LIMIT) return undefined;
  return {start:Math.max(0,Number(window.start)||0),count:(Number(window.count)||0)+1};
}

/** One supported process owns social mutations. Multi-location writes commit both
 * halves together; overlapping account pairs are serialized before checking quotas.
 * Deploy distributed locks before adding a second writer instance. */
function createSocialService101({store, now = Date.now}) {
  const tails = new Map();
  async function locked(keys, task) {
    const unique = [...new Set(keys)].sort();
    const previous = unique.map(k=>tails.get(k)).filter(Boolean);
    let release;
    const gate = new Promise(resolve=>{release=resolve;});
    for (const key of unique) tails.set(key,gate);
    await Promise.all(previous);
    try { return await task(); }
    finally { release(); for(const key of unique)if(tails.get(key)===gate)tails.delete(key); }
  }
  const fail = reason => ({ok:false,accepted:false,reason,name:''});
  async function execute(uid, action, target) {
    if (!['send','accept','decline','cancel','remove'].includes(action) || !CODE.test(String(target||''))) return fail('invalid');
    const me=await store.profile(uid);
    if (!me) return fail('offline');
    if (me.code===target) return fail('self');
    if (['send','accept'].includes(action) && !await store.consumeSocialRate101(uid,now())) return fail('rate');
    return locked([me.code,target],async()=>{
      const [mine,other]=await Promise.all([store.socialState101(me.code),store.socialState101(target)]);
      if (!other.exists) return fail('unknown');
      const updates={};
      if(action==='decline' || action==='cancel') {
        const from=action==='cancel'?me.code:target, to=action==='cancel'?target:me.code;
        updates[`requests/${to}/${from}`]=null;updates[`outgoing/${from}/${to}`]=null;
      } else if(action==='remove') {
        updates[`friends/${me.code}/${target}`]=null;updates[`friends/${target}/${me.code}`]=null;
      } else {
        if(mine.friends[target])return fail('already');
        const accepting=action==='accept' || !!mine.requests[target];
        if(action==='accept'&&!mine.requests[target])return fail('unknown');
        if(Object.keys(mine.friends).length>=FRIEND_LIMIT)return fail('full');
        if(Object.keys(other.friends).length>=FRIEND_LIMIT)return fail('target_busy');
        if(accepting) {
          updates[`friends/${me.code}/${target}`]=true;updates[`friends/${target}/${me.code}`]=true;
          updates[`requests/${me.code}/${target}`]=null;updates[`outgoing/${target}/${me.code}`]=null;
          updates[`requests/${target}/${me.code}`]=null;updates[`outgoing/${me.code}/${target}`]=null;
        } else {
          if(mine.outgoing[target])return fail('pending');
          if(Object.keys(mine.outgoing).length>=OUTGOING_LIMIT)return fail('too_many');
          if(Object.keys(other.requests).length>=INCOMING_LIMIT)return fail('target_busy');
          updates[`requests/${target}/${me.code}`]={name:me.name.slice(0,24),at:now()};
          updates[`outgoing/${me.code}/${target}`]=true;
        }
        await store.socialApply101(updates);
        return {ok:true,accepted:accepting,reason:null,name:other.name};
      }
      await store.socialApply101(updates);
      return {ok:true,accepted:false,reason:null,name:other.name};
    });
  }
  return {execute};
}
module.exports={createSocialService101,nextSocialRate101,FRIEND_LIMIT,OUTGOING_LIMIT,RATE_LIMIT};
