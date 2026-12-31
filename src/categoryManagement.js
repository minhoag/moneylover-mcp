// Android category + label sync protocol: notsuhas/moneylover-kit,
// src/api/backends/mobile/structure.ts (MIT). The per-wallet category ID is
// used by transactions; the label controls global grouping and wallet scope.
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
const verifiedIconAssets=JSON.parse(readFileSync(new URL('../data/verified-category-icons.json',import.meta.url),'utf8'));
const id=x=>x?._id??x?.id;
const parent=x=>id(x?.parent)??null;
const wallet=x=>typeof x?.account==='string'?x.account:id(x?.account);
const norm=x=>String(x??'').trim().normalize('NFC');
const lower=x=>norm(x).toLocaleLowerCase('vi');
const unique=a=>[...new Set(a)];
const sorted=a=>[...a].sort();
const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const gid=()=>randomUUID().replaceAll('-','');
const safeCatKeys=new Set(['_id','name','icon','metadata','type','account','isDelete','group','parent','version','id','owner','lastEditBy','createdAt','updatedAt']);
const safeLabelKeys=new Set(['_id','name','icon','metadata','type','parent','isDelete','categories','exclude_accounts','version','owner','lastEditBy','createdAt','updatedAt']);
const knownIcon=(inventory,icon)=>{
  if(typeof icon!=='string'||!icon.trim()||!inventory.categories.concat(inventory.labels).some(c=>c.icon===icon)&&!Object.hasOwn(verifiedIconAssets,icon))
    throw Error('Select an existing, verified icon code from the category catalog');
  return icon;
};
const checkName=n=>{const s=norm(n);if(!s||s.length>100)throw Error('Group name must contain 1–100 characters');return s};
const catView=c=>({id:id(c),name:c.name,icon:c.icon,type:Number(c.type),walletId:wallet(c),parentId:parent(c),metadata:c.metadata??'',group:c.group??0});
const labelView=l=>({id:id(l),name:l.name,icon:l.icon,type:Number(l.type),parentId:parent(l),metadata:l.metadata??'',categoryIds:sorted(l.categories??[]),excludedWalletIds:sorted(l.exclude_accounts??[])});
export function categoryCatalog(inv){
  const {accounts,categories,labels}=inv;
  const walletNames=new Map(accounts.map(w=>[id(w),w.name]));
  const labelById=new Map(labels.map(l=>[id(l),l]));
  const catsById=new Map(categories.map(c=>[id(c),c]));
  const seen=new Set(labels.flatMap(l=>l.categories??[]));
  const groups=labels.map(l=>({id:id(l),name:l.name,icon:l.icon,type:Number(l.type),parentId:parent(l),parent:labelById.get(parent(l))?.name??null,system:Boolean(l.metadata),wallets:(l.categories??[]).map(c=>walletNames.get(wallet(catsById.get(c)))??null),categoryCount:(l.categories??[]).length}));
  const ungrouped=categories.filter(c=>!seen.has(id(c))).map(c=>({...catView(c),wallet:walletNames.get(wallet(c))??null}));
  const icons=unique([...labels,...categories].map(c=>c.icon).filter(i=>typeof i==='string').concat(Object.keys(verifiedIconAssets))).sort().map(icon=>({icon,groups:unique(groups.filter(g=>g.icon===icon).map(g=>g.name)),...(verifiedIconAssets[icon]?{description:verifiedIconAssets[icon].description}:{} )}));
  return {wallets:accounts.map(a=>({id:id(a),name:a.name,archived:Boolean(a.archived)})),groups,ungrouped,icons,categoryCount:categories.length,labelCount:labels.length};
}
function makeCategory(row,f,localId){
 return {ac:row.walletId,gid:row.id,n:row.name,ic:row.icon,t:row.type,md:row.metadata,gr:row.group,id:localId,...(row.parentId?{pi:row.parentId}:{}),f,version:0};
}
function makeLabel(row,f){return {gid:row.id,n:row.name,ic:row.icon,t:row.type,md:row.metadata,...(row.parentId?{pi:row.parentId}:{}),c:row.categoryIds,eac:row.excludedWalletIds,f,v:0};}
function assertNameAvailable(inv,name,exceptLabel=null,exceptCats=[]){
  if(inv.labels.some(l=>id(l)!==exceptLabel&&lower(l.name)===lower(name))||inv.categories.some(c=>!exceptCats.includes(id(c))&&lower(c.name)===lower(name)))throw Error('Group name already exists; refusing duplicate');
}
function summary(plan){return {label:plan.label,rows:plan.rows,operation:plan.operation};}
export function planCreate(inv,input){
 const name=checkName(input.name),icon=knownIcon(inv,input.icon),type=Number(input.type);
 if(![1,2].includes(type))throw Error('Use type 1 income or 2 expense');
 assertNameAvailable(inv,name);
 if(!Array.isArray(input.walletIds)||!input.walletIds.length||unique(input.walletIds).length!==input.walletIds.length)throw Error('Explicit distinct wallet scope required');
 for(const wid of input.walletIds){const w=inv.accounts.find(a=>id(a)===wid);if(!w||w.archived||w.isDelete||Number(w.account_type)===5)throw Error('Wallet not active or is a special savings wallet');}
 const p=input.parentLabelId?inv.labels.find(l=>id(l)===input.parentLabelId):null;
 if(input.parentLabelId&&(!p||Number(p.type)!==type||p.metadata))throw Error('Choose an existing custom parent of the same type');
 const rows=input.walletIds.map((wid,i)=>{
  const parentRow=p?inv.categories.find(c=>(p.categories??[]).includes(id(c))&&wallet(c)===wid):null;
  if(p&&!parentRow)throw Error('Parent must exist in every requested wallet');
  return {id:gid(),name,icon,type,walletId:wid,parentId:parentRow?id(parentRow):null,metadata:'',group:0};
 });
 const label={id:gid(),name,icon,type,parentId:p?id(p):null,metadata:'',categoryIds:sorted(rows.map(r=>r.id)),excludedWalletIds:sorted(inv.accounts.map(id).filter(wid=>!input.walletIds.includes(wid)))};
 return {operation:'create',label,rows,categoryItems:rows.map((r,i)=>makeCategory(r,1,90001+i)),labelItem:makeLabel(label,1),before:inv};
}
export function planEdit(inv,input){
 const l=inv.labels.find(x=>id(x)===input.labelId);
 if(!l)throw Error('Group not found by exact label ID');
 if(l.metadata)throw Error('System-defined groups cannot be edited with this tool');
 if(l.name!==input.expectedName||l.icon!==input.expectedIcon)throw Error('Group changed since selection; refresh first');
 if(input.name===undefined&&input.icon===undefined)throw Error('Specify a new name or icon');
 if(Object.keys(l).some(k=>!safeLabelKeys.has(k)))throw Error('Unrecognized label field; refusing full-replace edit');
 const original=labelView(l),name=input.name===undefined?original.name:checkName(input.name),icon=input.icon===undefined?original.icon:knownIcon(inv,input.icon);
 assertNameAvailable(inv,name,original.id,original.categoryIds);
 const rows=inv.categories.filter(c=>original.categoryIds.includes(id(c)));
 if(rows.length!==original.categoryIds.length||!rows.length||rows.some(c=>c.metadata||Number(c.type)!==original.type||c.name!==original.name||c.icon!==original.icon||Object.keys(c).some(k=>!safeCatKeys.has(k))))throw Error('Group rows do not match label, or contain unsupported fields');
 for(const c of rows){
  if(original.parentId){const p=inv.labels.find(x=>id(x)===original.parentId);if(!p||!(p.categories??[]).includes(parent(c)))throw Error('Category hierarchy inconsistent');}
  else if(parent(c))throw Error('Unexpected parent in wallet category');
 }
 const label={...original,name,icon},expected=rows.map(c=>({...catView(c),name,icon}));
 return {operation:'edit',label,rows:expected,categoryItems:expected.map((r,i)=>makeCategory(r,2,90001+i)),labelItem:makeLabel(label,2),before:inv,unchanged:original.name===name&&original.icon===icon};
}
const byId=(rows,fn)=>Object.fromEntries(rows.map(x=>[id(x),fn(x)]).sort(([a],[b])=>a.localeCompare(b)));
export function verifyCategoryRows(inv,plan){
 const actual=inv.categories;const expectedIds=new Set(plan.rows.map(r=>r.id));
 const untouchedBefore=plan.before.categories.filter(c=>!expectedIds.has(id(c))),untouchedAfter=actual.filter(c=>!expectedIds.has(id(c)));
 return plan.rows.every(r=>{const c=actual.find(x=>id(x)===r.id);return c&&eq(catView(c),r);}) &&
   eq(byId(untouchedBefore,catView),byId(untouchedAfter,catView));
}
export function verifyCategoryLabel(inv,plan){
 const found=inv.labels.find(l=>id(l)===plan.label.id);
 return Boolean(found&&eq(labelView(found),plan.label)&&eq(byId(plan.before.labels.filter(l=>id(l)!==plan.label.id),labelView),byId(inv.labels.filter(l=>id(l)!==plan.label.id),labelView)));
}
export const categoryPlanSummary=summary;
// Some builds auto-create a root label while its new wallet rows sync. Only
// clean up a duplicate if BOTH labels refer to exactly the same unused rows;
// keep the intended parent whose links match every per-wallet category.
export function planDuplicateLabelRemoval(inv,keepId,duplicateId,transactions){
 const a=inv.labels.find(l=>id(l)===keepId),b=inv.labels.find(l=>id(l)===duplicateId);
 if(!a||!b||keepId===duplicateId||a.metadata||b.metadata)throw Error('Two distinct custom labels required');
 const x=labelView(a),y=labelView(b);
 if(x.name!==y.name||x.icon!==y.icon||x.type!==y.type||!eq(x.categoryIds,y.categoryIds)||!eq(x.excludedWalletIds,y.excludedWalletIds)||!x.categoryIds.length)throw Error('Not exact duplicate label membership');
 if(y.parentId&&y.parentId!==x.parentId)throw Error('Duplicate has conflicting parent');
 if(inv.labels.some(l=>parent(l)===duplicateId))throw Error('Duplicate is used as a parent');
 const rows=inv.categories.filter(c=>x.categoryIds.includes(id(c)));
 if(rows.length!==x.categoryIds.length)throw Error('Category membership incomplete');
 const p=x.parentId?inv.labels.find(l=>id(l)===x.parentId):null;
 if(x.parentId&&!p)throw Error('Intended parent missing');
 if(rows.some(c=>p?!(p.categories??[]).includes(parent(c)):Boolean(parent(c))))throw Error('Intended hierarchy mismatch');
 if(transactions.some(t=>!t.isDelete&&x.categoryIds.includes(id(t.category))))throw Error('Category already has transactions; no label removal attempted');
 return {keepId,duplicateId,item:{...makeLabel(y,3),v:1,isDelete:true},before:inv,beforeRows:rows.map(catView)};
}
export function verifyDuplicateLabelRemoval(inv,p){
 const labels=inv.labels.filter(l=>id(l)!==p.duplicateId);
 return !inv.labels.some(l=>id(l)===p.duplicateId)&&
 eq(byId(labels,labelView),byId(p.before.labels.filter(l=>id(l)!==p.duplicateId),labelView))&&
 eq(byId(inv.categories,catView),byId(p.before.categories,catView));
}
export function findAutoLabel(inv,plan){
 const matches=inv.labels.filter(l=>l.name===plan.label.name&&l.icon===plan.label.icon&&Number(l.type)===plan.label.type&&!l.metadata&&eq(sorted(l.categories??[]),plan.label.categoryIds)&&eq(sorted(l.exclude_accounts??[]),plan.label.excludedWalletIds)&&(!parent(l)||parent(l)===plan.label.parentId));
 return matches.length===1?matches[0]:null;
}
export function adoptAutoLabel(plan,l){
 const label={...plan.label,id:id(l)};
 return {...plan,label,labelItem:makeLabel(label,2)};
}

