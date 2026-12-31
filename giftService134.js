'use strict';

const {createHash,randomBytes}=require('node:crypto');

// Only the server knows whether a code is valid. Database keys are SHA-256
// digests of normalized, administrator-generated codes (never shipped in APK).
const CODE134=/^[A-Z0-9]{8,32}$/;
const HASH134=/^[0-9a-f]{64}$/;
const LIMIT134=12;
const WINDOW134=60_000;

function normalizeGiftCode134(input) {
  if(typeof input!=='string'||input.length>80)return null;
  const code=input.trim().toUpperCase().replace(/[ \t\r\n-]/g,'');
  return CODE134.test(code)?code:null;
}
function giftCodeHash134(input) {
  const code=normalizeGiftCode134(input);
  return code?createHash('sha256').update(code,'utf8').digest('hex'):null;
}
function nextGiftRate134(value,at) {
  const window=value&&typeof value==='object'&&Number.isSafeInteger(value.start)&&Number.isSafeInteger(value.count)
    ?value:{start:at,count:0};
  const current=at>=window.start+WINDOW134||at<window.start?{start:at,count:0}:window;
  return current.count>=LIMIT134?undefined:{start:current.start,count:current.count+1};
}
function safeReward134(value) {
  if(!value||typeof value!=='object')return null;
  const limits={gold:1_000_000,crystals:1_000_000,tickets:10_000,awakeningTickets:10};
  const out={};
  for(const [key,max] of Object.entries(limits)) {
    const n=value[key]===undefined?0:value[key];
    if(!Number.isSafeInteger(n)||n<0||n>max)return null;
    out[key]=n;
  }
  return out.gold+out.crystals+out.tickets+out.awakeningTickets>0?out:null;
}
function stateReason134(state,uid,at) {
  if(!state||typeof state!=='object')return 'invalid';
  if(state.claims?.[uid])return 'claimed';
  if(state.active!==true)return 'inactive';
  if(Number.isSafeInteger(state.startsAt)&&state.startsAt>at)return 'inactive';
  if(Number.isSafeInteger(state.expiresAt)&&state.expiresAt>0&&state.expiresAt<=at)return 'expired';
  if(!safeReward134(state.reward))return 'invalid';
  if(!Number.isSafeInteger(state.maxUses)||state.maxUses<0||state.maxUses>5000)return 'invalid';
  if(!Number.isSafeInteger(state.uses||0)||(state.uses||0)<0)return 'invalid';
  if(state.maxUses>0&&(state.uses||0)>=state.maxUses)return 'exhausted';
  return null;
}
function nextGiftState134(state,uid,at) {
  if(stateReason134(state,uid,at)!==null)return undefined;
  return {...state,uses:(state.uses||0)+1,claims:{...(state.claims||{}),[uid]:{at,reward:safeReward134(state.reward)}}};
}
function giftResult134(state,uid,receiptId,committed,at) {
  const claim=state?.claims?.[uid];
  if(claim&&safeReward134(claim.reward)) {
    return {ok:true,already:!committed,receiptId,reward:safeReward134(claim.reward)};
  }
  return {ok:false,reason:stateReason134(state,uid,at)||'invalid'};
}
function createGiftService134({store,now=Date.now}) {
  return {async redeem(uid,rawCode) {
    const hash=giftCodeHash134(rawCode);
    if(!hash||typeof uid!=='string'||uid.length<1||uid.length>128)return {ok:false,reason:'invalid'};
    if(!store||!await store.consumeGiftRate134(uid,now()))return {ok:false,reason:'rate'};
    return store.redeemGift134(uid,hash,now());
  }};
}
function generateGiftCode134() {
  const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const random=randomBytes(18);
  return Array.from(random,b=>alphabet[b%alphabet.length]).join('');
}
module.exports={CODE134,HASH134,normalizeGiftCode134,giftCodeHash134,nextGiftRate134,
  safeReward134,stateReason134,nextGiftState134,giftResult134,createGiftService134,generateGiftCode134};
