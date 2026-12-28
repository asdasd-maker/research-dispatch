import assert from 'node:assert/strict';
import {compareReplications,measure} from '../lib/outcomes.mjs';
import {sha} from '../lib/auto/store.mjs';
import {rankQueue} from '../lib/auto/research.mjs';

const metric={field:'correct',unit:'%',goal:'max',threshold:2,change:'pp',uncertainty:'paired',minItems:80};
const data=offset=>Array.from({length:100},(_,id)=>({id,correct:id<70,sample:{feature:id+offset}}));
const treatment=a=>a.map(r=>({...r,correct:r.id<85}));
const run=(condition,seed,a,b,mode='samples')=>({condition,jobId:'job-'+seed,seed,
  planSha:'fixed',methodSha:'fixed',resultSha:sha({base:a,candidate:b}),inputSha:sha({seed}),
  mode,measurement:measure(a,b,metric)});
const original=data(0), b=treatment(original);
const first=run('trial',3,original,b);
const reverse=a=>a.slice().reverse().map(({correct,sample,id})=>({sample,id,correct,elapsedMs:800}));
const reordered=run('replica',7,reverse(original),reverse(b));
assert.notEqual(first.resultSha,reordered.resultSha);
assert.notEqual(compareReplications(first,reordered).status,'reliable','R01 reversed rows, same samples and renamed job');
const raw=a=>a.map(({id,correct})=>({id,correct}));
assert.notEqual(compareReplications(run('trial',1,raw(original),raw(b)),run('replica',2,raw(original).reverse(),raw(b).reverse())).status,'reliable','identical audit counterexample without sample witnesses');
const next=data(100);
assert.equal(compareReplications(first,run('replica',7,next,treatment(next))).status,'reliable');
const mixed=data(99);
assert.notEqual(compareReplications(first,run('replica',8,mixed,treatment(mixed))).status,'reliable','1 overlapping unit');
const relabel=(rows)=>rows.map(x=>({...x,id:'new'+x.id,sample:{...x.sample,seed:77,split:'new'}}));
assert.notEqual(compareReplications(first,run('replica',8,relabel(original),relabel(b))).status,'reliable');
assert.throws(()=>measure(original,treatment(next),metric),/样本/);
console.log('R01 stable paired fingerprints, sample-level overlap, labels, disjoint holdout');

const draw=(seed,used=seed,newDraw=seed)=>original.map(r=>({...r,seedUsed:used,drawSha:sha([r.id,newDraw])}));
const trial=run('trial',1,draw(1),treatment(draw(1)),'seed');
const rep=rows=>run('replica',2,rows,treatment(rows),'seed');
assert.equal(compareReplications(trial,rep(draw(2))).status,'reliable');
assert.notEqual(compareReplications(trial,rep(draw(2,1))).status,'reliable');
assert.notEqual(compareReplications(trial,rep(draw(2,2,1))).status,'reliable');
assert.notEqual(compareReplications(trial,rep(original)).status,'reliable');
console.log('R02 declared seeds alone are insufficient, bound realized draws required');

const evidence={sources:['arXiv','OpenAlex'],queries:['model update','sample dynamics'],confidence:.8,
  searchStatus:'complete',closest:[],note:'未发现同类机制'};
const queue=['high','low','unknown'].map(risk=>({id:risk,status:'screened',review:{score:18,votes:{go:1,revise:0}},novelty:{...evidence,risk},estimatedSeconds:30}));
assert.deepEqual(rankQueue(queue,{target:{seconds:60}}),['low'],'R03 unknown and high-risk work needs fresh evidence before trials');
console.log('R03 fail-closed novelty admission');

