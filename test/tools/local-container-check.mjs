// Explicitly opt-in CPU-only check. Never pulls an image or mounts user data.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createExecutor,applyEdits} from '../../lib/auto/executor.mjs';
import {sha,newId} from '../../lib/auto/store.mjs';
import {compareReplications} from '../../lib/outcomes.mjs';
import {measureExperiment} from '../../lib/experiment-checks.mjs';

const image=process.env.RD_TEST_IMAGE;
assert.match(image||'',/^sha256:[a-f0-9]{64}$/,'set RD_TEST_IMAGE to a local Python 3 Linux image ID');
const workDir=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'rd-docker-cpu-')));
const data=path.join(workDir,'datasets');fs.mkdirSync(data);
fs.writeFileSync(path.join(data,'test.txt'),'test-sample');
const target={kind:'local',workDir,image,interpreter:'python3',devices:[],cpus:1,memoryMB:256,seconds:90,
 assets:[{name:'test.txt',sha256:sha('test-sample'),sizeMB:1}],allowImagePull:false,allowGithub:false};
const run=createExecutor(target);
const task=newId();
const control={entry:'main.py',files:{'main.py':`
import os,sys,json,glob
assert os.geteuid()!=0
assert open('/rd/data/test.txt','r').read() == 'test-sample'
assert not glob.glob('/dev/nvidia*')
assert os.listdir('/sys/class/net')==['lo']
for name in ['/rd/work/main.py', '/rd/data/test.txt']:
    try:
        with open(name,'a') as f: raise RuntimeError('write was allowed')
    except OSError: pass
with open('/tmp/test','w') as f:f.write('scratch')
p=json.load(sys.stdin)
n=p['steps']
dx=p['length']/n
area=sum(((i+0.5)*dx)**2*dx for i in range(n))
print(json.dumps(dict(id=p['id'],prediction=area,evaluations=n)))
`}};
const scorer={entry:'score.py',files:{'score.py':`
import sys,json
s=json.load(sys.stdin)
x=s['predictions'][0]
exact=s['condition']['length']**3/3
print(json.dumps(dict(id=x['id'],sample={'length':s['condition']['length']},evaluations=x['evaluations'],ms=x['evaluations'],error=abs(exact-x['prediction']))))
`}};
const candidate=applyEdits(control,[{file:'main.py',before:"n=p['steps']",after:"n=round(p['steps']*.8)"}]);
const ablation=applyEdits(control,[{file:'main.py',before:"n=p['steps']",after:"n=p['steps']-1"}]);
const metric={field:'ms',unit:'ms',goal:'min',change:'relative',threshold:15,uncertainty:'deterministic',
 constraints:[{field:'error',op:'<=',limit:.02,unit:'m',reduce:'max'}]};
const plan={metric,fields:['evaluations','error'],checks:{
  signals:[{field:'evaluations',stat:'delta',reduce:'mean',op:'<=',limit:-3,unit:'次'}],
  failures:[{field:'error',stat:'candidate',reduce:'max',op:'>',limit:.02,unit:'m'}]},
  trial:{id:'short',length:Math.cbrt(12*16**2*.018),steps:20},replica:{id:'long',length:Math.cbrt(12*20**2*.026),steps:25}};
let finished=false;
async function execute(condition){
  const id=newId(),inputs=plan[condition],deadline=Date.now()+90000;
  const job={action:'submit',task,id,deadline,spec:{type:condition,base:control,candidate,ablation,scorer,inputs}};
  const ack=await run(job);
  assert.equal(ack.status,'running',JSON.stringify(ack));
  let response;
  do{
    await new Promise(r=>setTimeout(r,500));
    response=await run({action:'query',task,id});
  }while(response.status==='running' && Date.now()<deadline+5000);
  assert.equal(response.status,'succeeded',JSON.stringify(response));
  assert.equal(response.output.image,image);
  assert.equal(response.logs.length,8,'local context and image inspection, three programs and three scores');
  const measurement=measureExperiment(response.output.arms,plan);
  const proof={jobId:id,mode:'scenario',planSha:sha(plan),methodSha:sha(candidate),inputSha:sha(inputs),
    resultSha:sha(response.output.arms),measurement,condition,elapsedMs:response.elapsedMs};
  console.log(JSON.stringify(proof));
  return proof;
}
try{
 const trial=await execute('trial'), replica=await execute('replica');
 const compare=compareReplications(trial,replica);
 assert.equal(trial.measurement.status,'supported');
 assert.equal(replica.measurement.constraints[0].b,.026);
 assert.equal(trial.measurement.ablation.control,19);
 assert.equal(replica.measurement.mechanism.status,'refuted');
 assert.equal(compare.status,'unsupported');
 console.log('Docker CPU verified. Model cost simulated at 1 ms/evaluation. Measured job time is elapsedMs. No network/GPU; read-only input and code.');
 const id=newId(),deadline=Date.now()+9000;
 const slow={entry:'wait.py',files:{'wait.py':'import time\ntime.sleep(90)\n'}};
 const waiting={action:'submit',task,id,deadline,spec:{type:'baseline',inputs:{sample:'timeout'},base:slow,scorer}};
 const ack=await run(waiting);
 assert.equal(ack.status,'running');
 let stopped;
 do{
   await new Promise(resolve=>setTimeout(resolve,750));
   stopped=await run({action:'query',task,id});
 }while(stopped.status==='running'&&Date.now()<deadline+17000);
 assert.equal(stopped.status,'timeout',JSON.stringify(stopped));
 assert.ok(stopped.elapsedMs<26000,JSON.stringify(stopped));
 console.log('A12 detached worker time limit enforced without client intervention',stopped.status,stopped.elapsedMs);
 finished=true;
}finally{
 if(finished)fs.rmSync(workDir,{recursive:true,force:true});
 else console.log('Isolated test workspace retained for diagnosis',workDir);
}
