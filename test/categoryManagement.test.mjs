import test from 'node:test';import assert from 'node:assert/strict';
import {categoryCatalog,planCreate,planEdit,verifyCategoryRows,verifyCategoryLabel} from '../src/categoryManagement.js';
import {MobileMoneyloverClient} from '../src/mobileClient.js';
const accounts=[{_id:'w1',name:'Bank',account_type:0},{_id:'w2',name:'Cash',account_type:0},{_id:'w3',name:'Goal',account_type:5}];
const cat=(id,wallet,name,icon,type=2,parent)=>({_id:id,account:{_id:wallet},name,icon,type,metadata:'',group:0,...(parent?{parent:{_id:parent}}:{})});
const labels=[{_id:'parent',name:'Household',icon:'icon_1',type:2,metadata:'',categories:['p1','p2'],exclude_accounts:['w3']},{_id:'child',name:'Beverages',icon:'icon_2',type:2,metadata:'',parent:{_id:'parent'},categories:['c1','c2'],exclude_accounts:['w3']}];
const categories=[cat('p1','w1','Household','icon_1'),cat('p2','w2','Household','icon_1'),cat('c1','w1','Beverages','icon_2',2,'p1'),cat('c2','w2','Beverages','icon_2',2,'p2')];
const inv={accounts,categories,labels};
const create={name:'Transit',type:2,icon:'icon_2',walletIds:['w1','w2'],parentLabelId:'parent'};
const edit={labelId:'child',expectedName:'Beverages',expectedIcon:'icon_2',name:'Drinks',icon:'icon_1'};
const catFrom=(x)=>cat(x.gid,x.ac,x.n,x.ic,x.t,x.pi);
const labelFrom=x=>({_id:x.gid,name:x.n,icon:x.ic,type:x.t,metadata:x.md,categories:x.c,exclude_accounts:x.eac,...(x.pi?{parent:{_id:x.pi}}:{})});
test('catalog maps global groups, exact icon and parent, and per-wallet names',()=>{const c=categoryCatalog(inv);assert.equal(c.labelCount,2);assert.equal(c.categoryCount,4);assert.equal(c.groups[1].parent,'Household');assert.deepEqual(c.groups[1].wallets,['Bank','Cash']);assert.equal(c.icons.find(x=>x.icon==='icon_2').groups[0],'Beverages')});
test('create respects wallet scope and both parent layers',()=>{const p=planCreate(inv,create);assert.equal(p.categoryItems.length,2);assert.deepEqual(p.categoryItems.map(x=>x.pi),['p1','p2']);assert.equal(p.labelItem.pi,'parent');assert.deepEqual(p.labelItem.eac,['w3']);const after={...inv,categories:[...categories,...p.categoryItems.map(catFrom)],labels:[...labels,labelFrom(p.labelItem)]};assert.ok(verifyCategoryRows(after,p));assert.ok(verifyCategoryLabel(after,p));assert.equal(verifyCategoryRows({...after,categories:after.categories.slice(0,-1)},p),false)});
test('duplicate or unknown icon or invalid parent/savings scope refused',()=>{assert.throws(()=>planCreate(inv,{...create,name:'household'}),/already exists/);assert.throws(()=>planCreate(inv,{...create,icon:'unknown'}),/verified icon/);assert.throws(()=>planCreate(inv,{...create,type:1}),/parent/);assert.throws(()=>planCreate(inv,{...create,walletIds:['w3']}),/special savings/)});
test('edit retains wallet-local IDs, parent group, label scope and protected fields',()=>{const p=planEdit(inv,edit);assert.deepEqual(p.categoryItems.map(x=>[x.gid,x.pi]),[['c1','p1'],['c2','p2']]);assert.equal(p.labelItem.pi,'parent');assert.deepEqual(p.labelItem.eac,['w3']);const after={...inv,categories:[...categories.slice(0,2),...p.categoryItems.map(catFrom)],labels:[labels[0],labelFrom(p.labelItem)]};assert.ok(verifyCategoryRows(after,p));assert.ok(verifyCategoryLabel(after,p));assert.throws(()=>planEdit(inv,{...edit,expectedName:'old'}),/changed/);assert.throws(()=>planEdit({...inv,labels:[labels[0],{...labels[1],metadata:'IS_PAYMENT'}]},edit),/System-defined/);assert.throws(()=>planEdit(inv,{...edit,name:'Household'}),/duplicate/)});
test('mock MCP category mutation verifies rows before pushing label',async()=>{const origFetch=globalThis.fetch;let cs=structuredClone(categories),ls=structuredClone(labels),pushes=[];globalThis.fetch=async(url,opt)=>{const reply=data=>new Response(JSON.stringify({status:true,data}),{status:200});if(url.endsWith('/sync/pull/account'))return reply(accounts);if(url.endsWith('/sync/pull/category/v2'))return reply(cs);if(url.endsWith('/sync/pull/label'))return reply(ls);if(url.includes('/sync/push/')){const items=JSON.parse(JSON.parse(opt.body).data).d;pushes.push(url);if(url.endsWith('/category/v2')){for(const item of items)cs=cs.filter(x=>x._id!==item.gid).concat(catFrom(item))}else if(url.endsWith('/label')){for(const item of items)ls=ls.filter(x=>x._id!==item.gid).concat(labelFrom(item))}else throw Error('unexpected push');return reply(items.map(x=>({gid:x.gid,syncFlag:x.f})));}throw Error('unexpected '+url)};try{const c=new MobileMoneyloverClient('mock',{client:'mock'});const d=await c.manageCategory(edit,'edit');assert.equal(d.status,'dry_run');assert.equal(pushes.length,0);const x=await c.manageCategory({...edit,execute:true},'edit');assert.equal(x.status,'verified');assert.equal(pushes.length,2);assert.ok(pushes[0].endsWith('/category/v2'));assert.ok(pushes[1].endsWith('/label'));const y=await c.manageCategory({...create,icon:'icon_1',execute:true},'create');assert.equal(y.status,'verified');assert.equal(pushes.length,4)}finally{globalThis.fetch=origFetch}});
import {planDuplicateLabelRemoval,verifyDuplicateLabelRemoval,findAutoLabel,adoptAutoLabel} from '../src/categoryManagement.js';
test('exact duplicate unused label only removal retains intended category rows',()=>{const duplicate={...labels[1],_id:'duplicate'};delete duplicate.parent;const data={...inv,labels:[...labels,duplicate]};const p=planDuplicateLabelRemoval(data,'child','duplicate',[]);assert.equal(p.item.gid,'duplicate');assert.equal(p.item.f,3);assert.equal(verifyDuplicateLabelRemoval(inv,p),true);assert.throws(()=>planDuplicateLabelRemoval(data,'child','duplicate',[{category:{_id:'c1'}}]),/transactions/);assert.throws(()=>planDuplicateLabelRemoval({...data,labels:[...data.labels,{_id:'other',parent:{_id:'duplicate'}}]},'child','duplicate',[]),/parent/);});
test('adopt server-generated matching root label instead of creating a second',()=>{const p=planCreate(inv,create);const l={...labelFrom(p.labelItem),_id:'auto'};delete l.parent;const found=findAutoLabel({...inv,labels:[...labels,l]},p);assert.equal(found._id,'auto');const a=adoptAutoLabel(p,found);assert.equal(a.labelItem.f,2);assert.equal(a.label.id,'auto');assert.equal(a.labelItem.pi,'parent');});
import {planEmptyCategoryRemoval,verifyEmptyCategoryRemoval} from '../src/categoryManagement.js';
test('empty category deletion requires no transactions, children or budget references',()=>{
 const input={labelId:'child',expectedName:'Beverages',expectedCategoryIds:['c1','c2']};
 const p=planEmptyCategoryRemoval(inv,[],[],[],input);assert.deepEqual(p.categoryItems.map(x=>[x.gid,x.f,x.version,x.isDelete]),[['c1',3,1,true],['c2',3,1,true]]);assert.equal(p.labelItem.f,3);
 const after={...inv,categories:categories.slice(0,2),labels:[labels[0]]};
 assert.equal(verifyEmptyCategoryRemoval(after,p),true);
 assert.throws(()=>planEmptyCategoryRemoval(inv,[{category:{_id:'c1'}}],[],[],input),/active transactions/);
 assert.throws(()=>planEmptyCategoryRemoval(inv,[],[{labels:[{_id:'child'}]}],[],input),/budget/);
 assert.throws(()=>planEmptyCategoryRemoval(inv,[],[],[{category:'c1'}],input),/budget/);
 assert.throws(()=>planEmptyCategoryRemoval(inv,[],[],[],{labelId:'parent',expectedName:'Household',expectedCategoryIds:['p1','p2']}),/children/);
});

