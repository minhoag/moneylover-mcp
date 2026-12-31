import {planUpdate,verifyUpdate,view} from './updateTransaction.js';
export function planBatchRetag(rows,categories,updates){
 if(!Array.isArray(updates)||!updates.length||updates.length>60)throw Error('Provide 1–60 distinct transaction updates');
 const seen=new Set();const plans=[];
 for(const p of updates){
  if(seen.has(p.transactionId))throw Error('Duplicate transaction in batch');seen.add(p.transactionId);
  const r=rows.find(t=>t._id===p.transactionId&&!t.isDelete&&t.account?._id===p.walletId);
  if(!r)throw Error('Transaction not found in the specified wallet');
  const x=view(r);
  if(x.amount!==p.expectedAmount||x.date!==p.expectedDate||x.note!==p.expectedNote||x.categoryId!==p.expectedCategoryId)throw Error('Transaction changed since selection: '+p.transactionId);
  if(x.excludeReport)throw Error('Excluded transaction requires separate reconciliation');
  const cats=categories.get(p.walletId)??[];
  const a=cats.find(c=>c._id===x.categoryId),b=cats.find(c=>c._id===p.categoryId);
  if(!a||!b||Number(a.type)!==Number(b.type)||Number(a.type)!==x.type)throw Error('Invalid target category or type change');
  const plan=planUpdate(r,a,b,{categoryId:b._id,...(p.note===undefined?{}:{note:p.note})});
  plans.push(plan);
 }
 return {plans,items:plans.filter(p=>p.changed).map(p=>p.item)};
}
export function verifyBatchRetag(rows,plan){const results=plan.plans.map(p=>({id:p.after.id,note:p.after.note,verified:verifyUpdate(rows.find(r=>r._id===p.after.id),p)}));return {results,verified:results.every(x=>x.verified)};}
