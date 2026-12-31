// Android sync update protocol (f=2) checked against notsuhas/moneylover-kit,
// src/api/backends/mobile/transactions.ts, commit 018bc5a (MIT).
// A push replaces the complete row. Never construct just the changed fields.
const validDate = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day + 'T00:00:00Z')) &&
  new Date(day + 'T00:00:00Z').toISOString().slice(0,10) === day;
const norm = v => {
  let s=String(v); if(!/^\d+(\.\d+)?$/.test(s)) throw Error('Invalid unsigned decimal');
  let [a,b='']=s.split('.'); a=a.replace(/^0+(?=\d)/,'');b=b.replace(/0+$/,'');return b?a+'.'+b:a;
};
export function exactAmount(value) {
  const s=norm(value), n=Number(s);
  if (!Number.isFinite(n)||n<=0||n>Number.MAX_SAFE_INTEGER||norm(n)!==s) throw Error('Amount cannot be represented exactly');
  return n;
}
const idOf = o => o?._id ?? o?.id;
const getArray=(row,k)=>{const v=row[k]??[];if(!Array.isArray(v)||v.some(x=>typeof x!=='string'))throw Error('Unsupported '+k+' field');return [...v]};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const rowFields=new Set(['_id','note','account','category','amount','displayDate','with','isDelete','owner','lastEditBy','exclude_report','images','mark_report','campaign','latitude','longtitude','metadata','remind','parent','related','address','version','createdAt','updatedAt','lastUpdate','createdDate','modifiedDate','source','isPublic']);
const hasContent=v=>v!==undefined&&v!==null&&v!==''&&v!==false&&v!==0 && (!(Array.isArray(v))||v.length>0) && (typeof v!=='object'||Object.keys(v).length>0);
export function ordinaryCategory(c) {
  const meta=String(c?.metadata??'').toUpperCase();
  const name=String(c?.name??'').normalize('NFC').toLowerCase().trim();
  return [1,2].includes(Number(c?.type)) && (!/^IS_/.test(meta)||['IS_OTHER_INCOME','IS_OTHER_EXPENSE','IS_INTEREST','IS_GIVE'].includes(meta)) &&
    !['đi vay','thu nợ','cho vay','trả nợ','tiền chuyển đi','tiền chuyển đến','thanh toán','rút tiền','nạp sàn','thu sàn'].includes(name);
}
export function view(row) { return {
  id:idOf(row),walletId:idOf(row.account),categoryId:idOf(row.category),type:Number(row.category?.type),
  amount:norm(row.amount),date:row.displayDate?.slice(0,10),note:row.note??'',excludeReport:Boolean(row.exclude_report),
}; }
function fullRow(row, categoryId) {
  if(!row||row.isDelete||!idOf(row)||!idOf(row.account)||!categoryId)throw Error('Active transaction required');
  if(hasContent(row.related)||hasContent(row.parent)||hasContent(row.address))
    throw Error('Linked transactions or rows with addresses require manual reconciliation; no safe update payload');
  // Server-owned provenance is not part of the documented writable sync object.
  // Limit to private rows with known provenance and check it on read-back.
  if(row.isPublic===true || (row.source!==undefined && !['manual','mobile_notification'].includes(row.source)))
    throw Error('Public or unsupported transaction provenance');
  if(Object.keys(row).some(k=>!rowFields.has(k)&&hasContent(row[k])))throw Error('Unrecognized transaction fields: refusing full-replace update');
  if(typeof row.displayDate!=='string'||!validDate(row.displayDate.slice(0,10)))throw Error('Invalid existing transaction date');
  if(row.metadata!=null&&typeof row.metadata!=='string')throw Error('Unsupported metadata format');
  for(const k of ['latitude','longtitude','remind'])if(row[k]!=null&&(!Number.isFinite(row[k])))throw Error('Unsupported '+k+' field');
  return {
    a:exactAmount(row.amount),ac:idOf(row.account),c:categoryId,cp:getArray(row,'campaign'),dd:row.displayDate,
    er:Boolean(row.exclude_report),f:2,gid:idOf(row),im:getArray(row,'images'),
    la:row.latitude??0,lo:row.longtitude??0,md:row.metadata??'{}',mr:Boolean(row.mark_report),
    n:row.note??'',p:getArray(row,'with'),rd:row.remind??0,version:0,
  };
}
export function planUpdate(row, currentCategory, targetCategory, patch, {allowTransferRetag=false}={}) {
  const openingRow=['Số tiền ban đầu','Điều chỉnh số dư','Số tiền hiện có'].includes(row.note??'');
  const openingReportOnly=openingRow && patch.excludeReport===true && patch.amount===undefined &&
    patch.date===undefined && patch.categoryId===undefined && [1,2].includes(Number(currentCategory?.type));
  const pairedTransferRetag=allowTransferRetag===true && ordinaryCategory(currentCategory) &&
    Number(currentCategory.type)===2 && targetCategory?.metadata==='IS_OUTGOING_TRANSFER' &&
    Number(targetCategory.type)===2 && row.exclude_report===true && patch.excludeReport===true &&
    patch.amount===undefined && patch.date===undefined && patch.categoryId===idOf(targetCategory);
  if((!ordinaryCategory(currentCategory)||!ordinaryCategory(targetCategory))&&!openingReportOnly&&!pairedTransferRetag)
    throw Error('Only ordinary income/expenses may be updated (except excluding an unlinked opening balance from reports)');
  if(idOf(currentCategory)!==idOf(row.category)||Number(currentCategory.type)!==Number(row.category?.type))throw Error('Existing category mismatch');
  if(![patch.note,patch.amount,patch.date,patch.categoryId,patch.excludeReport].some(v=>v!==undefined))throw Error('Provide at least one field to update');
  const before=view(row);const original=fullRow(row,idOf(currentCategory));const item={...original,c:idOf(targetCategory)};
  if(patch.amount!==undefined)item.a=exactAmount(patch.amount);
  if(patch.excludeReport!==undefined){if(typeof patch.excludeReport!=='boolean')throw Error('excludeReport must be boolean');item.er=patch.excludeReport;}
  if(patch.note!==undefined){if(typeof patch.note!=='string'||!patch.note.trim())throw Error('A nonempty note is required');item.n=patch.note.trim().normalize('NFC')}
  if(patch.date!==undefined){
    if(!validDate(patch.date))throw Error('Invalid date');
    // Keep the timestamp suffix. Date changes involving app-owned metadata
    // could leave a conflicting receipt timestamp; refuse those.
    if(patch.date!==before.date&&item.md&&item.md!=='{}')throw Error('Metadata-bearing date changes need separate review');
    item.dd=patch.date+item.dd.slice(10);
  }
  const after={id:item.gid,walletId:item.ac,categoryId:item.c,type:Number(targetCategory.type),amount:norm(item.a),date:item.dd.slice(0,10),note:item.n,excludeReport:item.er};
  return {before,after,item,sourceBefore:row.source,publicBefore:row.isPublic,changed:!same(original,item)};
}
export function verifyUpdate(row, plan) {
  if(!row||row.isDelete)return false;
  try {
    if(!same(view(row),plan.after))return false;
    if(plan.sourceBefore!==undefined && row.source!==plan.sourceBefore)return false;
    if(plan.publicBefore!==undefined && Boolean(row.isPublic)!==Boolean(plan.publicBefore))return false;
    // Compare the complete serialized writable fields, not only the changed one.
    return same(fullRow(row,plan.after.categoryId),plan.item);
  } catch { return false; }
}
