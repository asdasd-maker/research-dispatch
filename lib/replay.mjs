// Installed into a handoff directory. Only read data and recompute statistics.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {compareReplications,formatMeasurement} from './outcomes.mjs';
import {measureExperiment,describeChecks} from './experiment-checks.mjs';
import {canonicalHash} from './replication.mjs';

const read=p=>{
  if(!/^[a-z0-9_][a-z0-9_.\/-]+$/i.test(p)||p.split('/').some(v=>!v||v.startsWith('.')))throw Error('无效复算路径');
  const url=new URL(p,import.meta.url);
  const file=fileURLToPath(url);
  if(!fs.lstatSync(file).isFile())throw Error('缺少实文件 · '+p);
  return fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n');
};
const json=p=>JSON.parse(read(p));
const sha=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const manifest=json('manifest.json');
if(!manifest.refs?.length)throw Error('缺少复算清单');
for(const ref of manifest.refs) {
  if(sha(read(ref.file))!==ref.sha)throw Error('复算材料已变更 · '+ref.file);
}
const plan=json('plan.json'),method=json('method.json'),protocol=json('protocol.json');
for(const name of ['candidate','ablation']){
  const {program,repoFiles}=method[name];
  if(sha({program,repoFiles})!==plan[name==='candidate'?'methodSha':'ablationSha'])throw Error('代码版本不匹配');
}
if(sha(protocol.base)!==plan.base||sha(protocol.scorer)!==plan.scorer)throw Error('基线或评分器已改变');
function run(condition) {
  const values={};
  for(const name of ['base','candidate','ablation'])values[name]=read(condition+'/'+name+'.jsonl').trim().split('\n').map(line=>JSON.parse(line));
  const measurement=measureExperiment(values,plan,condition);
  const record=json(condition+'/execution.json');
  if(record.inputSha!==sha(plan[condition])||record.scorerSha!==plan.scorer ||
    record.executions.length!==3||!record.executions.every(e=>sha(values[e.arm])===e.rowsSha))throw Error('执行回执与读数不匹配');
  console.log(condition,formatMeasurement(measurement),describeChecks(measurement));
  return {condition,jobId:record.jobId,methodSha:plan.methodSha,planSha:sha(read('plan.json')),
    inputSha:record.inputSha,resultSha:canonicalHash(values),seed:plan[condition].seed,mode:plan.mode,measurement};
}
const result=compareReplications(run('trial'),run('replica'));
console.log(result.status,result.reason);
if(result.status!=='reliable')process.exitCode=1;
