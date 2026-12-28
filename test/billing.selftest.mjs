// No real billable API: fake only the fetch transport and exercise real parsing and settlement.
import assert from 'node:assert/strict';
import {apiChatCompletion} from '../lib/validators.mjs';
import {usageRecord,settleBilling,summarizeBilling,validatePricing,formatBilling} from '../lib/auto/billing.mjs';
import {authorize,settle,reserve} from '../lib/auto/ledger.mjs';
import {planDigest} from '../lib/auto/proof.mjs';
const pricing=validatePricing({currency:'CNY',gpuPerHour:4,
  models:{demo:{inputPerMillion:2,outputPerMillion:6,cachedPerMillion:1}}});
assert.throws(()=>validatePricing({currency:'USD',gpuPerHour:-1}));
assert.throws(()=>validatePricing({currency:'?',gpuPerHour:1}));
assert.throws(()=>validatePricing({currency:'CNY',models:{bad:{inputPerMillion:'0.3'}}}));
assert.notEqual(planDigest({pricing}),planDigest({pricing:null}));
const key='test-secret-never-logged';
const entries=[],original=globalThis.fetch;
let payload,httpError=false;
const call=()=>apiChatCompletion({baseUrl:'https://offline.invalid',apiKey:key,model:'demo',payload:'fixture only',
  onUsage:r=>entries.push(r)});
try {
  globalThis.fetch=async()=>({ok:!httpError,status:httpError?429:200,json:async()=>payload,text:async()=>JSON.stringify(payload)});
  payload={usage:{prompt_tokens:120,completion_tokens:56,total_tokens:176,cost:.035,currency:'USD',secret:key},
    choices:[{message:{content:JSON.stringify({usage:{cost:444,currency:'USD'}})}}]};
  assert.equal((await call()).ok,true);
  assert.deepEqual(entries[0].reported,{amount:.035,currency:'USD'});
  assert.equal(entries[0].total,176);
  payload={usage:{input_tokens:1000,output_tokens:100,input_tokens_details:{cached_tokens:400}},
    choices:[{message:{content:'truncated'},finish_reason:'length'}]};
  assert.equal((await call()).ok,false);
  assert.equal(entries[1].total,1100);
  httpError=true;
  payload={error:'server error',usage:{cost:{amount:.1,currency:'EUR'}}};
  assert.equal((await call()).ok,false);
  assert.equal(entries.length,3);
  assert.ok(!JSON.stringify(entries).includes(key));
}finally{globalThis.fetch=original;}
const state={planSha:'plan',phase:'preview',limits:{rounds:2,modelCalls:10,wallMinutes:120,gpuHours:3},pricing};
authorize(state,'plan',0);
const p=reserve(state,'review',{calls:4},100);
const a=settle(state,p.id,{status:'failed',usage:entries,elapsedMs:200},300);
settle(state,p.id,{status:'succeeded',usage:entries,elapsedMs:100},400);
assert.equal(state.receipts.length,1);
assert.deepEqual(a.billing.entries[1].estimated,{currency:'CNY',amount:.0022});
assert.equal(a.billing.entries[0].estimated,null);
const gpu=reserve(state,'trial',{gpus:2,seconds:3600},1000);
settle(state,gpu.id,{status:'succeeded',elapsedMs:1800000},1801000);
const totals=summarizeBilling(state.receipts);
assert.equal(totals.gpuMs,3600000);
assert.deepEqual(totals.reported,{USD:.035,EUR:.1});
assert.deepEqual(totals.estimated,{CNY:4.0022});
assert.equal(totals.calls,4);
assert.equal(totals.missingTokenCalls,2);
assert.equal(totals.knownTokens,1276);
assert.equal(totals.unknownCalls,1);
assert.equal(totals.partial,true);
const unknown=summarizeBilling([{calls:1,gpuMs:5}]);
assert.equal(unknown.tokens,null);
assert.equal(unknown.unknownGpuJobs,1);
assert.deepEqual(unknown.reported,{});
assert.match(formatBilling(unknown),/未知/);
assert.equal(usageRecord({usage:{total_tokens:-1,cost:'1',currency:'USD'}},'demo').reported,null);
assert.equal(usageRecord({usage:{input_tokens:10,output_tokens:2,total_tokens:110}},'demo').total,null);
assert.equal(usageRecord({usage:{prompt_tokens:10,completion_tokens:20,cost:.2}},'demo').reported,null);
const free=settleBilling([usageRecord({usage:{total_tokens:0,cost:0,currency:'USD'}},'demo')],1,0,null);
assert.equal(free.entries[0].reported.amount,0);
console.log('R05 simulated API only. Includes rejected response, error, idempotency, cached token, currencies and unknown CLI');
console.log(formatBilling(totals));
