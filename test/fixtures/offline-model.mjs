// Synthetic responses for the CLI seat transport. No network, APIs, real papers or repositories.
import fs from 'node:fs';
import {protocol,edits,ablate,mechanismRules} from './offline-programs.mjs';
const [mode,seat]=process.argv.slice(2);
const input=fs.readFileSync(0,'utf8');
if(fs.existsSync('AGENTS.md') || fs.existsSync('ideas'))throw Error('not sandboxed');
const send=value=>console.log(typeof value==='string'?value:JSON.stringify(value));
const sim=mode==='sim';
const json=input.match(/^\[research-dispatch\/(\w+)\]/)?.[1];
// Exclude only the role template. The dispatched material must contain one unique ID.
const material=input.split('\n---\n').slice(1).join('\n');
const identifiers=[...new Set(material.match(/\bidea_\d+\b/g)||[])];
const fenced=lines=>['```yaml',...lines,'```'].join('\n');
if(json){
 const args=JSON.parse(input.trim().split('\n').at(-1));
 if(json==='select'){
   send({baselines:['missing-source','reference'].map(paperId=>({paperId,estimatedSeconds:6,
     source:'本地合成夹具表 1',reference:sim?20:70,tolerance:.01,metricName:sim?'latency ms':'accuracy %',
     method:'使用固定条件对一批数据进行确定性计算和配对评估',reason:'公开示例夹具与目标评测条件一致'}))});
 }else if(json==='prepare' && mode==='docker'){
    const make=body=>({entry:'main.py',files:{'main.py':body}});
    send({...protocol('acc'),
      base:make([
        'import sys,json',
        'sys.path.insert(0,"/rd/repo")',
        'from reference import example,cutoff',
        'condition=json.load(sys.stdin)',
        'threshold=cutoff()',
        'for i in range(100):',
        '    x=example(i,condition["seed"])',
        '    print(json.dumps({"id":str(condition["seed"])+"-"+str(i),"prediction":x>=threshold}))',
      ].join('\n')),
      scorer:make([
        'import sys,json',
        'sys.path.insert(0,"/rd/repo")',
        'from reference import cutoff',
        'from policy import offset',
        'assert cutoff()==0 and offset==0',
        'data=json.load(sys.stdin)',
        'assert len(data["predictions"])==100',
        'seed=data["condition"]["seed"]',
        'for i,row in enumerate(data["predictions"]):',
        '    feature=(37*i+seed)%100+(seed%7)/10',
        '    assert row["id"]==str(seed)+"-"+str(i) and type(row["prediction"])==bool',
        '    print(json.dumps({"id":row["id"],"sample":{"feature":feature},"group":"negative" if feature<30 else "positive","correct":row["prediction"]==(feature>=30),"falsePositive":row["prediction"] and feature<30,"miss":not row["prediction"] and feature>=30}))',
      ].join('\n')),
    });
 }else if(json==='prepare') send(protocol(mode));
 else if(json==='merge') {
   const keys=args.proposals.map(p=>p.key);
   send({groups:args.proposals[0].title.includes('首轮')?[{keys,reason:'两个原稿的干预、预测与反例条件完全等价'}]:[]});
 }else if(json==='implement'){
   const select=sim?3:args.brief.includes('首轮')?0:args.brief.includes('分位点')?2:1;
   const change=edit=>mode==='docker'?[
     {scope:'repo',file:'reference.py',before:'    return 0',after:'    from policy import offset\n    return offset'},
     {scope:'repo',file:'policy.py',before:'offset=0',after:edit.after.replace('threshold=','offset=')}
   ]:[edit];
   if(mode==='docker' && args.editable.length!==2)throw Error('Missing source files');
   send({edits:change(edits[select]),ablationEdits:change(ablate(mode)),checks:mechanismRules(mode),
     ablation:sim?'关闭比例削减，仅去掉一个积分点':'关闭主要偏移，只保留小幅阈值平移作为消融对照',
     mechanism:'只修改声明的离散参数',fixed:'样本、判分器、资源和误差上限固定',falsifier:'独立工况下保护指标超限或漏报率达到 10%'});
 }else if(json==='diagnose'){
   send({cause:'测得的对照差异未满足预设要求',scope:'仅限当前样本和已测参数',revision:'REVISE-MECHANISM 条件变化时比较新机制'});
 }else throw Error('unrecognized structured request');
}else if(input.includes('文献检索与近邻初筛')){
 for(const id of ['missing-source','reference'])send('=== CARD: '+id+'.md ===\n'+fenced([
   'paper_id: '+id,'title: "Offline controlled experiment '+id+'"','venue: other',
   'code_url: https://github.com/example/'+id,'abstract_zh: "本地合成的实验比较方法，仅用于验证程序。"',
   'intro_key: "考察在固定计算预算下不同机制的对照结果。"','relevance: "与可执行的实验对照任务直接相关。"'
 ]));
}else if(input.includes('候选方案发散器')){
 const again=input.includes('REVISE-MECHANISM');
 const title=again?(seat==='codex'?'修订阈值学习':'分位点分段估计'):(sim?'首轮减少求积点':'首轮阈值偏移')+seat;
 send(['### idea_01 '+title,
  '- 假设：'+title+'可以通过选择更合理的离散位置，以较低的计算开销实现当前任务中可验证的改善。',
  '- 做法：只修改求解方法中的一个参数，并在独立样本上锁定参数，保持其余方法、数据和计算方式不变。',
  '- 最小证伪实验：固定输入工况和试验的独立统计单位，分别运行原方法和改进方案，按同一程序打分。',
  '- 预测：主读数在当前预算下相对参照值改善至少 20%，对照条件必须可复现。',
  '- 主读数：'+(sim?'latency -20%':'acc +5.00pp'),
  '- 判据：'+(sim?'耗时下降 15%，轨迹误差不大于 0.02 m':'2σ=1.00pp'),
  '- 若失败说明什么：如果保护指标超限，当前分辨率不足。',
  '- 预计秒数：'+(mode==='docker'?60:12)].join('\n'));
}else if(input.includes('Novelty Checker')){
 if(identifiers.length!==1)throw Error('contaminated novelty '+identifiers);
 send(fenced(['idea_id: '+identifiers[0],'duplication_risk: low',
   'search_status: complete','search_queries: ["fixture comparison", "test protocol variation"]',
   'searched_sources: ["fixture-index-A", "fixture-index-B"]','closest_works:','  - title: "Offline simulated neighbor, no real citation"',
   '    venue_year: "other 2024"','    url_or_arxiv: "https://example.org/offline-neighbor"',
   '    overlap: "同属固定预算下的数值对照实验"','    difference: "评测的变量与对照表不同"','differentiation: "条件变化下的独立复验与局部干预并不相同"',
   'recommendation: "仅作为离线工作流测试夹具使用"','confidence: 0.7']));
}else if(input.includes('审稿人')||input.includes('独立的计算研究评审员')){
 if(identifiers.length!==1)throw Error('contaminated review '+identifiers);
 send(fenced(['idea_id: '+identifiers[0],
   'novelty: {score: 4, reason: "机制包含有区别的实验干预，可以检验"}',
   'feasibility: {score: 4, reason: "有单因素变化与保持不变的比较条件"}',
   'baseline_fit: {score: 5, reason: "实验读数和既有基线使用相同评估单位"}',
   'impl_cost: {score: 4, reason: "在现有环境内有可操作的小规模比较"}',
   'expected_gain: {score: 4, reason: "预测的变化幅度有机会超过噪声带"}',
   'verdict: go','kill_reason: null','confidence: 0.8','missing_info: []']));
}else throw Error('unknown offline role');
