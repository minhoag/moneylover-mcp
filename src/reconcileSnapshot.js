import {createHash} from 'node:crypto';
import {exactAmount,ordinaryCategory,planUpdate,verifyUpdate,view} from './updateTransaction.js';
const normDate=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const cents=v=>{const m=String(v).match(/^(\d+)(?:\.(\d{1,2}))?$/);if(!m)throw Error('Reconciliation requires exact nonnegative amounts with at most two decimals');return BigInt(m[1])*100n+BigInt((m[2]??'').padEnd(2,'0')||'0')};
const signed=(amount,type)=>{if(![1,2].includes(Number(type)))throw Error('Unexpected direction');return cents(amount)*(Number(type)===1?1n:-1n)};
const format=n=>{const sign=n<0n?'-':'';const abs=n<0n?-n:n;return sign+String(abs/100n)+(abs%100n===0n?'':'.'+String(abs%100n).padStart(2,'0').replace(/0$/,''))};
const idOf=x=>x?._id??x?.id;
const key=t=>JSON.stringify([t.date,String(t.amount),t.categoryId,t.note]);
export function planSnapshot(rows,categories,params,matchedTransfer=null) {
 const walletId=params.walletId;const lookup=new Map(categories.map(c=>[idOf(c),c]));
 const live=rows.filter(x=>!x.isDelete&&idOf(x.account)===walletId);
 const ids=live.map(idOf).sort();if(JSON.stringify(ids)!==JSON.stringify([...params.expectedIds].sort()))throw Error('Wallet history changed; no writes attempted');
 const existing=live.find(t=>idOf(t)===params.openingId);
 if(!existing||!existing.exclude_report||view(existing).note!==params.expectedOpeningNote||String(existing.amount)!==String(params.expectedOpeningAmount))throw Error('Opening snapshot changed; no writes attempted');
 if(!normDate(params.openingDate)||!params.openingNote?.trim())throw Error('Invalid replacement opening');
 const existingCategory=lookup.get(idOf(existing.category));if(existingCategory?.metadata!=='IS_OTHER_INCOME'||Number(existingCategory.type)!==1)throw Error('Expected excluded other-income opening balance');
 const opening=planUpdate(existing,existingCategory,existingCategory,{amount:params.openingAmount,date:params.openingDate,note:params.openingNote,excludeReport:true});
 const originalBalance=live.reduce((sum,t)=>sum+signed(t.amount,t.category.type),0n);
 const expected=cents(params.expectedFinalBalance);
 if(originalBalance!==expected)throw Error('Current wallet balance does not equal confirmed final balance');
 const created=[]; const uses=new Set(), keys=new Set(live.filter(t=>t!==existing).map(t=>key(view(t))));
 for(const entry of params.entries) {
   const category=lookup.get(entry.categoryId);
   const transferIn=matchedTransfer && category?.metadata==='IS_INCOMING_TRANSFER' &&
     Number(category.type)===1 && entry.type===1 && entry.excludeReport===true &&
     String(entry.amount)===matchedTransfer.amount && entry.date===matchedTransfer.date;
   if(!ordinaryCategory(category)&&!transferIn)throw Error('Unsupported category for ledger import');
   if(![1,2].includes(Number(entry.type))||Number(category.type)!==Number(entry.type))throw Error('Category type mismatch');
   if(!normDate(entry.date)||!entry.note?.trim()||typeof entry.excludeReport!=='boolean')throw Error('Invalid statement entry');
   const amount=exactAmount(entry.amount);cents(amount);
   const fingerprint=key({...entry,amount:String(amount)});
   if(keys.has(fingerprint)||live.some(t=>t!==existing&&view(t).date===entry.date&&String(t.amount)===String(amount)))throw Error('Possible duplicate with existing history');
   keys.add(fingerprint);
   const gid=createHash('sha256').update(JSON.stringify([walletId,params.openingId,fingerprint])).digest('hex').slice(0,32);
   if(uses.has(gid)||live.some(t=>idOf(t)===gid))throw Error('Duplicate transaction identity');uses.add(gid);
   const item={a:amount,ac:walletId,c:entry.categoryId,cp:[],dd:entry.date+'T00:00:00.000Z',er:entry.excludeReport,f:1,gid,im:[],md:'{}',mr:false,n:entry.note,p:[],version:2};
   created.push({item,expected:{id:gid,walletId,categoryId:entry.categoryId,type:Number(entry.type),amount:String(amount),date:entry.date,note:entry.note,excludeReport:entry.excludeReport}});
 }
 const final=originalBalance-signed(existing.amount,existing.category.type)+signed(opening.after.amount,opening.after.type)+created.reduce((s,e)=>s+signed(e.expected.amount,e.expected.type),0n);
 if(final!==expected)throw Error('Proposed final balance does not equal confirmed balance: '+format(final));
 return {walletId,opening,created,balance:format(final),items:[opening.item,...created.map(x=>x.item)]};
}
export function verifySnapshot(rows,plan){
 const live=rows.filter(t=>!t.isDelete&&idOf(t.account)===plan.walletId);
 const existing=live.find(t=>idOf(t)===plan.opening.after.id);
 let openingVerified=verifyUpdate(existing,plan.opening);
 const entries=plan.created.map(p=>{const x=live.find(t=>idOf(t)===p.expected.id);let verified=false;try{verified=Boolean(x)&&JSON.stringify(view(x))===JSON.stringify(p.expected)}catch{}return {id:p.expected.id,note:p.expected.note,verified}});
 const balance=format(live.reduce((sum,t)=>sum+signed(t.amount,t.category.type),0n));
 return {openingVerified,entries,balance,verified:openingVerified&&entries.every(e=>e.verified)&&balance===plan.balance};
}

