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