// Delete a real, explicitly approved empty custom group. This is different
// from duplicate-label repair: remove its own per-wallet rows AND label.
export function planEmptyCategoryRemoval(inv,transactions,labelBudgets,walletBudgets,input){
 const l=inv.labels.find(x=>id(x)===input.labelId);
 if(!l||l.metadata||l.name!==input.expectedName)throw Error('Expected exact custom label/name');
 const old=labelView(l),ids=sorted(input.expectedCategoryIds??[]);
 if(!ids.length||!eq(ids,old.categoryIds)||unique(ids).length!==ids.length)throw Error('Label membership changed');
 if(Object.keys(l).some(k=>!safeLabelKeys.has(k)))throw Error('Unknown label fields; no deletion');
 const rows=inv.categories.filter(c=>ids.includes(id(c)));
 // A stale label may retain unused rows renamed to an existing group. Permit
 // removal only with exact expected row name and a separate healthy matching
 // category in each wallet; never delete the actual surviving group.
 const expectedRowName=input.expectedRowName??old.name;
 if(rows.length!==ids.length||rows.some(c=>c.metadata||c.name!==expectedRowName||Number(c.type)!==old.type||Object.keys(c).some(k=>!safeCatKeys.has(k))))throw Error('Category rows changed or unsupported');
 if(expectedRowName!==old.name){
   for(const r of rows){
     const alternatives=inv.categories.filter(c=>!ids.includes(id(c))&&wallet(c)===wallet(r)&&c.name===expectedRowName&&Number(c.type)===old.type&&inv.labels.some(k=>id(k)!==old.id&&k.name===expectedRowName&&Number(k.type)===old.type&&(k.categories??[]).includes(id(c))));
     if(alternatives.length!==1)throw Error('No unique healthy replacement for stale category row');
   }
 }
 if(inv.labels.some(t=>id(t)!==old.id&&(parent(t)===old.id||(t.categories??[]).some(k=>ids.includes(k))))||inv.categories.some(c=>ids.includes(parent(c))))throw Error('Category has children or references');
 if(transactions.some(t=>!t.isDelete&&ids.includes(typeof t.category==='string'?t.category:id(t.category))))throw Error('Category has active transactions; refusing deletion');
 if(labelBudgets.some(b=>!b.isDelete&&(b.labels??[]).some(k=>id(k)===old.id))||walletBudgets.some(b=>!b.isDelete&&ids.includes(typeof b.category==='string'?b.category:id(b.category))))throw Error('Category is still used by a budget');
 return {label:old,rows:rows.map(catView),before:inv,categoryItems:rows.map((r,i)=>({...makeCategory(catView(r),3,90001+i),version:1,isDelete:true})),labelItem:{...makeLabel(old,3),v:1,isDelete:true}};
}
export function verifyEmptyCategoryRowsRemoved(inv,p){
 const gone=new Set(p.rows.map(r=>r.id));
 return !inv.categories.some(r=>gone.has(id(r)))&&eq(byId(inv.categories,catView),byId(p.before.categories.filter(r=>!gone.has(id(r))),catView));
}
export function verifyEmptyCategoryRemoval(inv,p){
 return verifyEmptyCategoryRowsRemoved(inv,p)&&!inv.labels.some(l=>id(l)===p.label.id)&&eq(byId(inv.labels,labelView),byId(p.before.labels.filter(l=>id(l)!==p.label.id),labelView));
}

