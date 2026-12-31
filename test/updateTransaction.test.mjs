import test,{afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {MobileMoneyloverClient} from '../src/mobileClient.js';
import {planUpdate,verifyUpdate} from '../src/updateTransaction.js';
const wallet='bank',cat={_id:'food',name:'Sinh Hoạt',type:2,metadata:'',account:wallet};
const other={_id:'shop',name:'Shopee',type:2,metadata:'',account:wallet};
const raw={_id:'fixed-id',account:{_id:wallet},category:{_id:cat._id,type:2},amount:112.975,displayDate:'2026-12-30T19:02:00+07:00',note:'Dinner',with:['friend'],campaign:['event'],images:['receipt'],latitude:10.7,longtitude:106.7,remind:142,metadata:'{"test":true}',exclude_report:true,mark_report:true,isDelete:false};
const fetchReal=globalThis.fetch;
afterEach(()=>globalThis.fetch=fetchReal);
function fixture({mode='success',existing=raw}={}){
  let row=structuredClone(existing),pushes=[],pulls=0;
  const reply=(data,extra={})=>new Response(JSON.stringify({status:true,data,...extra}),{status:200});
  globalThis.fetch=async(url,opts)=>{
    if(url.endsWith('/sync/pull/account'))return reply([{_id:wallet,name:'Bank'}]);
    if(url.endsWith('/sync/pull/category/v2'))return reply([cat,other]);
    if(url.endsWith('/sync/pull/label'))return reply([cat,other].map(r=>({_id:'label-'+r._id,name:r.name,type:r.type,categories:[r._id],exclude_accounts:[]})));
    if(url.endsWith('/sync/pull/transaction/v2')){pulls++;return reply([row]);}
    if(url.endsWith('/sync/push/transaction/v2')){
      const item=JSON.parse(JSON.parse(opts.body).data).d[0];pushes.push(item);
      if(mode==='reject')return reply([],{failedItems:[{gid:item.gid}]});
      if(mode!=='no-commit'){
        row={...row,_id:item.gid,category:{_id:item.c,type:2},amount:item.a,displayDate:item.dd,note:item.n,with:item.p,campaign:item.cp,images:item.im,latitude:item.la,longtitude:item.lo,remind:item.rd,metadata:item.md,exclude_report:item.er,mark_report:item.mr};
        if(mode==='corrupt')row.images=[];
      }
      if(mode==='timeout-after-commit'||mode==='no-commit')throw Error('network failed');
      return reply([{gid:item.gid,syncFlag:item.f}]);
    }
    throw Error('unexpected '+url);
  };
  return {client:new MobileMoneyloverClient('mock-token',{client:'mock-client'}),pushes,pulls:()=>pulls};
}
const input={transactionId:raw._id,walletId:wallet,note:'GrabFood - Cơm phủ trứng',amount:'112.985'};
test('dry run computes exact change without any push',async()=>{const f=fixture();const x=await f.client.updateTransaction(input);assert.equal(x.status,'dry_run');assert.equal(x.after.amount,'112.985');assert.equal(f.pushes.length,0)});
test('verified update is full replacement using f=2 and old gid',async()=>{const f=fixture();const r=await f.client.updateTransaction({...input,categoryId:'shop',execute:true});assert.equal(r.status,'verified');assert.equal(f.pushes.length,1);const p=f.pushes[0];assert.equal(p.gid,raw._id);assert.equal(p.f,2);assert.equal(p.version,0);assert.equal(p.c,'shop');assert.equal(p.dd,raw.displayDate);assert.equal(p.md,raw.metadata);assert.deepEqual(p.im,raw.images);assert.deepEqual(p.cp,raw.campaign);assert.deepEqual(p.p,raw.with);assert.equal(p.la,raw.latitude);assert.equal(p.lo,raw.longtitude);assert.equal(p.rd,raw.remind);assert.equal(p.er,true);assert.equal(p.mr,true);assert.ok(f.pulls()>=2);});
test('timeout after commit verified from fresh read, never retried',async()=>{const f=fixture({mode:'timeout-after-commit'});const r=await f.client.updateTransaction({...input,execute:true});assert.equal(r.status,'verified_after_error');assert.equal(f.pushes.length,1)});
for(const mode of ['reject','no-commit','corrupt'])test(mode+' does not claim success or retry',async()=>{const f=fixture({mode});const r=await f.client.updateTransaction({...input,execute:true});assert.equal(r.status,'uncertain_not_retried');assert.equal(f.pushes.length,1)});
test('same values return already_current with zero writes',async()=>{const f=fixture();const r=await f.client.updateTransaction({...input,note:raw.note,amount:String(raw.amount),execute:true});assert.equal(r.status,'already_current');assert.equal(f.pushes.length,0)});
test('stale expected snapshot does not write',async()=>{const f=fixture();await assert.rejects(f.client.updateTransaction({...input,execute:true,expected:{amount:'20',date:'2026-12-30',note:raw.note,categoryId:cat._id}}),/changed since selection/);assert.equal(f.pushes.length,0)});
test('wallet mismatch and invalid category refused',async()=>{const f=fixture();await assert.rejects(f.client.updateTransaction({...input,walletId:'other',execute:true}),/not found/);await assert.rejects(f.client.updateTransaction({...input,categoryId:'invalid',execute:true}),/Unknown category/);assert.equal(f.pushes.length,0)});
test('linked, address and unknown meaningful fields refused',()=>{for(const extra of [{related:'transfer'},{parent:{_id:'loan'}},{address:{name:'place'}},{magic:'unknown'}])assert.throws(()=>planUpdate({...raw,...extra},cat,cat,input),/Linked|Unrecognized/)});
test('system debt categories and amount precision rejected',()=>{assert.throws(()=>planUpdate(raw,{...cat,metadata:'IS_DEBT'},cat,input),/ordinary/);assert.throws(()=>planUpdate(raw,cat,cat,{amount:'1.000000000000000001'}),/represented exactly/)});
test('date update preserves time and rejects metadata-bearing changes',()=>{const clean={...raw,metadata:'{}'};const p=planUpdate(clean,cat,cat,{date:'2026-12-31'});assert.equal(p.item.dd,'2026-12-31T19:02:00+07:00');assert.throws(()=>planUpdate(raw,cat,cat,{date:'2026-12-31'}),/Metadata-bearing/);assert.throws(()=>planUpdate(clean,cat,cat,{date:'2026-02-30'}),/Invalid date/)});
test('exclude report updates only the flag and preserves balances',async()=>{const f=fixture({existing:{...raw,exclude_report:false}});const r=await f.client.updateTransaction({transactionId:raw._id,walletId:wallet,excludeReport:true,execute:true});assert.equal(r.status,'verified');assert.equal(r.before.amount,r.after.amount);assert.equal(r.before.excludeReport,false);assert.equal(r.after.excludeReport,true);assert.equal(f.pushes[0].er,true);assert.equal(f.pushes[0].gid,raw._id)});
test('only an unlinked opening balance may use report exclusion in transfer category',()=>{const transfer={...cat,name:'Tiền chuyển đến',type:1};const opening={...raw,note:'Số tiền ban đầu',category:{_id:cat._id,type:1},exclude_report:false};assert.equal(planUpdate(opening,transfer,transfer,{excludeReport:true}).item.er,true);assert.throws(()=>planUpdate(opening,transfer,transfer,{excludeReport:true,amount:'100'}),/ordinary/);assert.throws(()=>planUpdate({...opening,related:'linked'},transfer,transfer,{excludeReport:true}),/Linked/);assert.throws(()=>planUpdate({...opening,note:'Transfer'},transfer,transfer,{excludeReport:true}),/ordinary/)});
test('known server-owned source allowed but verified; public transactions refused',()=>{const privateRow={...raw,source:'manual',isPublic:false};const p=planUpdate(privateRow,cat,cat,{excludeReport:true});assert.ok(verifyUpdate(privateRow,p));assert.equal(verifyUpdate({...privateRow,source:'mobile_notification'},p),false);assert.throws(()=>planUpdate({...privateRow,isPublic:true},cat,cat,{excludeReport:true}),/Public/);assert.throws(()=>planUpdate({...privateRow,source:'unknown'},cat,cat,{excludeReport:true}),/provenance/)});
