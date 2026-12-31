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
