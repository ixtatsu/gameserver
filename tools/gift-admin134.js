#!/usr/bin/env node
'use strict';
// Admin-only CLI. Must run on a trusted computer with Firebase service account
// environment variables. NEVER embed the service account in the Android app.
const {FirebaseStore}=require('../store');
const {giftCodeHash134,normalizeGiftCode134,generateGiftCode134,safeReward134}=require('../giftService134');

function argsOf(argv) {
  const result={};
  for(let i=0;i<argv.length;i++) {
    if(!argv[i].startsWith('--'))throw Error(`Invalid flag: ${argv[i]}`);
    const name=argv[i].slice(2);
    const value=argv[++i];
    if(value===undefined||value.startsWith('--'))throw Error(`Missing value: ${name}`);
    result[name]=value;
  }
  return result;
}
function integer(value,def,max) {
  const n=value===undefined?def:Number(value);
  if(!Number.isSafeInteger(n)||n<0||n>max)throw Error(`Number out of range (0..${max})`);
  return n;
}
async function main() {
  const verb=process.argv[2];const args=argsOf(process.argv.slice(3));
  if(!['create','disable','status'].includes(verb))throw Error('Usage: node tools/gift-admin134.js create --gold 1000 --crystals 20 --tickets 0 --awakening-tickets 0 --max-uses 100 --expires 1798761600000 | disable/status --code CODE');
  const store=FirebaseStore.fromEnv();
  if(!store)throw Error('Configure FIREBASE_SERVICE_ACCOUNT and FIREBASE_DATABASE_URL on this trusted machine');
  const code=normalizeGiftCode134(args.code|| (verb==='create'?generateGiftCode134():''));
  if(!code)throw Error('Code must contain 8..32 letters/digits (spaces and hyphens allowed)');
  const ref=store.db.ref(`giftCodesV134/${giftCodeHash134(code)}`);
  if(verb==='create') {
    const reward=safeReward134({gold:integer(args.gold,0,1_000_000),crystals:integer(args.crystals,0,1_000_000),tickets:integer(args.tickets,0,10_000),awakeningTickets:integer(args['awakening-tickets'],0,10)});
    if(!reward)throw Error('Specify at least one positive reward');
    const maxUses=integer(args['max-uses'],100,5000);
    const startsAt=integer(args.starts,0,Number.MAX_SAFE_INTEGER);
    const expiresAt=integer(args.expires,0,Number.MAX_SAFE_INTEGER);
    if(expiresAt>0&&(expiresAt<=Date.now()||expiresAt<=startsAt))throw Error('Expiration must be in the future and after start');
    const definition={active:true,startsAt,expiresAt,maxUses,uses:0,reward};
    const change=await ref.transaction(current=>current===null?definition:undefined);
    if(!change.committed)throw Error('Code already exists in Firebase; choose a different code');
    console.log(JSON.stringify({created:true,code,reward,maxUses,startsAt,expiresAt},null,2));
    return;
  }
  if(verb==='disable') {
    const change=await ref.transaction(current=>current?{...current,active:false}:undefined);
    if(!change.committed)throw Error('Code not found');
    console.log(JSON.stringify({disabled:true,code}));return;
  }
  const snapshot=await ref.get();const value=snapshot.val();
  console.log(JSON.stringify(value?{exists:true,active:value.active===true,uses:value.uses||0,maxUses:value.maxUses,
    startsAt:value.startsAt,expiresAt:value.expiresAt,reward:value.reward}:{exists:false},null,2));
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
