// Android account sync push shape based on notsuhas/moneylover-kit
// src/api/backends/mobile/wallets.ts (MIT). Set only et (exclude_total);
// resend existing wallet fields, including saving goal metadata verbatim.
const safeKeys=new Set(['_id','name','currency_id','owner','isDelete','leftUser','listUser','icon','exclude_total','account_type','metadata','archived','transaction_notification','rwInfo','sortIndex','sort_index','version','balance','createdAt','updatedAt','lastUpdate']);
const has=v=>v!==undefined&&v!==null&&v!==''&&v!==false&&v!==0&&(typeof v!=='object'||Object.keys(v).length!==0);
const sort=w=>w.sortIndex??w.sort_index;
const snap=w=>({id:w._id,name:w.name,currency:w.currency_id,type:w.account_type,icon:w.icon,metadata:w.metadata??'',sort:sort(w),archived:Boolean(w.archived),notification:w.transaction_notification??true,owner:w.owner,listUser:w.listUser??[],leftUser:w.leftUser??[],rwInfo:w.rwInfo??{},balance:String(w.balance),excluded:Boolean(w.exclude_total)});
export function planWalletExclusion(w,{walletName,expectedBalance,excludeTotal}){
 if(!w||w.isDelete||w.archived||typeof excludeTotal!=='boolean'||!w._id||!w.name||!Number.isInteger(w.currency_id)||!Number.isInteger(w.account_type)||typeof w.icon!=='string'||!Number.isInteger(sort(w)))throw Error('Active wallet with complete settings required');
 if(w.name!==walletName||String(w.balance)!==String(expectedBalance))throw Error('Wallet name or balance changed; no write');
 if(Object.keys(w).some(k=>!safeKeys.has(k)&&has(w[k])))throw Error('Unrecognized wallet settings; no write');
 if(typeof w.metadata!=='string'&&w.metadata!=null)throw Error('Unsupported wallet metadata');
 if(w.listUser?.some(u=>u!==w.owner)||w.leftUser?.length||Object.keys(w.rwInfo??{}).length)throw Error('Shared or special-permission wallet needs separate review');
 const before=snap(w),after={...before,excluded:excludeTotal};
 const item={ar:before.archived,at:w.account_type,c:w.currency_id,et:excludeTotal,f:2,gid:w._id,ic:w.icon,md:before.metadata,n:w.name,si:sort(w),tn:before.notification,version:(w.version??0)+1};
 return {before,after,item,changed:before.excluded!==excludeTotal};
}
export function verifyWalletExclusion(w,plan){
 return Boolean(w&&!w.isDelete&&JSON.stringify(snap(w))===JSON.stringify(plan.after));
}
export function walletPublic(w){return {id:w.id,name:w.name,balance:w.balance,excludeTotal:w.excluded}}
// Aggregate same-currency balance strings without introducing floating-point
// arithmetic or rounding. Different currencies are never added together.
export function includedTotals(wallets){
 const groups=new Map();
 for(const w of wallets.filter(x=>!x.exclude_total&&!x.archived)){
   const k=String(w.currency_id);
   const m=String(w.balance).match(/^(-?)(\d+)(?:\.(\d+))?$/);
   if(!m)throw Error('Unexpected balance decimal format');
   const frac=m[3]??'';const n=BigInt(m[2]+frac)*(m[1]==='-'?-1n:1n);
   if(!groups.has(k))groups.set(k,[]);
   groups.get(k).push({n,scale:frac.length});
 }
 const out={};
 for(const [currency,items] of groups){
   const scale=Math.max(...items.map(x=>x.scale));
   const n=items.reduce((a,x)=>a+x.n*10n**BigInt(scale-x.scale),0n);
   const digits=String(n<0n?-n:n).padStart(scale+1,'0');
   const dec=scale?digits.slice(-scale).replace(/0+$/,''):'';
   out[currency]=(n<0n?'-':'')+(scale?digits.slice(0,-scale):digits)+(dec?'.'+dec:'');
 }
 return Object.keys(out).length===1?{includedBalance:Object.values(out)[0],currencyId:Number(Object.keys(out)[0])}:{includedBalancesByCurrency:out};
}
