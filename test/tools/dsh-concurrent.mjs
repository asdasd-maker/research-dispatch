import assert from 'node:assert/strict';
import path from 'node:path';
import {withWeb,delay,folder,evidence} from './isolated-web.mjs';

await withWeb(async({page,openPage,rpc,cwd})=>{
  const list=()=>rpc('research-dispatch/projects',{op:'list'},true);
  const a=cwd,b=folder('数值仿真 B'),c=folder('普通项目 C');
  const old=await list();
  const next=await rpc('research-dispatch/projects',{op:'save',expectedRevision:old.value.revision,enabled:[a,b]},true);
  assert.ok(next.ok,'Run test:dsh once to prepare A, B and C.');
  const second=await openPage();
  const close=async p=>{await p.keyboard.press('Escape');await delay(400);};
  const go=async(p,name)=>{
    await p.bringToFront();
    await close(p);
    await p.evaluate(n=>[...document.querySelectorAll('button')].find(x=>x.ariaLabel==='在“'+n+'”中新建会话')?.click(),name);
    await delay(1100);await close(p);
  };
  const settings=async p=>{
    await p.bringToFront();
    await p.evaluate(()=>document.querySelector('button[aria-label="账号菜单"]')?.click());await delay(350);
    await p.evaluate(()=>[...document.querySelectorAll('button,[role=menuitem]')].find(x=>x.innerText?.trim().startsWith('设置') || x.ariaLabel==='设置')?.click());
    await delay(900);
    await p.evaluate(()=>[...document.querySelectorAll('button,[role=tab],[role=button],a')].find(x=>x.innerText?.trim()==='科研派工')?.click());
    await p.waitForSelector('.rdp-scope-list',{timeout:6000});await delay(360);
  };
  const toggle=async(p,n)=>p.evaluate(name=>{
    [...document.querySelectorAll('.rdp-scope-row')].find(x=>x.querySelector('strong').innerText===name).querySelector('input').click();
  },n);
  const save=async p=>{await p.click('.rdp-scope-confirm');await delay(700)};
  const shot=async(p,label)=>p.screenshot({path:path.join(evidence,label+'.png')});
  try {
    await go(page,'工作台 A');
    await go(second,'普通项目 C');
    await settings(page);await settings(second);
    await toggle(second,'工作台 A');
    await page.bringToFront();
    await toggle(page,'数值仿真 B');await save(page);
    assert.deepEqual((await list()).value.enabled,[a]);
    await second.bringToFront();await save(second);
    assert.deepEqual((await list()).value.enabled,[a]);
    await shot(second,'dsh-conflict');
    assert.ok(await second.evaluate(()=>document.querySelector('.rdp-scope-actions [role=alert]')?.innerText.includes('另一窗口')));
    assert.equal(await second.$$eval('.rdp-scope-row input:checked',els=>els.length),1);
    console.log('D10 concurrent save refused; original checked draft retained');
    await close(second);await close(page);
    await page.bringToFront();
    await page.click('.rdp-hdr-pill');
    await page.waitForSelector('.rda-task-link',{timeout:8000});
    await page.evaluate(()=>[...document.querySelectorAll('.rda-task-link')].find(x=>x.innerText==='cpu-acceptance')?.click());
    await page.waitForSelector('.rda-decision textarea',{timeout:9000});
    await page.type('.rda-decision textarea','fixture-draft-no-submit');
    const hasDraft=()=>page.evaluate(()=>document.querySelector('.rda-decision textarea')?.value==='fixture-draft-no-submit');
    assert.ok(await hasDraft());
    await settings(second);
    await toggle(second,'数值仿真 B');await save(second);
    assert.ok(await hasDraft(),'unchanged A lost draft when B re-enabled');
    await close(second);await go(second,'数值仿真 B');
    assert.equal(await second.$eval('.rdp-hdr-pill',x=>x.innerText),'初始化科研');
    assert.ok(await hasDraft());
    console.log('D06 two simultaneous real web pages, A draft survives B changes, B sees no A content');
    await settings(second);
    await toggle(second,'工作台 A');await save(second);
    await page.bringToFront();
    await page.waitForFunction(()=>!document.querySelector('.rdp-project-modal')&&!document.querySelector('.rdp-hdr-pill'),{timeout:8000});
    await shot(page,'dsh-revoked');
    console.log('D09 revocation by second page closes A and discards restricted UI');
  }catch(e){
    await shot(page,'dsh-concurrent-A');await shot(second,'dsh-concurrent-B');throw e;
  }
});
