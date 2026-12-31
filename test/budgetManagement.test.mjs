import test from 'node:test';
import assert from 'node:assert/strict';
import {planBudgetCreate,verifyBudgetCreate} from '../src/budgetManagement.js';
import {MobileMoneyloverClient} from '../src/mobileClient.js';
const ws=[{_id:'w',name:'Bank'}],cs=[{_id:'c',name:'Food',type:2,account:{_id:'w'}}];
const input={walletId:'w',categoryId:'c',amount:'2800000',startDate:'2027-01-01',endDate:'2027-01-31',repeat:false};
test('exact user-supplied Android serializer; local wallet/category IDs only',()=>{
const p=planBudgetCreate([],ws,cs,input);
assert.match(p.item.gid,/^[a-f0-9]{32}$/);
assert.deepEqual(p.item,{a:2800000,ac:'w',c:'c',sd:'2027-01-01',ed:'2027-01-31',f:1,gid:p.item.gid,rp:false,version:0});
assert.throws(()=>planBudgetCreate([],ws,cs,{...input,walletId:'all'}),/not yet verified/);
assert.throws(()=>planBudgetCreate([],ws,cs,{...input,categoryId:'unknown'}),/expense category/);
});
test('existing overlap, exact duplicate and full readback checks',()=>{
const p=planBudgetCreate([],ws,cs,input);const row={_id:p.item.gid,account:{_id:'w'},category:{_id:'c'},amount:2800000,startDate:'2027-01-01',endDate:'2027-01-31',repeat:false};
assert.equal(verifyBudgetCreate([row],p.expected).verified,true);
assert.equal(verifyBudgetCreate([{...row,amount:5}],p.expected).verified,false);
assert.ok(planBudgetCreate([row],ws,cs,input).existing);
assert.throws(()=>planBudgetCreate([row],ws,cs,{...input,amount:'3000000'}),/overlapping/);
});
test('mobile calls confirmed budget endpoint with string envelope and verifies new record; mocks only',async()=>{
 const old=globalThis.fetch;let rows=[],pushed=0;
 globalThis.fetch=async(url,opts)=>{
 const json=JSON.parse(opts.body);const reply=data=>({ok:true,status:200,text:async()=>JSON.stringify({status:true,data})});
 if(url.endsWith('/sync/pull/account'))return reply(ws);
 if(url.endsWith('/sync/pull/category/v2'))return reply(cs);
 if(url.endsWith('/sync/pull/transaction/v2'))return reply([]);
 if(url.endsWith('/sync/pull/budget/v2'))return reply(rows);
 if(url.endsWith('/sync/push/budget')){
  pushed++;assert.equal(typeof json.data,'string');assert.equal(json.av,7158);assert.equal(opts.headers.appversion,'7158');
  let x=JSON.parse(json.data).d[0];assert.equal(x.version,0);rows.push(x);
  return reply([{gid:x.gid,syncFlag:1}]);
 }
 throw Error('Unexpected route');
 };
 try{const c=new MobileMoneyloverClient('mock',{client:'mock'});assert.equal((await c.createBudget(input)).status,'dry_run');assert.equal(pushed,0);const result=await c.createBudget({...input,execute:true});assert.equal(result.status,'verified');assert.equal(pushed,1);assert.equal((await c.createBudget({...input,execute:true})).status,'already_exists');assert.equal(pushed,1);}finally{globalThis.fetch=old;}
});

