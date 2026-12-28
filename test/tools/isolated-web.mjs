// Run an already linked test profile only. No package installation, real user profile,
// private host or model calls. All browser requests stay on the loopback origin.
import fs from 'node:fs';
import {spawn} from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

export const repo = fileURLToPath(new URL('../../', import.meta.url));
export const evidence = process.env.RD_EVIDENCE_ROOT?path.resolve(process.env.RD_EVIDENCE_ROOT):path.resolve(repo, '../../audit/acceptance-2.4.1-rc.2');
export const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
export const trimLog = s=>String(s).replace(/(token|key|secret|auth)(=|: )[A-Za-z0-9._~+%/-]+/gi,'$1$2[redacted]');
export const folder = name => {
  const dir=path.join(evidence,'fixtures',name);
  fs.mkdirSync(dir,{recursive:true});
  return dir;
};
export async function browserInstance() {
  const npm=process.env.DSH_CHECK_NPM_ROOT;
  const edge=[process.env.EDGE_PATH,'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','/usr/bin/chromium','/usr/bin/google-chrome'].find(x=>x&&fs.existsSync(x));
  assert.ok(edge && npm,'Provide EDGE_PATH and DSH_CHECK_NPM_ROOT');
  const puppeteer=createRequire(path.join(npm,'_test.cjs'))('puppeteer');
  return puppeteer.launch({executablePath:edge,headless:true,
    args:['--disable-gpu','--disable-background-networking','--disable-component-update','--no-default-browser-check']});
}
export async function withWeb(fn) {
  const home=path.resolve(evidence,'isolated-home');
  const pkg=JSON.parse(fs.readFileSync(path.join(home,'profiles','rdpcheck','package.json'),'utf8'));
  assert.ok(pkg.dsh?.profile?.bundles?.includes('research-dispatch'));
  const bin=process.env.DSH_CHECK_DSH_BIN;
  const exe=process.env.TEST_ELECTRON || process.execPath;
  assert.ok(bin && fs.existsSync(exe));
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(systemroot|windir|comspec|path|pathext|temp|tmp|programfiles.*|programdata|number_of_processors|processor_architecture|os|lang|localappdata|appdata)$/i.test(k)));
  const cwd=folder('工作台 A');
  const diag=path.join(evidence,'isolated-web.log');
  Object.assign(env,{DSH_HOME:home,DSH_PROFILE:'rdpcheck',HOME:home,USERPROFILE:home,AGY_SKIP_LIVE_MODELS:'1',
    RESEARCH_DISPATCH_DIAG:diag,npm_config_offline:'true',NO_PROXY:'localhost,127.0.0.1',
    HTTP_PROXY:'http://127.0.0.1:9',HTTPS_PROXY:'http://127.0.0.1:9'});
  if(process.env.TEST_ELECTRON)env.ELECTRON_RUN_AS_NODE='1';
  const server=spawn(exe,['--expose-internals',bin,'--profile','rdpcheck','--no-open','--host','127.0.0.1','--port','0'],
    {cwd,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let out='', browser;
  server.stdout.on('data',data=>{out+=data;});
  server.stderr.on('data',data=>{out+=data;});
  try {
    let url;
    for(let i=0;i<130;i++){
      await delay(250);
      url=out.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0];
      if(url || server.exitCode!==null)break;
    }
    if(!url)throw new Error('DSH startup '+trimLog(out).slice(-1800));
    console.log('Isolated DSH web listening on loopback');
    if(process.env.RD_TEST_STARTUP_ONLY==='1')return;
    browser=await browserInstance();
    const origin=new URL(url).origin;
    const reqs=[];
    const fault={interruptReadback:false,interruptions:0};
    async function openPage(){
      const tab=await browser.newPage();
      await tab.setViewport({width:1360,height:940});
      await tab.setRequestInterception(true);
      tab.on('request',req=>{
        const u=req.url();
        if(fault.interruptReadback && u.startsWith(origin+'/api/research-dispatch/executors')){
          const {rpcId}=JSON.parse(req.postData()||'{}');
          fault.interruptions++;
          const result={ok:false,error:{code:'test/readback-unavailable',message:'test-only readback failure'}};
          req.respond({status:200,contentType:'application/json',body:JSON.stringify({type:'server-response',rpcId,result})}).catch(()=>{});
          return;
        }
        if(u.startsWith(origin+'/') || /^(data:|blob:)/.test(u))req.continue().catch(()=>{});
        else req.abort().catch(()=>{});
      });
      tab.on('pageerror',err=>console.warn('page error',trimLog(err).slice(0,320)));
      tab.on('console',msg=>{if(msg.type()==='error')console.warn('browser',trimLog(msg.text()).slice(0,340))});
      tab.on('request',r=>{if(r.url().includes('/research-dispatch/'))reqs.push(r.url().split('/').pop().split('?')[0])});
      await tab.goto(url,{waitUntil:'domcontentloaded'});
      await delay(2000);
      return tab;
    }
    const page=await openPage();
    const shot=async label=>{await page.screenshot({path:path.join(evidence,label+'.png')})};
    const rpc=async(method,args,raw=false)=>page.evaluate(async({method,args,raw})=>{
      const request={type:'client-request',rpcId:crypto.randomUUID(),method,payload:raw?args:{args}};
      const r=await fetch('/api/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request)});
      const text=await r.text();
      try{return JSON.parse(text).result}catch{return {ok:false,error:'HTTP '+r.status}}
    },{method,args,raw});
    await fn({page,browser,reqs,shot,rpc,cwd,openPage,fault});
  }catch(e){
    console.log('DSH diagnostic',trimLog(out).split('\n').filter(l=>/research-dispatch|error|warn/ig.test(l)).slice(-10).join('\n').slice(-1550));
    throw new Error(trimLog(e.stack||e).slice(0,1700));
  }finally{
    await browser?.close().catch(()=>{});
    if(server.exitCode===null)server.kill();
    for(let i=0;i<25&&server.exitCode===null;i++)await delay(100);
  }
}
