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