// Transaction category lookup is against fresh wallet rows AND their global
// label, not names or guessed IDs alone. A mismatched/stale label fails closed.
export function resolveTransactionCategory(inv,walletId,selector){
 if(!inv.accounts.some(w=>id(w)===walletId&&!w.isDelete&&!w.archived))throw Error("Transaction wallet is not active");
 const candidates=inv.categories.filter(c=>!c.isDelete&&wallet(c)===walletId&&
   (selector.categoryId!==undefined?(id(c)===selector.categoryId||Boolean(c.metadata)&&c.metadata===selector.categoryId):lower(c.name)===lower(selector.categoryName))&&
   (selector.type===undefined||Number(c.type)===Number(selector.type)));
 const valid=candidates.filter(c=>{
   const memberships=inv.labels.filter(l=>!l.isDelete&&(l.categories??[]).includes(id(c)));
   if(memberships.length!==1)return false;
   const l=memberships[0];
   if(lower(l.name)!==lower(c.name)||Number(l.type)!==Number(c.type)||(l.exclude_accounts??[]).includes(walletId))return false;
   if(parent(c)){
     const p=inv.categories.find(r=>id(r)===parent(c)&&wallet(r)===walletId&&!r.isDelete);
     const pl=inv.labels.find(x=>id(x)===parent(l)&&!x.isDelete);
     if(!p||!pl||!(pl.categories??[]).includes(id(p)))return false;
   }
   return !parent(l)||inv.labels.some(x=>id(x)===parent(l)&&!x.isDelete);
 });
 if(valid.length===1)return valid[0];
 if(candidates.length)throw Error('Category label/link is inconsistent or ambiguous; repair existing group first');
 return null;
}