import {resolveTransactionCategory} from '../src/categoryManagement.js';
test('transaction guard requires wallet-local active row and matching label; never accepts stale or duplicate labels',()=>{
 assert.equal(resolveTransactionCategory(inv,'w1',{categoryId:'c1'})._id,'c1');
 assert.equal(resolveTransactionCategory(inv,'w2',{categoryName:'Beverages',type:2})._id,'c2');
 assert.equal(resolveTransactionCategory(inv,'w2',{categoryId:'c1'}),null);
 assert.equal(resolveTransactionCategory(inv,'w1',{categoryId:'invented'}),null);
 assert.throws(()=>resolveTransactionCategory({...inv,labels:labels.slice(0,1)},'w1',{categoryId:'c1'}),/inconsistent/);
 assert.throws(()=>resolveTransactionCategory({...inv,labels:[labels[0],{...labels[1],name:'Wrong'}]},'w1',{categoryId:'c1'}),/inconsistent/);
 assert.throws(()=>resolveTransactionCategory({...inv,labels:[...labels,{...labels[1],_id:'dup'}]},'w1',{categoryId:'c1'}),/inconsistent/);
});
test('stale renamed orphan rows may be removed only with exact alternative healthy category and no references',()=>{
 const ghosts=[cat('g1','w1','Beverages','icon_1'),cat('g2','w2','Beverages','icon_1')];
 const gl={_id:'ghost',name:'Game',icon:'icon_1',type:2,metadata:'',categories:['g1','g2'],exclude_accounts:['w3']};
 const data={...inv,labels:[...labels,gl],categories:[...categories,...ghosts]};
 const request={labelId:'ghost',expectedName:'Game',expectedCategoryIds:['g1','g2'],expectedRowName:'Beverages'};
 const plan=planEmptyCategoryRemoval(data,[],[],[],request);
 assert.deepEqual(plan.rows.map(r=>r.id),['g1','g2']);
 assert.ok(verifyEmptyCategoryRemoval(inv,plan));
 assert.throws(()=>planEmptyCategoryRemoval(data,[{category:{_id:'g1'}}],[],[],request),/active transactions/);
 assert.throws(()=>planEmptyCategoryRemoval({...data,labels:[labels[0],gl]},[],[],[],request),/healthy replacement/);
 assert.throws(()=>planEmptyCategoryRemoval(data,[],[{labels:[{_id:'ghost'}]}],[],request),/budget/);
});
test('a missing named group is created and read back before transaction push; no dry-run writes',async()=>{
 const original=globalThis.fetch;let cs=structuredClone(categories),ls=structuredClone(labels),ts=[],pushes=[];
 const reply=data=>new Response(JSON.stringify({status:true,data}),{status:200});
 globalThis.fetch=async(url,opts)=>{
  if(url.endsWith('/sync/pull/account'))return reply(accounts);
  if(url.endsWith('/sync/pull/category/v2'))return reply(cs);
  if(url.endsWith('/sync/pull/label'))return reply(ls);
  if(url.endsWith('/sync/pull/transaction/v2'))return reply(ts);
  const items=JSON.parse(JSON.parse(opts.body).data).d;pushes.push(url);
  if(url.endsWith('/sync/push/category/v2'))cs=cs.concat(items.map(catFrom));
  else if(url.endsWith('/sync/push/label'))ls=ls.concat(items.map(labelFrom));
  else if(url.endsWith('/sync/push/transaction/v2')){
   for(const x of items){assert.ok(cs.some(r=>r._id===x.c));assert.ok(ls.some(l=>l.categories.includes(x.c)));ts.push({_id:x.gid,account:{_id:x.ac},category:{_id:x.c,type:2},amount:x.a,note:x.n,displayDate:x.dd});}
  }else throw Error('Unexpected '+url);
  return reply(items.map(x=>({gid:x.gid,syncFlag:x.f})));
 };
 try{
  const c=new MobileMoneyloverClient('mock',{client:'mock'});
  const args={walletId:'w1',categoryName:'Transit',type:2,newCategory:{walletIds:['w1','w2'],icon:'icon_2',parentLabelId:'parent'},amount:50,date:'2026-12-31',note:'Test fixture'};
  assert.equal((await c.ensureTransactionCategory(args)).status,'category_creation_required');
  assert.equal(pushes.length,0);
  const saved=await c.addTransaction(args);assert.equal(saved.note,'Test fixture');assert.equal(pushes.length,3);
  assert.ok(pushes[0].endsWith('/category/v2'));assert.ok(pushes[1].endsWith('/label'));assert.ok(pushes[2].endsWith('/transaction/v2'));
  assert.equal((await c.ensureTransactionCategory(args)).status,'existing');assert.equal(pushes.length,3);
 }finally{globalThis.fetch=original;}
});