// The user has already recorded the real outgoing leg. Rebuild the receiving
// wallet's excluded balance snapshot into its confirmed opening and matching
// incoming leg. Do not debit the sending wallet again. Both legs are
// individually categorized and report-excluded; no invented native link.
export function planTransferSnapshot(rows,sourceCats,destCats,params) {
 const sourceRows=rows.filter(r=>!r.isDelete&&idOf(r.account)===params.sourceWalletId);
 if(params.sourceWalletId===params.walletId)throw Error('Source and destination must differ');
 const outgoing=sourceRows.find(r=>idOf(r)===params.sourceTransactionId);
 if(!outgoing||outgoing.exclude_report!==true||Number(outgoing.category?.type)!==2||
    String(outgoing.amount)!==params.transferAmount||outgoing.displayDate?.slice(0,10)!==params.transferDate||
    (outgoing.note??'')!==params.expectedSourceNote)throw Error('Source transfer does not match authorized statement entry');
 const originalBalance=format(sourceRows.reduce((sum,t)=>sum+signed(t.amount,t.category.type),0n));
 if(originalBalance!==params.expectedSourceBalance)throw Error('Source wallet balance changed');
 const inCategory=destCats.find(x=>x.metadata==='IS_INCOMING_TRANSFER'&&Number(x.type)===1);
 const outCategory=sourceCats.find(x=>x.metadata==='IS_OUTGOING_TRANSFER'&&Number(x.type)===2);
 const current=sourceCats.find(x=>idOf(x)===idOf(outgoing.category));
 if(!inCategory||!outCategory||!current)throw Error('Missing transfer category or original category');
 if(rows.some(r=>!r.isDelete&&idOf(r.account)===params.walletId&&idOf(r)!==params.openingId&&
      String(r.amount)===params.transferAmount&&r.displayDate?.slice(0,10)===params.transferDate))throw Error('Possible existing incoming transfer');
 const dest=planSnapshot(rows,destCats,{...params,entries:[{date:params.transferDate,categoryId:idOf(inCategory),type:1,amount:params.transferAmount,note:params.incomingNote,excludeReport:true}]},{amount:params.transferAmount,date:params.transferDate});
 const source=planUpdate(outgoing,current,outCategory,{categoryId:idOf(outCategory),excludeReport:true},{allowTransferRetag:true});
 return {dest,source,sourceWalletId:params.sourceWalletId,expectedSourceBalance:originalBalance,items:[source.item,...dest.items]};
}
export function verifyTransferSnapshot(rows,p) {
 const dest=verifySnapshot(rows,p.dest);
 const sourceRows=rows.filter(r=>!r.isDelete&&idOf(r.account)===p.sourceWalletId);
 const outgoingVerified=verifyUpdate(sourceRows.find(r=>idOf(r)===p.source.after.id),p.source);
 const sourceBalance=format(sourceRows.reduce((sum,t)=>sum+signed(t.amount,t.category.type),0n));
 return {dest,outgoingVerified,sourceBalance,verified:dest.verified&&outgoingVerified&&sourceBalance===p.expectedSourceBalance};
}
