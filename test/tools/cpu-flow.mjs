// Entire shipping CLI path, no executor injection. Explicit test setup uses a local
// immutable image, source snapshot and deterministic text-producing worker commands.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {initProject} from '../../lib/workflow.mjs';
import {readTask,jobDir} from '../../lib/auto/store.mjs';
import {metricFor} from '../fixtures/offline-programs.mjs';

const image=process.env.RD_TEST_IMAGE;
assert.match(image||'',/^sha256:[a-f0-9]{64}$/,'set RD_TEST_IMAGE to a local Python 3 Linux image ID');
const tmp=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'rd-real-cpu-')));
const root=path.join(tmp,'study');
const topic='cpu-acceptance';
const workDir=path.join(tmp,'work');
const src=path.join(workDir,'repositories','reference');
fs.mkdirSync(src,{recursive:true});
fs.writeFileSync(path.join(src,'reference.py'),'def example(i,seed):\n    return (37*i+seed)%100+(seed%7)/10\n\ndef cutoff():\n    return 0\n');
fs.writeFileSync(path.join(src,'policy.py'),'offset=0\n');
fs.writeFileSync(path.join(src,'README.md'),'Offline fixture for a numerical classification task. No external sources.\n');
initProject(root,{topic});
const script=fileURLToPath(new URL('../fixtures/offline-model.mjs',import.meta.url));
const layout={version:2,default_backends:['codex','claude'],lineup:{scout:{seat:'codex',model:'offline-scout'},
  diverge:{seat:'codex',model:'alpha',count:1,use_dead_ends:true},
  review:[{seat:'codex',model:'alpha'},{seat:'claude',model:'beta'}],
  novelty:{seat:'claude',model:'offline-search'}},
  seats:['codex','claude'].map((id,i)=>({
    id,command:process.execPath,argv:[script,'docker',id],enabled:true,kind:'cli',payload_position:'stdin',
    output:'stdout',identity:{kind:'fixed',model:'fixture-'+i},model_override:'fixture-'+i,
  }))};
fs.writeFileSync(path.join(root,'dispatch','seats.json'),JSON.stringify(layout));
const config={target:{kind:'local',workDir,image,devices:[],cpus:1,memoryMB:256,seconds:60,interpreter:'python3',
  editableFiles:['reference.py','policy.py'],
  repositories:[{url:'https://github.com/example/reference',folder:'reference'}],allowGithub:false,allowImagePull:false},
  workers:{generators:['codex:alpha','claude:beta'],perModel:1},metric:metricFor('acc'),paperCount:2,maxRepairs:0,
  limits:{modelCalls:45,gpuHours:0,rounds:2,wallMinutes:30}};
fs.writeFileSync(path.join(root,'dispatch/automation.json'),JSON.stringify(config));
const bin=process.env.RD_TEST_INSTALLED_CLI||fileURLToPath(new URL('../../bin/dispatch.mjs',import.meta.url));
if(process.env.RD_TEST_INSTALLED_CLI){
  const manifest=JSON.parse(fs.readFileSync(path.resolve(path.dirname(bin),'../package.json'),'utf8'));
  assert.equal(manifest.name,'research-dispatch');
  console.log('Installed CLI verified',manifest.name,manifest.version);
}
const env=Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(systemroot|windir|comspec|path|pathext|temp|tmp|userprofile|home|programfiles.*|programdata|os|lang|localappdata|appdata)$/i.test(name)));
env.DSH_HOME=path.join(tmp,'home');env.AGY_SKIP_LIVE_MODELS='1';
function cli(...args) {
  const run=spawnSync(process.execPath,[bin,'auto',...args,'--topic',topic,'--json'],{
    cwd:root,env,encoding:'utf8',windowsHide:true,maxBuffer:8*1024*1024,timeout:600000});
  if(run.status!==0)throw new Error(args[0]+' '+run.status+' '+run.stdout?.slice(-1550)+' '+run.stderr?.slice(-900));
  return JSON.parse(run.stdout);
}
let passed=false;
try{
  const p=cli('plan','离线合成分类研究 · 固定 CPU 镜像与样本');
  assert.equal(p.phase,'preview');
  const b=cli('start','--confirm',p.planSha,'--revision',String(p.revision));
  console.log('baseline',b.phase,b.baseline?.value,b.exclusions);
  assert.equal(b.phase,'awaiting_baseline');
  assert.equal(b.baseline.value,70);
  const completed=cli('accept','--confirm',b.baseline.confirm,'--revision',String(b.revision));
  assert.equal(completed.phase,'awaiting_verdict',JSON.stringify(completed.events));
  const winning=completed.candidates.find(x=>x.id===completed.winner);
  assert.equal(completed.candidates[0].trial.delta,-30);
  assert.equal(winning.trial.delta,26);
  assert.equal(winning.replica.delta,26);
  assert.equal(cli('verify').checks.length,3);
  assert.equal(completed.usage.gpuMs,0);
  const s=readTask(root,topic);
  assert.equal(winning.trial.ablation.control,74);
  assert.equal(winning.replica.ablation.status,'supported');
  assert.equal(winning.trial.mechanism.status,'supported');
  assert.equal(fs.readFileSync(path.join(src,'policy.py'),'utf8'),'offset=0\n');
  assert.match(fs.readFileSync(path.join(src,'reference.py'),'utf8'),/return 0/);
  const win=s.candidates.find(c=>c.id===s.winner);
  const receipt=JSON.parse(fs.readFileSync(path.join(root,win.trial.ref.file),'utf8'));
  assert.equal(new Set(receipt.output.execution.executions.map(x=>x.treeSha)).size,3);
  assert.equal(new Set(receipt.output.execution.executions.map(x=>x.programSha)).size,1);
  console.log('R06 immutable original, same harness, three source trees, two patched Python files, clean scorer');
  console.log('Verified',JSON.stringify({phase:completed.phase,image,usage:completed.usage,winner:completed.winner,
    measuredJobs:s.receipts.filter(r=>r.calls===0).map(({key,status,elapsedMs})=>({key,status,elapsedMs}))}));
  if(process.env.RD_EVIDENCE) {
    const out=path.join(process.env.RD_EVIDENCE,'local-container');
    fs.mkdirSync(out,{recursive:true});
    const rel=jobDir(topic);
    const files=[...s.baseline.refs,...s.candidates.flatMap(c=>c.refs),...s.receipts.flatMap(c=>[c.request,c.output])];
    for(const file of new Set([...files.map(x=>x.file),rel+'/report.md',rel+'/state.json',rel+'/costs.json'])){
      const to=path.join(out,file);
      fs.mkdirSync(path.dirname(to),{recursive:true});
      fs.copyFileSync(path.join(root,file),to);
    }
    fs.writeFileSync(path.join(out,'README.md'),'# CPU 容器验收样本\n\n合成论文和模拟模型返回。真实镜像、源码、候选补丁、分类计算、评分与独立复验。只供离线复核，不是科研结论。\n');
  }
  passed=true;
}finally{
  if(passed)fs.rmSync(tmp,{recursive:true,force:true});
  else console.log('Only test files remain in',tmp);
}
