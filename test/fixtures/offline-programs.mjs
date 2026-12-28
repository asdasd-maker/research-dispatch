// Programs are fixed, trusted test sources. Offline execution accepts only members
// of this set, never arbitrary generated code or files supplied at the command line.
const file = content => ({entry:'main.mjs',files:{'main.mjs':"import fs from 'node:fs';\nconst input=JSON.parse(fs.readFileSync(0,'utf8'));\n"+content}});
export const classify = file(`
const threshold=0;
for(let i=0;i<100;i++){
  const feature=((i*37+input.seed)%100) + (input.seed % 7)/10;
  console.log(JSON.stringify({id:input.seed+'-'+i,prediction:feature>=threshold}));
}`);
export const grade = file(`
const {condition,predictions}=input;
if(predictions.length!==100)throw Error('Missing rows');
for(let i=0;i<predictions.length;i++){
  const row=predictions[i];
  const x=((37*i+condition.seed)%100)+(condition.seed%7)/10;
  if(row.id!==condition.seed+'-'+i || typeof row.prediction!=='boolean')throw Error('Invalid item');
  console.log(JSON.stringify({id:row.id,sample:{feature:x},group:x<30?'negative':'positive',
    correct:row.prediction===(x>=30),falsePositive:row.prediction && x<30,miss:!row.prediction && x>=30}));
}`);
// Integrate x² using the midpoint method. The simulated machine costs 1 ms per
// evaluation. Captured elapsedMs in the ledger is the actual process wall time.
export const integrate = file(`
const n=input.steps;
const dx=input.length/n;
let sum=0;
for(let i=0;i<n;i++)sum+=((i+.5)*dx)**2*dx;
console.log(JSON.stringify({id:input.scenario,prediction:sum,evaluations:n}));
`);
export const evaluateIntegral = file(`
const row=input.predictions[0];
const exact=input.condition.length**3/3;
const rmse=Math.abs(exact-row.prediction);
if(row.id!==input.condition.scenario||input.predictions.length!==1)throw Error('Invalid scenario');
console.log(JSON.stringify({id:row.id,sample:{length:input.condition.length},evaluations:row.evaluations,
  latency:row.evaluations*input.condition.msPerStep,rmse}));
`);
export const edits = [
  {file:'main.mjs',before:'threshold=0',after:'threshold=90'},
  {file:'main.mjs',before:'threshold=0',after:'threshold=26'},
  {file:'main.mjs',before:'threshold=0',after:'threshold=33'},
  {file:'main.mjs',before:'const n=input.steps;',after:'const n=Math.round(input.steps*0.8);'}
];
export const ablate=mode=>mode==='sim'?{...edits[3],after:'const n=input.steps-1;'}:{...edits[0],after:'threshold=4'};
export const mechanismRules=mode=>mode==='sim'?{
  signals:[{field:'evaluations',stat:'delta',reduce:'mean',op:'<=',limit:-3,unit:'次'}],
  failures:[{field:'rmse',stat:'candidate',reduce:'max',op:'>',limit:.02,unit:'m'}]
}:{
  signals:[{field:'falsePositive',stat:'delta',reduce:'mean',op:'<=',limit:-.05,unit:'比例'}],
  failures:[{field:'miss',stat:'candidate',reduce:'mean',op:'>=',limit:.1,unit:'比例'}]
};
export const metricFor = mode => mode==='sim'?
 {field:'latency',unit:'ms',goal:'min',change:'relative',threshold:15,uncertainty:'deterministic',
    constraints:[{field:'rmse',op:'<=',limit:.02,unit:'m',reduce:'max'}]}:
 {field:'correct',unit:'%',goal:'max',change:'pp',threshold:2,uncertainty:'paired',minItems:80};
export function protocol(mode) {
  const numeric=mode==='sim';
  return {mode:numeric?'scenario':'samples',base:numeric?integrate:classify,scorer:numeric?evaluateIntegral:grade,metric:metricFor(mode),
    trial:numeric?{scenario:'short',length:Math.cbrt(12*16**2*.018),steps:20,msPerStep:1}:{seed:3,split:'alpha'},
    replica:numeric?{scenario:'long',length:Math.cbrt(12*20**2*.026),steps:25,msPerStep:1}:{seed:228,split:'beta'},
    independence:numeric?'不同积分区间，解析积分作为真值':'独立随机种子生成的新样本网格与标签',
    protocol:numeric?'确定性中点求积，模拟每次函数计算 1 ms，报告绝对积分误差':'100 个分类样本，单一决策边界，逐题配对'};
}
