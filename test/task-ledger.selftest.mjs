import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readTask,transact,taskPath,writeArtifact,reference,verifyRefs,evidenceView,readText} from '../lib/auto/store.mjs';
import {validateLimits,authorize,beginRound,reserve,settle,remaining} from '../lib/auto/ledger.mjs';

const limits={modelCalls:3,wallMinutes:45,gpuHours:.5,rounds:2};
const init=()=>({limits:validateLimits(limits),phase:'preview',planSha:'abc',round:0});
if(process.argv[2]==='--compete'){
  try{
    transact(process.argv[3],'race',1,s=>{reserve(s,'test',{calls:1},1000)});
    process.exitCode=0;
  }catch(e){if(e.code!=='STALE_TASK')throw e;process.exitCode=7;}
}else{
const a=init();
assert.throws(()=>reserve(a,'t',{calls:1},1000));
assert.throws(()=>authorize(a,'not-authorized',1000));
authorize(a,'abc',1000);
assert.throws(()=>authorize(a,'abc',1000));
assert.equal(beginRound(a,1100),true);
assert.equal(beginRound(a,1100),true);
assert.equal(beginRound(a,1100),false);
assert.equal(a.stop.code,'rounds');
const b=init();authorize(b,'abc',1000);
const first=reserve(b,'cost',{seconds:600,gpus:2},2000);
assert.equal(remaining(b,2000).gpuMs,600000);
assert.throws(()=>reserve(b,'concurrent',{calls:1},2001));
assert.equal(remaining(b,2000).gpuMs,600000);
assert.throws(()=>settle(b,first.id,{status:'succeeded'},3000));
assert.ok(b.pending);
settle(b,first.id,{status:'succeeded',elapsedMs:300000},302000);
assert.equal(remaining(b,302000).gpuMs,1200000);
settle(b,first.id,{status:'succeeded',elapsedMs:300000},302000);
assert.equal(remaining(b,302000).gpuMs,1200000);
assert.equal(reserve(b,'over',{seconds:1201,gpus:1},304000),null);
assert.equal(b.stop.code,'gpuHours');
const c=init();authorize(c,'abc',1000);
const trial=reserve(c,'scout',{calls:3},1100);
assert.equal(remaining(c,1100).modelCalls,0);
settle(c,trial.id,{status:'failed',elapsedMs:50},1200);
assert.equal(reserve(c,'retry',{calls:1},1200),null);
assert.equal(c.stop.code,'modelCalls');
const d=init();authorize(d,'abc',1000);
assert.equal(reserve(d,'job',{seconds:10},1000+45*60000-1000),null);
assert.equal(d.stop.code,'wallMinutes');
assert.throws(()=>validateLimits({...limits,gpuHours:-1}));
assert.throws(()=>validateLimits({...limits,rounds:Infinity}));
console.log('A01/A12 prior authorization, four hard limits, uncertainty, idempotent settlement');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'task-race-'));
try{
  const s=transact(root,'race',undefined,st=>{Object.assign(st,init());authorize(st,'abc',1000)},{create:true});
  assert.equal(s.revision,1);
  const jobs=await Promise.all([0,1,2].map(()=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[fileURLToPath(import.meta.url),'--compete',root],{windowsHide:true,stdio:'inherit'});
    child.on('error',reject);child.on('close',code=>resolve(code));
  })));
  assert.deepEqual(jobs.sort(),[0,7,7]);
  const after=readTask(root,'race');
  assert.equal(after.revision,2);
  assert.equal(remaining(after,2000).modelCalls,2);
  assert.throws(()=>taskPath('../bad'));
  const r=writeArtifact(root,'runs/a.txt','A\n');
  assert.ok(verifyRefs(root,[r]));
  const view=evidenceView(root);
  assert.equal(readText(view,r.file),'A\n');
  assert.throws(()=>readText(view,r.file,1));
  const other=path.join(root,'second');
  fs.mkdirSync(other);
  writeArtifact(other,r.file,'B\n');
  assert.equal(readText(evidenceView(other),r.file),'B\n');
  assert.throws(()=>writeArtifact(root,'runs/a.txt','B'));
  fs.writeFileSync(path.join(root,r.file),'changed');
  assert.ok(!verifyRefs(root,[r]));
  assert.ok(!verifyRefs(evidenceView(root),[r]),'new request must invalidate previous evidence reads');
  assert.notDeepEqual(reference(root,r.file),r);
  const statePath=path.join(root,taskPath('race'));
  const broken=JSON.parse(fs.readFileSync(statePath));broken.limits.modelCalls=1000;
  fs.writeFileSync(statePath,JSON.stringify(broken));
  assert.throws(()=>readTask(root,'race'),{code:'TASK_CORRUPT'});
  console.log('A11 three processes, one reservation. A15 stale state and modified artifacts rejected.');
}finally{fs.rmSync(root,{recursive:true,force:true})}
}