import {measureExperiment,prepareChecks,observedFields} from '../lib/experiment-checks.mjs';
import {validateTarget,validateSpec,variant} from '../lib/auto/executor.mjs';
import {validationPolicy,assessNovelty,generationCount} from '../lib/auto/policy.mjs';
import {mechanismRules} from './fixtures/offline-programs.mjs';
import {planDigest} from '../lib/auto/proof.mjs';
const features=(rows,v,w)=>rows.map(r=>({...r,falsePositive:r.id<v,miss:r.id<w}));
const arms={base:features(original,30,0),candidate:features(b,10,5),ablation:features(original,30,0)};
const fields=observedFields(arms.base,metric),rules=mechanismRules('acc');
const plan={fields,metric,checks:rules};
assert.deepEqual(fields,['falsePositive','miss']);
assert.equal(measureExperiment(arms,plan).status,'supported');
const seeded=(rows,seed)=>rows.map(r=>({...r,seedUsed:seed,drawSha:sha([r.id,seed])}));
const stochastic={...plan,mode:'seed',trial:{seed:3},replica:{seed:9}};
const experiment={base:seeded(arms.base,3),candidate:seeded(arms.candidate,3),ablation:seeded(arms.ablation,3)};
assert.equal(measureExperiment(experiment,stochastic,'trial').status,'supported');
assert.equal(measureExperiment(experiment,stochastic,'replica').status,'inconclusive');
for(const name of Object.keys(experiment)) {
 const mixed={...experiment,[name]:seeded(arms[name],9)};
 assert.equal(measureExperiment(mixed,stochastic,'trial').status,'inconclusive');
}
console.log('R02c actual seed is verified for each of the three arms, including ablation');
const denied=measureExperiment({...arms,candidate:features(b,10,10)},plan);
assert.equal(denied.effectStatus,'supported');
assert.equal(denied.mechanism.status,'refuted');
assert.equal(denied.status,'unsupported');
assert.equal(measureExperiment({...arms,candidate:features(b,30,0)},plan).status,'inconclusive');
assert.equal(measureExperiment({...arms,candidate:b},plan).status,'inconclusive');
assert.equal(measureExperiment({...arms,ablation:null},plan).status,'inconclusive');
assert.equal(measureExperiment({...arms,ablation:arms.candidate},plan).status,'inconclusive');
assert.throws(()=>measureExperiment({...arms,ablation:features(next,20,0)},plan),/样本/);
assert.throws(()=>prepareChecks({...rules,signals:[]},fields,metric),/机制信号/);
assert.throws(()=>prepareChecks({...rules,failures:[]},fields,metric),/失败条件/);
assert.throws(()=>prepareChecks({...rules,failures:[{...rules.signals[0],op:'>'}]},fields,metric));
assert.throws(()=>prepareChecks({...rules,signals:[{...rules.signals[0],field:'correct'}]},fields,metric));
assert.throws(()=>prepareChecks({...rules,signals:[{...rules.signals[0],field:'id'}]},fields,metric));
console.log('R02b executable failure condition vetoes positive accuracy result. Missing signals or ablation block validation');
const nv={...evidence,risk:'low'};
for(const invalid of [{sources:['OpenAlex',' openalex ']},{queries:['a b','a  b']},{sources:['arXiv','https://arxiv.org/abs/2401.12345']},{queries:['a b','b a!']},{risk:'high',reportedRisk:'low'},{note:'未发现同类机制，但超时'},{confidence:.2},
  {searchStatus:'partial'},{closest:[{title:'not enough',url_or_arxiv:'unknown'}]},{risk:'mid'},{risk:'high'}]){
  assert.equal(assessNovelty({...nv,...invalid}).eligible,false,JSON.stringify(invalid));
}
const close=[{title:'Other work',url_or_arxiv:'2401.12345',overlap:'similar operation',difference:'other condition'}];
assert.equal(assessNovelty({...nv,closest:[{...close[0],difference:''}]}).eligible,false);
assert.equal(assessNovelty({...nv,risk:'mid',closest:close,reason:'targets another population'}).eligible,true);
assert.equal(assessNovelty(nv,{minConfidence:.95}).eligible,false);
const fast={id:'fast',status:'screened',review:{score:10},estimatedSeconds:3,novelty:{...nv,risk:'mid',reason:'new condition',closest:close},
  probe:true,hasEstimate:true,counterexample:true};