import {planBudgetUpdate,verifyBudgetUpdate} from '../src/budgetManagement.js';
test('single existing budget update keeps gid and all fields and increments revision',()=>{
const row={_id:'b1',account:{_id:'w'},category:{_id:'c'},amount:2800000,startDate:'2027-01-01',endDate:'2027-01-31',repeat:false,version:4};
const p=planBudgetUpdate([row],ws,cs,{budgetId:'b1',expectedAmount:'2800000',expectedVersion:4,amount:'3000000'});
assert.deepEqual(p.item,{a:3000000,ac:'w',c:'c',sd:'2027-01-01',ed:'2027-01-31',f:2,gid:'b1',rp:false,version:5});
assert.equal(verifyBudgetUpdate([{...row,amount:3000000,version:5}],p.after).verified,true);
assert.equal(verifyBudgetUpdate([{...row,amount:3000000,version:4}],p.after).verified,false);
assert.throws(()=>planBudgetUpdate([row],ws,cs,{budgetId:'b1',expectedAmount:'2800000',expectedVersion:3,amount:'3000000'}),/changed/);
assert.throws(()=>planBudgetUpdate([{...row,unexpectedField:'keep'}],ws,cs,{budgetId:'b1',expectedAmount:'2800000',expectedVersion:4,amount:'3000000'}),/Unknown/);
});
test('mobile update budget submits exactly one item and verifies revision',async()=>{
 const old=globalThis.fetch;
 let rows=[{gid:'budget-1',a:2800000,ac:'w',c:'c',sd:'2027-01-01',ed:'2027-01-31',rp:false,version:0},{gid:'budget-2',a:1000000,ac:'w',c:'other',sd:'2027-01-01',ed:'2027-01-31',rp:false,version:1}],pushed=0;
 globalThis.fetch=async(url,opts)=>{
 const json=JSON.parse(opts.body);const reply=data=>({ok:true,status:200,text:async()=>JSON.stringify({status:true,data})});
 if(url.endsWith('/sync/pull/account'))return reply(ws);
 if(url.endsWith('/sync/pull/category/v2'))return reply(cs);
 if(url.endsWith('/sync/pull/transaction/v2'))return reply([]);
 if(url.endsWith('/sync/pull/budget/v2'))return reply(rows);
 if(url.endsWith('/sync/push/budget')){const d=JSON.parse(json.data).d;assert.equal(d.length,1);assert.equal(d[0].f,2);assert.equal(d[0].version,1);assert.equal(d[0].gid,'budget-1');pushed++;rows=rows.map(b=>b.gid===d[0].gid?d[0]:b);return reply([{gid:d[0].gid,syncFlag:2}]);}
 throw Error('Unexpected route');
 };
 try{const c=new MobileMoneyloverClient('mock',{client:'mock'});const input={budgetId:'budget-1',expectedAmount:'2800000',expectedVersion:0,amount:'3000000'};assert.equal((await c.updateBudget(input)).status,'dry_run');assert.equal(pushed,0);assert.equal((await c.updateBudget({...input,execute:true})).status,'verified');assert.equal(pushed,1);assert.equal(rows[1].a,1000000);}finally{globalThis.fetch=old;}
});
test('live pull omits version: require acknowledged revision + exact scope and date snapshot; verify only with ack',()=>{
 const row={_id:'b1',account:{_id:'w'},category:'c',amount:2800000,start_date:'2027-01-01T00:00:00.000Z',end_date:'2027-01-31T00:00:00.000Z',isRepeat:false,isDelete:false};
 const input={budgetId:'b1',expectedAmount:'2800000',expectedVersion:1,amount:'3000000'};
 assert.throws(()=>planBudgetUpdate([row],ws,cs,input),/omits revision/);
 const evidence={revisionSource:'last_acknowledged',expectedWalletId:'w',expectedCategoryId:'c',expectedStartDate:'2027-01-01',expectedEndDate:'2027-01-31',expectedRepeat:false};
 const plan=planBudgetUpdate([row],ws,cs,{...input,...evidence});
 assert.equal(plan.item.version,2);
 assert.equal(verifyBudgetUpdate([{...row,amount:3000000}],plan.after,false).verified,false);
 const v=verifyBudgetUpdate([{...row,amount:3000000}],plan.after,true);
 assert.equal(v.verified,true);assert.equal(v.revisionReadback,false);assert.equal(v.revisionAcknowledged,true);
 assert.throws(()=>planBudgetUpdate([row],ws,cs,{...input,...evidence,expectedRepeat:true}),/omits revision/);
});
test('global budget get uses distinct label endpoint only',async()=>{
 const old=globalThis.fetch;let calls=[];
 globalThis.fetch=async(url,opts)=>{calls.push(url);assert.equal(opts.method,'POST');return {ok:true,status:200,text:async()=>JSON.stringify({status:true,data:[{_id:'label-budget'},{_id:'deleted',isDelete:true}]})}};
 try{const c=new MobileMoneyloverClient('mock',{client:'mock'});assert.deepEqual(await c.getLabelBudgets(),[{_id:'label-budget'}]);assert.equal(calls.length,1);assert.ok(calls[0].endsWith('/sync/pull/budget-label'));}finally{globalThis.fetch=old;}
});
import {planGlobalCreate,planGlobalUpdate,verifyGlobalBudget} from '../src/globalBudgetManagement.js';
const gw=[{_id:'w1',name:'Bank',currency_id:4,account_type:0},{_id:'w2',name:'Credit',currency_id:4,account_type:4}];
const gc={groups:[{id:'l1',name:'Food',type:2,wallets:['Bank','Credit']},{id:'l2',name:'Home',type:2,wallets:['Bank','Credit']}]};
const gi={name:'Ăn uống',labelIds:['l1'],walletIds:['w2','w1'],startDate:'2026-12-28',endDate:'2027-01-27',currencyId:4,amount:'2800000',repeat:false,budgetType:1};
test('global creation exact direct JSON, correct label and selected scope, overlap checks',()=>{
 const p=planGlobalCreate([],gw,gc,gi);
 assert.deepEqual(p.body,{label_id:['l1'],wallet_id:['w1','w2'],start_date:'2026-12-28',end_date:'2027-01-27',currency_id:4,amount:2800000,is_repeat:false,budget_type:1,name:'Ăn uống'});
 const row={_id:'gb1',name:'Ăn uống',accounts:[{_id:'w2'},{_id:'w1'}],labels:[{_id:'l1'}],amount:2800000,start_date:'2026-12-28T00:00:00.000Z',end_date:'2027-01-27T00:00:00.000Z',isRepeat:false,budgetType:1,currencyId:4,isDelete:false};
 assert.equal(verifyGlobalBudget([row],p.expected,'gb1').verified,true);
 assert.equal(verifyGlobalBudget([{...row,amount:5}],p.expected,'gb1').verified,false);
 assert.ok(planGlobalCreate([row],gw,gc,gi).already);
 assert.throws(()=>planGlobalCreate([row],gw,gc,{...gi,amount:'1'}),/Overlapping/);
 const upd=planGlobalUpdate([row],gw,gc,{budgetId:'gb1',expected:gi,patch:{amount:'2900000'}});
 assert.equal(upd.body.id,'gb1');assert.equal(upd.body.amount,2900000);
 assert.throws(()=>planGlobalUpdate([row],gw,gc,{budgetId:'gb1',expected:{...gi,amount:'5'},patch:{amount:'2900000'}}),/changed/);
});
test('global POST and PUT use next-api direct JSON with authenticated read-back',async()=>{
 const old=globalThis.fetch;let rows=[],writes=[];
 const accounts=gw.map(w=>({...w,isDelete:false,exclude_total:false}));
 const categories=accounts.map((w,i)=>({_id:'c'+i,name:'Food',type:2,account:{_id:w._id},isDelete:false,metadata:'',icon:'icon_73'}));
 const labels=[{_id:'l1',name:'Food',type:2,metadata:'',icon:'icon_73',categories:categories.map(c=>c._id),exclude_accounts:[],isDelete:false}];
 globalThis.fetch=async(url,opts)=>{
  const r=data=>({ok:true,status:200,text:async()=>JSON.stringify({status:true,data})});
  if(url.endsWith('/sync/pull/account'))return r(accounts);
  if(url.endsWith('/sync/pull/category/v2'))return r(categories);
  if(url.endsWith('/sync/pull/label'))return r(labels);
  if(url.endsWith('/sync/pull/transaction/v2'))return r([]);
  if(url.endsWith('/sync/pull/budget-label'))return r(rows);
  if(url.startsWith('https://next-api.moneylover.com/api/v1/budget')){
   const b=JSON.parse(opts.body);assert.equal(b.data,undefined);assert.equal(b.av,undefined);assert.equal(opts.redirect,'error');writes.push({method:opts.method,url});
   const gid=b.id??'global-fixture';rows=[{_id:gid,name:b.name,accounts:b.wallet_id.map(_id=>({_id,isDelete:false})),labels:b.label_id.map(_id=>({_id,isDelete:false})),amount:b.amount,start_date:b.start_date,end_date:b.end_date,isRepeat:b.is_repeat,budgetType:b.budget_type,currencyId:b.currency_id,isDelete:false}];
   return {ok:true,status:200,json:async()=>({status:200,data:{id:gid}})};
  }
  throw Error('unexpected mock endpoint '+url);
 };
 try{const c=new MobileMoneyloverClient('mock',{client:'mock'});assert.equal((await c.manageLabelBudget(gi,'create')).status,'dry_run');assert.equal(writes.length,0);const created=await c.manageLabelBudget({...gi,execute:true},'create');assert.equal(created.status,'verified');assert.equal(writes[0].method,'POST');assert.equal((await c.manageLabelBudget({...gi,execute:true},'create')).status,'already_exists');assert.equal(writes.length,1);const upd=await c.manageLabelBudget({budgetId:'global-fixture',expected:gi,patch:{amount:'2900000'},execute:true},'update');assert.equal(upd.status,'verified');assert.equal(writes[1].method,'PUT');assert.ok(writes[1].url.endsWith('/global-fixture'));}finally{globalThis.fetch=old;}
});
test('global no-spend budget allows exact zero amount but not negative',()=>{
 const r=planGlobalCreate([],gw,gc,{...gi,amount:'0'});
 assert.equal(r.body.amount,0);
 assert.throws(()=>planGlobalCreate([],gw,gc,{...gi,amount:'-1'}),/Invalid/);
});
import {planGlobalDelete,verifyGlobalDelete} from '../src/globalBudgetManagement.js';
test('global deletion uses exact snapshot, preserves all other budget fields',()=>{
 const row={_id:'gb1',name:'Ăn uống',accounts:[{_id:'w1'},{_id:'w2'}],labels:[{_id:'l1'}],amount:2800000,start_date:'2026-12-28',end_date:'2027-01-27',isRepeat:false,budgetType:1,currencyId:4,isDelete:false};
 const other={...row,_id:'gb2',name:'Home',labels:[{_id:'l2'}],amount:10000000};
 const p=planGlobalDelete([row,other],gw,gc,{budgetId:'gb1',expected:gi});
 assert.equal(verifyGlobalDelete([other],p).verified,true);
 assert.equal(verifyGlobalDelete([{...other,amount:5}],p).verified,false);
 assert.throws(()=>planGlobalDelete([row,other],gw,gc,{budgetId:'gb1',expected:{...gi,amount:'1'}}),/changed/);
});
test('Total uses empty wallet_id, custom period type 4, and matches empty accounts readback',()=>{
 const total={...gi,walletIds:[],budgetType:4};
 const p=planGlobalCreate([],gw,gc,total);
 assert.deepEqual(p.body.wallet_id,[]);assert.equal(p.body.budget_type,4);
 const row={_id:'gb-total',name:'Ăn uống',accounts:[],labels:[{_id:'l1'}],amount:2800000,start_date:'2026-12-28',end_date:'2027-01-27',isRepeat:false,budgetType:4,currencyId:4,isDelete:false};
 assert.equal(verifyGlobalBudget([row],p.expected,'gb-total').verified,true);
 assert.ok(planGlobalCreate([row],gw,gc,total).already);
 assert.throws(()=>planGlobalCreate([row],gw,gc,gi),/Overlapping/);
 assert.throws(()=>planGlobalCreate([],gw,gc,{...total,repeat:true}),/cannot repeat/);
 const explicit={...row,accounts:[{_id:'w1'},{_id:'w2'}],budgetType:1};
 const changed=planGlobalUpdate([explicit],gw,gc,{budgetId:'gb-total',expected:gi,patch:{walletIds:[],budgetType:4}});
 assert.deepEqual(changed.body.wallet_id,[]);assert.equal(changed.body.budget_type,4);
});
test('single-label budget may have empty name for automatic category display',()=>{const p=planGlobalCreate([],gw,gc,{...gi,name:'',walletIds:[],budgetType:4});assert.equal(p.body.name,'');});
