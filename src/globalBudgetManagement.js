// Global/label budget API confirmed by account-owner APK inspection and real read-back.
import {exactAmount} from './updateTransaction.js';
// Zero is a user-approved no-spend budget, not a ledger transaction.
const budgetAmount=v=>/^0(?:\.0+)?$/.test(String(v))?0:exactAmount(v);
const id=x=>typeof x==='string'?x:x?._id??x?.id;
const day=x=>typeof x==='string'?x.slice(0,10):undefined;
const validDay=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const ids=a=>Array.isArray(a)?a.filter(x=>!x?.isDelete).map(id).sort():null;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const intersects=(a,b)=>a.some(x=>b.includes(x));
const unique=(a,name,allowEmpty=false)=>{if(!Array.isArray(a)||(!allowEmpty&&!a.length)||a.some(x=>typeof x!=='string'||!x.trim())||new Set(a).size!==a.length)throw Error('Distinct '+name+' required');return [...a].sort();};
export function globalBudgetView(b){
 const v={id:id(b),name:b.name,labelIds:ids(b.labels??b.label_id),walletIds:ids(b.accounts??b.wallet_id),startDate:day(b.start_date??b.startDate),endDate:day(b.end_date??b.endDate),currencyId:b.currencyId??b.currency_id,amount:String(b.amount),repeat:b.isRepeat??b.is_repeat,budgetType:b.budgetType??b.budget_type};
 if(!v.id||typeof v.name!=='string'||!v.labelIds?.length||!Array.isArray(v.walletIds)||v.labelIds.some(x=>!x)||v.walletIds.some(x=>!x)||!validDay(v.startDate)||!validDay(v.endDate)||!Number.isInteger(v.currencyId)||!Number.isInteger(v.budgetType)||typeof v.repeat!=='boolean')throw Error('Unverified global budget shape');
 budgetAmount(v.amount);return v;
}
function core(v){const {id,...x}=v;return x;}
function valid(input,wallets,catalog){
 const walletIds=unique(input.walletIds,'wallet IDs',true),labelIds=unique(input.labelIds,'label IDs');
 // APK confirms [] is the explicit Total sentinel, NOT a list of all IDs.
 const eligible=wallets.filter(w=>!w.isDelete&&!w.archived&&!w.exclude_total&&[0,4].includes(w.account_type));
 const selected=walletIds.length?walletIds.map(i=>eligible.find(w=>id(w)===i)):eligible.filter(w=>w.currency_id===input.currencyId);
 if(!selected.length||selected.some(w=>!w))throw Error('Use selected active included basic/credit wallet IDs, or [] for Total');
 if(!selected.every(w=>w.currency_id===input.currencyId))throw Error('Currency ID must match every selected wallet');
 for(const l of labelIds){const g=catalog.groups.find(g=>g.id===l&&g.type===2&&!g.system);if(!g||!selected.every(w=>g.wallets.includes(w.name)))throw Error('Use actual global expense label IDs covering selected wallets');}
 if(![1,2,3,4,5].includes(input.budgetType))throw Error('budgetType must be 1 week, 2 month, 3 quarter, 4 custom, 5 year');
 if(input.budgetType===4&&input.repeat)throw Error('Custom date budgets cannot repeat');
 if(typeof input.name!=='string'||(labelIds.length>1&&!input.name.trim())||!validDay(input.startDate)||!validDay(input.endDate)||input.startDate>input.endDate||typeof input.repeat!=='boolean')throw Error('Invalid global budget name, dates or repeat');
 return {name:input.name.trim().normalize('NFC'),labelIds,walletIds,startDate:input.startDate,endDate:input.endDate,currencyId:input.currencyId,amount:String(budgetAmount(input.amount)),repeat:input.repeat,budgetType:input.budgetType};
}
function payload(v){return {label_id:v.labelIds,wallet_id:v.walletIds,start_date:v.startDate,end_date:v.endDate,currency_id:v.currencyId,amount:budgetAmount(v.amount),is_repeat:v.repeat,budget_type:v.budgetType,name:v.name};}
function conflict(v,other){return v.startDate<=other.endDate&&v.endDate>=other.startDate&&intersects(v.labelIds,other.labelIds)&&(!v.walletIds.length||!other.walletIds.length||intersects(v.walletIds,other.walletIds));}
export function planGlobalCreate(rows,wallets,catalog,input){
 const expected=valid(input,wallets,catalog);
 for(const b of rows.filter(r=>!r.isDelete)){
   const x=globalBudgetView(b);if(same(core(x),expected))return {already:x};
   if(conflict(expected,x))throw Error('Overlapping global label budget; no duplicate creation');
 }
 return {expected,body:payload(expected)};
}
export function planGlobalUpdate(rows,wallets,catalog,input){
 const matches=rows.filter(b=>!b.isDelete&&id(b)===input.budgetId);if(matches.length!==1)throw Error('Expected one existing global budget');
 const before=globalBudgetView(matches[0]);const expected=valid(input.expected,wallets,catalog);
 if(!same(core(before),expected))throw Error('Existing global budget changed since read');
 const after=valid({...expected,...input.patch},wallets,catalog);
 if(same(expected,after))return {already:before};
 for(const b of rows.filter(b=>!b.isDelete&&id(b)!==before.id))if(conflict(after,globalBudgetView(b)))throw Error('Overlapping global label budget');
 return {before,expected:{id:before.id,...after},body:{id:before.id,...payload(after)}};
}
export function verifyGlobalBudget(rows,expected,expectedId){
 const matches=rows.filter(b=>!b.isDelete).map(globalBudgetView).filter(b=>(!expectedId||b.id===expectedId)&&same(core(b),core(expected)));
 return {verified:matches.length===1,count:matches.length,budget:matches.length===1?matches[0]:undefined};
}
export function planGlobalDelete(rows,wallets,catalog,input){
 const matches=rows.filter(b=>!b.isDelete&&id(b)===input.budgetId);
 if(matches.length!==1)throw Error('Expected one existing global budget');
 const before=globalBudgetView(matches[0]);const expected=valid(input.expected,wallets,catalog);
 if(!same(core(before),expected))throw Error('Existing global budget changed since read');
 const remaining=rows.filter(b=>!b.isDelete&&id(b)!==before.id).map(globalBudgetView).sort((a,b)=>a.id.localeCompare(b.id));
 return {before,remaining};
}
export function verifyGlobalDelete(rows,plan){
 const current=rows.filter(b=>!b.isDelete).map(globalBudgetView).sort((a,b)=>a.id.localeCompare(b.id));
 return {verified:!current.some(b=>b.id===plan.before.id)&&same(current,plan.remaining),remaining:current.length};
}