const expensive={...fast,estimatedSeconds:58,id:'original',novelty:nv,review:{score:22}};
const target={seconds:60,devices:[]};
function sort(policy,extra={}) {
  const cases=structuredClone([fast,expensive]);
  const order=rankQueue(cases,{target,policy,...extra});
  return {order,rank:cases[0].ranking};
}
assert.equal(sort({ranking:'economy'}).order[0],'fast');
assert.equal(sort({ranking:'discovery'}).order[0],'original');
assert.equal(sort({ranking:'auto'},{baseline:{metric:{uncertainty:'deterministic'}}}).rank.preset,'simulation');
assert.equal(sort({weights:{novelty:0,review:1,cost:0,testability:0}}).order[0],'original');
assert.equal(sort({ranking:'discovery'},{limits:{wallMinutes:1.5,modelCalls:50,gpuHours:0,rounds:2}}).order[0],'fast');
assert.throws(()=>validationPolicy({topK:0}));
assert.throws(()=>validationPolicy({ranking:'magic'}));
assert.throws(()=>validationPolicy({weights:{novelty:.5,review:.5,cost:.1,testability:.1}}));
assert.notEqual(planDigest({policy:validationPolicy()}),planDigest({policy:validationPolicy({topK:2})}));
assert.equal(generationCount({policy:validationPolicy(),limits:{modelCalls:11,gpuHours:0,wallMinutes:10,rounds:1},
  workers:{perModel:10,reviewCalls:2,generators:['a','b']},rounds:[]}),1);
console.log('R03b/R04 coverage, confidence, domain weights, full-replication affordability and budget sizing');
const scope={kind:'ssh',workDir:'/lab/bench',host:'offline',image:'sha256:'+'1'.repeat(64),editableFiles:['src/method.py','config.yaml']};
const options=validateTarget(scope);
const base={entry:'main.py',files:{'main.py':'print(20)'}};
const editable=options.editableFiles.map((file,i)=>({file,content:'size='+i,sha:sha('size='+i)}));
const edits=editable.map(({file,content})=>({file,before:content,after:content+'0',scope:'repo'}));
const changed=variant(base,{editable},options,edits);
assert.equal(changed.repoFiles.length,2);
assert.equal(sha(changed.program),sha(base));
assert.throws(()=>variant(base,{editable},options,[{...edits[0],before:'other'}]),/原文/);
assert.throws(()=>variant(base,{editable},options,[{...edits[0],file:'secrets.yaml'}]));
assert.throws(()=>variant(base,{editable},options,[{...edits[0],file:'another.py'}]));
assert.throws(()=>variant(base,{editable},validateTarget({...scope,editableFiles:[]}),edits));
for(const file of ['../foo.py','scorer.py','test/test.py','data/dataset.json','.env','aux.py','eval.js','jobs/credentials.json']){
 assert.throws(()=>validateTarget({...scope,editableFiles:[file]}),file);
}
const spec={type:'trial',base,scorer:base,inputs:{seed:3},source:{id:'b'.repeat(24),treeSha:sha('tree')},
  candidate:base,candidateRepo:changed.repoFiles};
assert.equal(validateSpec(spec,options).candidateRepo.length,2);
assert.throws(()=>validateSpec({...spec,type:'baseline'},options));
assert.throws(()=>validateSpec({...spec,candidateRepo:[{...changed.repoFiles[0],content:'other'}]},options));
assert.throws(()=>validateSpec({...spec,candidateRepo:[{...changed.repoFiles[0],file:'other.py'}]},options));
console.log('R06 restricted multi-file patch, no scorer/data changes, no traversal or stale source');

import {registerConditions,nextCondition} from '../lib/auto/conditions.mjs';
import {canonicalHash} from '../lib/replication.mjs';
const set=registerConditions({mode:'scenario',trial:{length:2},replica:{length:4},extraReplicas:[{length:6},{length:8}]});
const reserved=[];
for(const length of [4,6,8]) {
  const x=nextCondition(set,reserved);
  assert.equal(x.length,length);
  reserved.push({inputSha:canonicalHash(x)});
}
assert.equal(nextCondition(set,reserved),null);
assert.throws(()=>registerConditions({...set,extraReplicas:[{length:4,scenario:'another label',seed:82}]}));
assert.throws(()=>registerConditions({...set,extraReplicas:[{length:2,id:'rename'}]}));
assert.throws(()=>registerConditions({mode:'seed',trial:{split:'A',seed:1},replica:{split:'B',seed:2}}));
const random=registerConditions({mode:'seed',trial:{split:'A',seed:3},replica:{split:'A',seed:2}});
assert.equal(nextCondition(random,[{inputSha:canonicalHash(random.replica)}]).seed,4);
console.log('A08/A09 registered numerical holdouts never reused. Verified fixed conditions for seeded repetition');
