// Android budget push serialization supplied by account owner (app 7158).
// Creation only: no speculative global-wallet identifier or update/delete.
import {randomUUID} from 'node:crypto';
import {exactAmount} from './updateTransaction.js';
const id=x=>typeof x==='string'?x:x?._id??x?.id??x?.gid;
const validDay=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\d$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const day=x=>typeof x==='string'?x.slice(0,10):undefined;
function view(b){return {id:id(b),walletId:id(b.account??b.wallet??b.accountId??b.walletId??b.ac),categoryId:id(b.category??b.categoryId??b.c),amount:b.amount??b.a,startDate:day(b.startDate??b.start_date??b.sd),endDate:day(b.endDate??b.end_date??b.ed),repeat:b.repeat??b.isRepeat??b.is_repeat??b.rp,version:b.version};}
export function planBudgetCreate(budgets,wallets,categories,input) {
 const w=wallets.find(w=>id(w)===input.walletId&&!w.isDelete&&!w.archived);
 if(!w)throw Error('Known active wallet sync ID required; all-wallet scope is not yet verified');
 const c=categories.find(c=>id(c)===input.categoryId&&id(c.account)===id(w)&&!c.isDelete&&Number(c.type)===2);
 if(!c)throw Error('Known expense category sync ID in selected wallet required');
 if(!validDay(input.startDate)||!validDay(input.endDate)||input.startDate>input.endDate)throw Error('Invalid budget date range');
 if(typeof input.repeat!=='boolean')throw Error('repeat boolean required');
 const amount=exactAmount(input.amount);const expected={walletId:id(w),categoryId:id(c),amount,startDate:input.startDate,endDate:input.endDate,repeat:input.repeat};
 for(const b of budgets.filter(x=>!x.isDelete)){
   const x=view(b);
   if(!x.id||!x.walletId||!x.startDate||!x.endDate||x.amount===undefined||typeof x.repeat!=='boolean')throw Error('Existing budget read shape not verified; refuse duplicate-risk write');
   if(x.walletId===expected.walletId&&x.categoryId===expected.categoryId&&x.startDate<=expected.endDate&&x.endDate>=expected.startDate){
      if(String(x.amount)===String(amount)&&x.startDate===expected.startDate&&x.endDate===expected.endDate&&x.repeat===expected.repeat)return {existing:x,expected};
      throw Error('Existing overlapping budget; no duplicate creation');
   }
 }
 const gid=randomUUID().replaceAll('-','');return {expected:{...expected,id:gid},item:{a:amount,ac:expected.walletId,c:expected.categoryId,sd:expected.startDate,ed:expected.endDate,f:1,gid,rp:expected.repeat,version:0}};
}
export function verifyBudgetCreate(budgets,expected){
 const b=budgets.filter(b=>!b.isDelete&&id(b)===expected.id);
 if(b.length!==1)return {verified:false,found:b.length};
 const x=view(b[0]);return {verified:x.walletId===expected.walletId&&x.categoryId===expected.categoryId&&String(x.amount)===String(expected.amount)&&x.startDate===expected.startDate&&x.endDate===expected.endDate&&x.repeat===expected.repeat,budget:x};
}

// Update is full replacement of the selected budget only. Require explicit
// last-read revision and amount; preserve wallet/category, dates and repeat.
const budgetFields=new Set(['_id','id','gid','account','wallet','accountId','walletId','ac','category','categoryId','c','amount','a','startDate','start_date','sd','endDate','end_date','ed','repeat','isRepeat','is_repeat','rp','version','f','isDelete','owner','lastEditBy','createdAt','updatedAt','lastUpdate','createdDate','modifiedDate']);
const hasValue=x=>x!==null&&x!==undefined&&x!==''&&x!==false&&x!==0&&(!(Array.isArray(x))||x.length>0);
export function planBudgetUpdate(budgets,wallets,categories,input){
 const matches=budgets.filter(b=>!b.isDelete&&id(b)===input.budgetId);
 if(matches.length!==1)throw Error('Expected one active budget ID');
 const row=matches[0],before=view(row);
 if(Object.keys(row).some(k=>!budgetFields.has(k)&&hasValue(row[k])))throw Error('Unknown nonempty budget fields; refuse lossy update');
 if(!before.id||!before.walletId||!before.categoryId||!validDay(before.startDate)||!validDay(before.endDate)||typeof before.repeat!=='boolean')throw Error('Existing budget fields not verified');
 if(!Number.isInteger(before.version)){
   // Both live Android budget pulls omit revision. Only a caller with a
   // previously acknowledged revision and the full unchanged snapshot may
   // supply it; never invent a revision for budgets created elsewhere.
   if(before.version!==undefined&&before.version!==null)throw Error('Unrecognized budget revision');
   if(input.revisionSource!=='last_acknowledged'||!Number.isInteger(input.expectedVersion)||input.expectedVersion<0||
     input.expectedWalletId!==before.walletId||input.expectedCategoryId!==before.categoryId||
     input.expectedStartDate!==before.startDate||input.expectedEndDate!==before.endDate||input.expectedRepeat!==before.repeat)
     throw Error('Budget pull omits revision; provide last acknowledged version and exact full prior snapshot');
   before.version=input.expectedVersion;
 }
 if(before.version<0||before.version!==input.expectedVersion||String(before.amount)!==String(input.expectedAmount))throw Error('Budget changed since selection');
 if(!wallets.some(w=>id(w)===before.walletId&&!w.isDelete&&!w.archived))throw Error('Current wallet is not an active wallet');
 if(!categories.some(c=>id(c)===before.categoryId&&id(c.account)===before.walletId&&!c.isDelete&&Number(c.type)===2))throw Error('Current category not verified in budget wallet');
 if(input.amount===undefined&&input.startDate===undefined&&input.endDate===undefined&&input.repeat===undefined)throw Error('Provide one changed field');
 const after={...before,amount:exactAmount(input.amount??before.amount),startDate:input.startDate??before.startDate,endDate:input.endDate??before.endDate,repeat:input.repeat??before.repeat};
 if(!validDay(after.startDate)||!validDay(after.endDate)||after.startDate>after.endDate||typeof after.repeat!=='boolean')throw Error('Invalid dates or repeat');
 for(const b of budgets.filter(b=>!b.isDelete&&id(b)!==before.id)){const x=view(b);if(!x.walletId||!x.startDate||!x.endDate)throw Error('Unrecognized other budget; refuse duplicate risk');if(x.walletId===after.walletId&&x.categoryId===after.categoryId&&x.startDate<=after.endDate&&x.endDate>=after.startDate)throw Error('Update overlaps another budget');}
 if(String(after.amount)===String(before.amount)&&after.startDate===before.startDate&&after.endDate===before.endDate&&after.repeat===before.repeat)return {before,after,unchanged:true};
 after.version=before.version+1;
 return {before,after,item:{a:after.amount,ac:after.walletId,c:after.categoryId,sd:after.startDate,ed:after.endDate,f:2,gid:after.id,rp:after.repeat,version:after.version}};
}
export function verifyBudgetUpdate(budgets,expected,pushAcknowledged=false){
 const v=verifyBudgetCreate(budgets,expected);
 const revisionReturned=v.budget?.version!==undefined&&v.budget?.version!==null;
 const revisionReadback=revisionReturned&&v.budget.version===expected.version;
 return {...v,revisionReadback,revisionAcknowledged:pushAcknowledged,verified:v.verified&&(revisionReadback||(!revisionReturned&&pushAcknowledged))};
}
