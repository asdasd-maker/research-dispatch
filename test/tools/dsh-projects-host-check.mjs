import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {withWeb,delay,folder,evidence} from './isolated-web.mjs';

await withWeb(async({page,rpc,shot,cwd,reqs,fault})=>{
  const list=()=>rpc('research-dispatch/projects',{op:'list'},true);
  const a=cwd,b=folder('数值仿真 B'),c=folder('普通项目 C'),d=folder('工作台 A/独立子项目 D');
  let session,saves=0;
  // Retain only the synthetic session ID in memory to exercise host-side scope.
  page.on('request',req=>{
    if(!req.url().includes('/research-dispatch/projects'))return;
    try{
      const data=JSON.parse(req.postData()||'{}');
      const p=data.payload?.args||data.payload||data;
      if(p.sessionId && p.op==='resolve')session=p.sessionId;
      if(p.op==='save-panel')saves++;
    }catch{}
  });
  const artifact=path.join(evidence,'demo/local-container');
  const withResult=fs.existsSync(path.join(artifact,'runs/auto/cpu-acceptance/state.json'));
  if(withResult){
    for(const file of fs.readdirSync(artifact,{recursive:true})){
      const src=path.join(artifact,file);
      if(!fs.lstatSync(src).isFile()||file==='README.md')continue;
      assert.match(file,/^(runs|baselines|ideas|papers)[\\/]/);
      const target=path.join(a,file);
      fs.mkdirSync(path.dirname(target),{recursive:true});
      fs.copyFileSync(src,target);
    }
  }
  for(const dir of [a,b,c,d]) {
    const add=await rpc('workspace/create',{request:{path:dir}});
    assert.ok(add.ok,JSON.stringify(add.error));
  }
  const before=await list();
  assert.ok(before.ok);
  if(before.value.enabled.length) {
    const save=await rpc('research-dispatch/projects',{op:'save',expectedRevision:before.value.revision,enabled:[]},true);
    assert.ok(save.ok);
    await page.reload({waitUntil:'domcontentloaded'});await delay(1800);
  }
  const dismiss=async()=>{
    for (let i=0;i<5;i++){
      await page.evaluate(()=>[...document.querySelectorAll('button')].find(x=>['继续','稍后配置','暂时跳过','跳过'].includes(x.innerText.trim()))?.click());
      await delay(240);
    }
    await page.keyboard.press('Escape');
    await delay(350);
  };
  await dismiss();
  async function settings(){
    await page.evaluate(()=>document.querySelector('button[aria-label="账号菜单"]')?.click());
    await delay(400);
    await page.evaluate(()=>[...document.querySelectorAll('button,[role=menuitem]')].find(x=>x.innerText?.trim().startsWith('设置') || x.ariaLabel==='设置')?.click());
    await delay(800);
    await page.evaluate(()=>[...document.querySelectorAll('button,[role=button],[role=tab],a')].find(x=>x.innerText?.trim()==='科研派工')?.click());
    await page.waitForSelector('.rdp-scope-list',{timeout:6200});
    await delay(420);
  }
  const change=async(name)=>page.evaluate(name=>{
    const row=[...document.querySelectorAll('.rdp-scope-row')].find(x=>x.querySelector('strong')?.innerText===name);
    if(!row) throw Error('missing '+name);
    row.querySelector('input').click();
  },name);
  async function save(){
    await page.click('.rdp-scope-actions .rdp-scope-confirm');
    await page.waitForFunction(()=>document.querySelector('.rdp-scope-actions')?.innerText.includes('启用范围已保存'),{timeout:5500});
    await delay(440);
  }
  const close=async()=>{await page.keyboard.press('Escape');await delay(420)};
  async function go(name){
    await page.evaluate(name=>{
      const button=[...document.querySelectorAll('button')].find(x=>x.ariaLabel==='在“'+name+'”中新建会话');
      if(!button) throw Error('Cannot open workspace '+name);
      button.click();
    },name);
    await delay(1200);
    await close();
  }
  const state=()=>page.evaluate(()=>({header:document.querySelector('.rdp-hdr-pill')?.innerText,dialog:!!document.querySelector('.rdp-project-modal'),settings:!!document.querySelector('.rdp-scope-list'),detail:!!document.querySelector('.rdp-scoped-settings')}));
  const initA=fs.existsSync(path.join(a,'dispatch/seats.json'));
  await go('普通项目 C');
  await shot('dsh-ordinary');
  assert.equal((await state()).header,undefined);
  await settings();await shot('dsh-list');
  assert.equal((await state()).detail,false);
  assert.equal(await page.$$eval('.rdp-scope-row input:checked',els=>els.length),0);
  const withoutSession=await rpc('research-dispatch/projects',{op:'resolve'},true);
  assert.equal(withoutSession.value.enabled,false);
  const oldClient=await rpc('research-dispatch/projects',{op:'workflow',repoRoot:a,request:{op:'list'}},true);
  assert.equal(oldClient.ok,false);
  console.log('D07 no session, stale unbound request denied on real DSH');
  const stale=(await list()).value.revision;
  await change('工作台 A'); await change('数值仿真 B');
  assert.deepEqual((await list()).value.enabled,[]);await save();
  assert.deepEqual((await list()).value.enabled.sort(),[a,b].sort());
  const outdated=await rpc('research-dispatch/projects',{op:'save',expectedRevision:stale,enabled:[c]},true);
  assert.equal(outdated.ok,false);
  assert.deepEqual((await list()).value.enabled.sort(),[a,b].sort());
  console.log('D10 rejected a stale session without overwriting the selection');
  assert.equal(fs.existsSync(path.join(a,'dispatch/seats.json')),initA);
  await shot('dsh-saved');
  assert.equal((await state()).detail,false);
  console.log('D01/D02/D05 default off, explicit multi-select in ordinary session, no details');
  await close();
  reqs.length=0;session=undefined;
  await go('工作台 A');
  console.log('state A',await state(),reqs.slice(-12));
  await shot('dsh-A');
  if(!(await state()).header) {
    await settings();await shot('dsh-A-settings');
    console.log('A settings',await state(),reqs.slice(-12));
    console.log('requests',await page.evaluate(()=>document.body.innerText.slice(-460)));
    throw Error('Missing header entry in enabled A');
  }
  if(!initA){
    assert.equal((await state()).header,'初始化科研');
    await page.click('.rdp-hdr-pill');await page.waitForSelector('.rdp-init-prompt',{timeout:3000});
    await shot('dsh-init');
    await page.click('.rdp-init-prompt button');
    await page.waitForFunction(()=>document.querySelector('.rdp-hdr-pill')?.innerText.includes('科研拓扑'),{timeout:8000});
    assert.ok(fs.existsSync(path.join(a,'dispatch/seats.json')));
    console.log('D03 explicit initialization');
  }
  assert.ok(session,'DSH active session expected');
  const access=(await rpc('research-dispatch/projects',{op:'resolve',sessionId:session},true)).value.access;
  assert.equal(access.repoRoot,a);
  const accepted=await rpc('research-dispatch/projects',{...access,op:'workflow',request:{op:'list'}},true);
  assert.equal(accepted.ok,true);
  for(const repoRoot of [b,c,d])for(const op of ['panel','workflow']){
    const denied=await rpc('research-dispatch/projects',{...access,op,repoRoot,request:{op:'list'}},true);
    assert.equal(denied.ok,false);
    assert.equal(denied.error?.details?.code,'UNAUTHORIZED_REPO_ROOT');
  }
  console.log('D08 real A session cannot target B, C or independent child D');
  await page.click('.rdp-hdr-pill');await delay(2000);
  assert.ok((await state()).dialog);
  await page.waitForSelector('.rda-tabs',{timeout:5000});
  if(withResult){
    await page.waitForFunction(()=>[...document.querySelectorAll('.rda-task-link')].some(b=>b.innerText==='cpu-acceptance'),{timeout:10000});
    await page.evaluate(()=>[...document.querySelectorAll('.rda-task-link')].find(x=>x.innerText==='cpu-acceptance').click());
    await page.waitForFunction(()=>document.querySelector('.rda-body')?.innerText.includes('96 %'),{timeout:12000});
    await page.waitForSelector('.rda-main[aria-busy="false"] .rda-decision',{timeout:14000});
    const visible=await page.$eval('.rda-body',x=>x.innerText);
    for(const text of ['触发证伪条件','74 %','消融','token 未回报','主指标、机制及消融均达标'])assert.ok(visible.includes(text),text);
    assert.deepEqual(await page.$$eval('.rda-decision button',buttons=>buttons.filter(x=>x.innerText==='GO').map(x=>x.disabled)),[false,true,true]);
    assert.equal(await page.$$eval('.rda-decision button[aria-pressed=true]',buttons=>buttons.length),0);
    await shot('dsh-results');
    await page.click('.rda-costs summary');await delay(180);
    assert.ok(await page.$eval('.rda-costs',x=>x.innerText.includes('21 次派工')));
    await shot('dsh-costs');
    await page.click('.rda-costs summary');
    await page.evaluate(()=>[...document.querySelectorAll('.rda-body button')].find(x=>x.innerText==='复算已有结果')?.click());
    await page.waitForFunction(()=>document.querySelector('.rda-main')?.innerText.includes('已复算 3 组对照'),{timeout:22000});
    await page.evaluate(()=>[...document.querySelectorAll('.rda-body article')].find(x=>x.innerText.includes('可靠候选'))?.querySelector('summary')?.click());
    await page.waitForFunction(()=>document.querySelector('.rda-body')?.innerText.includes('查看代码差异'),{timeout:8000});
    await page.waitForSelector('.rda-rules',{timeout:6000});
    await page.evaluate(()=>document.querySelector('.rda-evidence')?.scrollIntoView({block:'center'}));
    assert.equal(await page.$$eval('.rda-rules',els=>els.length),2);
    await delay(300);await shot('dsh-mechanism');
    await page.evaluate(()=>{
      const diff=[...document.querySelectorAll('summary')].find(x=>x.innerText==='查看代码差异');
      diff.click();diff.scrollIntoView({block:'center'});
    });
    await delay(400);await shot('dsh-diff');
    assert.ok(await page.evaluate(()=>document.querySelector('.rda-body').innerText.includes('offset=26')));
    console.log('A14/A15 DSH shows measured result, variant, scoring evidence, no automatic decision');
  }
  await page.evaluate(()=>[...document.querySelectorAll('.rda-nav button')].find(x=>x.innerText.includes('新建研究'))?.click());
  await page.waitForSelector('.rda-form',{timeout:4000});
  await shot('dsh-auto');
  await page.setViewport({width:390,height:844});await delay(400);await shot('dsh-auto-narrow');
  assert.ok(await page.evaluate(()=>document.querySelector('.rda-main').scrollWidth<=document.querySelector('.rda-main').clientWidth+1));
  const topic='scope-check-'+Date.now();
  await page.type('.rda-form input[placeholder*="adaptive-step"]',topic);
  await page.type('.rda-form textarea','Controlled local preview only');
  await page.click('.rda-advanced summary');
  await page.select('.rda-advanced select','economy');
  const top=await page.$('.rda-advanced input[max="10"]');
  await top.focus();await page.keyboard.press('End');await page.keyboard.press('2');
  assert.equal(await top.evaluate(x=>x.validity.rangeOverflow),true);
  await page.keyboard.down('Control');await page.keyboard.press('a');await page.keyboard.up('Control');
  await page.keyboard.press('2');
  assert.equal(await top.evaluate(x=>x.value),'2');
  await page.evaluate(()=>document.querySelector('.rda-advanced').scrollIntoView({block:'center'}));
  await delay(240);
  await shot('dsh-strategy-narrow');
  await page.type('.rda-form input[placeholder*="别名"]','offline-only');
  await page.type('.rda-form input[placeholder*="绝对路径"]','/tmp/rd-fixture');
  await page.type('.rda-form input[placeholder*="registry"]','sha256:'+'1'.repeat(64));
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await page.evaluate(()=>[...document.querySelectorAll('.rda-form summary')].find(x=>x.innerText.includes('仓库副本'))?.click());
  await page.type('.rda-form textarea[placeholder*="method.py"]','src/method.py\nsrc/config.py');
  await page.click('.rda-form button[type=submit]');
  try{
    await page.waitForFunction(()=>document.querySelector('.rda-body')?.innerText.includes('授权并开始'),{timeout:10000});
    assert.ok(!fs.existsSync(path.join(a,'runs/auto',topic,'operations')));
    const text=await page.$eval('.rda-body',el=>el.innerText);
    for(const value of ['目标候选 2 个','优先节省算力','src/method.py','src/config.py'])assert.ok(text.includes(value),value);
    await shot('dsh-preview-narrow');
    console.log('A01 real DSH preview created, no model or external server requests');
  }finally{console.log('preview UI',await page.evaluate(()=>document.querySelector('.rda-error')?.innerText || 'no errors'))}
  await page.setViewport({width:1360,height:940});
  await page.evaluate(()=>{document.querySelector('.rda-main').scrollTop=0;});
  await delay(240);await shot('dsh-preview');
  await page.evaluate(()=>[...document.querySelectorAll('.rda-tab')].find(b=>b.innerText==='科研拓扑').click());
  await page.waitForSelector('.rdp-canvas-viewport',{timeout:8000});await delay(900);
  await shot('dsh-studio');
  await close();await settings();await shot('dsh-A-settings');
  assert.equal((await state()).detail,true);
  try{
    await page.waitForFunction(()=>document.querySelector('.rdp-scope-current')?.innerText.includes('工作台 A'),{timeout:10000});
    const input=await page.waitForSelector('.rdp-in-num',{timeout:2600});
    const newValue=await input.evaluate(el=>el.value==='12'?'14':'12');
    await input.click();
    await input.evaluate(el=>el.select());
    await page.keyboard.type(newValue,{delay:60});
    assert.equal(await input.evaluate(el=>el.value),newValue);
    const savesBefore=saves;
    fault.interruptReadback=true;
    await page.evaluate(()=>[...document.querySelectorAll('.rdp-foot button')].find(x=>x.innerText.trim()==='保存')?.click());
    await page.waitForFunction(()=>document.querySelector('.rdp-foot')?.innerText.includes('重新核对'),{timeout:10000});
    assert.ok(fault.interruptions>0);
    assert.ok(!await page.$eval('.rdp-scoped-settings',el=>/项目当前：\s*\d+\s*条/.test(el.innerText)),
      'do not present the previous seat count as current after a lost readback');
    assert.equal(saves,savesBefore+1);
    const text=fs.readFileSync(path.join(a,'dispatch/seats.json'),'utf8');
    assert.equal(JSON.parse(text).lineup.diverge.count,Number(newValue));
    await shot('dsh-recheck');
    fault.interruptReadback=false;
    await page.evaluate(()=>[...document.querySelectorAll('.rdp-foot button')].find(x=>x.innerText.trim()==='重新核对')?.click());
    await page.waitForFunction(()=>document.querySelector('.rdp-foot')?.innerText.includes('已保存并同步'),{timeout:10000});
    assert.equal(JSON.parse(fs.readFileSync(path.join(a,'dispatch/seats.json'),'utf8')).lineup.diverge.count,Number(newValue));
    assert.equal(saves,savesBefore+1);
    assert.equal(fs.readFileSync(path.join(a,'dispatch/seats.json'),'utf8'),text);
    console.log('verified panel save and seats readback, fault injected, one write only');
  }finally{
    console.log('A settings',await page.evaluate(()=>document.querySelector('.rdp-scoped-settings')?.innerText.slice(0,420)),reqs.slice(-12));
    await shot('dsh-edit');
  }
  await close();await go('独立子项目 D');
  assert.equal((await state()).header,undefined);
  await shot('dsh-child');
  assert.deepEqual(fs.readdirSync(d),[]);
  console.log('D04 separate registered child has no implicit permission or files');
  await go('数值仿真 B');
  console.log('state B',await state());await shot('dsh-B');
  assert.equal((await state()).header,'初始化科研');
  reqs.length=0;await go('普通项目 C');await delay(1500);await shot('dsh-ordinary-after');
  assert.equal((await state()).header,undefined);assert.equal((await state()).dialog,false);
  assert.equal(reqs.filter(x=>['action','swarm-state','executors'].includes(x)).length,0);
  await go('工作台 A'); await settings(); await change('工作台 A');await save();
  assert.equal((await state()).detail,false);await close();
  assert.equal((await state()).header,undefined);
  const revoked=await rpc('research-dispatch/projects',{...access,op:'workflow',request:{op:'list'}},true);
  assert.equal(revoked.ok,false);
  console.log('D06/D09 separate A/B sessions, returning to C, immediate disable in A');
});
