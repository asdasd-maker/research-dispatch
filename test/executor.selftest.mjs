import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import assert from 'node:assert/strict';
import {createExecutor,validateTarget,validateSpec,applyEdits,sshArgs} from '../lib/auto/executor.mjs';
import {sha,newId} from '../lib/auto/store.mjs';

const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'rd-executor-'));
try {
 const target={kind:'local',workDir:tmp,image:'sha256:'+'1'.repeat(64),devices:[],seconds:30};
 for(const test of [{host:'-q',kind:'ssh'},{image:'debian:latest'},{devices:['all']},{seconds:7201},{workDir:'../unsafe'},{interpreter:'python --flag'}])
   assert.throws(()=>validateTarget({...target,...test}));
 const ssh=sshArgs('lab');
 assert.ok(ssh.includes('BatchMode=yes')&&ssh.includes('StrictHostKeyChecking=yes')&&ssh.at(-1)==='node --input-type=module');
 assert.throws(()=>sshArgs('demo; foo'));
 const file={entry:'app.py',files:{'app.py':'print(2+2)'}};
 const patched=applyEdits(file,[{file:'app.py', before:'2+2',after:'2*2'}]);
 assert.equal(file.files['app.py'],'print(2+2)');
 assert.equal(patched.files['app.py'],'print(2*2)');
 assert.throws(()=>applyEdits(file,[{file:'app.py',before:'2',after:'1'}]));
 assert.throws(()=>applyEdits(file,[{file:'../app.py',before:'2',after:'1'}]));
 const spec={type:'trial',base:file,candidate:patched,scorer:file,inputs:{seed:0}};
 assert.throws(()=>validateSpec({...spec,base:{entry:'x',files:{'../x':'a'}}},target));
 assert.throws(()=>validateSpec({type:'inspect',url:'https://example.org/code'},target));
 assert.throws(()=>validateTarget({...target,assets:[{name:'../data',sha256:'a'.repeat(64)}]}));
 console.log('A13 image pins, device, file, input and transport scope');
 // A missing explicitly required asset must stop before any Docker or network access.
 const job=createExecutor({...target,assets:[{name:'missing',sha256:sha('fixture')} ]});
 const request={task:newId(),id:newId(),action:'submit',spec,deadline:Date.now()+26000};
 const status={action:'query',task:request.task,id:request.id};
 assert.equal((await job(status)).status,'missing');
 await job(request); // deliberately discard the first acknowledgement
 let reply;
 for(let i=0;i<35;i++){
   reply=await job(status);
   if(reply.status==='failed')break;
   await new Promise(resolve=>setTimeout(resolve,200));
 }
 assert.equal(reply.status,'failed',JSON.stringify(reply));
 assert.match(reply.error,/missing/);
 const same=await job(request);
 assert.equal(same.finishedAt,reply.finishedAt);
 assert.equal(same.hash,reply.hash);
 await assert.rejects(job({...request,spec:{...spec,inputs:{seed:1}}}),/already bound/);
 assert.equal(fs.readdirSync(path.join(tmp,'research-dispatch',request.task)).length,1);
 console.log('A11 real detached local process, lost receipt, restart query, idempotent retry, conflicting request refused');
 const source=path.join(tmp,'repositories','small');
 fs.mkdirSync(source,{recursive:true});
 fs.writeFileSync(path.join(source,'README.md'),'Test source on an isolated local volume');
 const alias='synthetic-loopback';
 const posix=tmp.replace(/^[a-zA-Z]:/,'').replace(/\\/g,'/');
 const remote=validateTarget({...target,kind:'ssh',host:alias,workDir:posix,
   repositories:[{url:'https://github.com/example/fixture',folder:'small'}]});
 const requests=[];
 // No network. Verify the exact ssh argument vector, then run its stdin in a
 // clean Node process. Do not grant the fixture access to a private server.
 const substitute=(program,argv,opts)=>{
   assert.equal(program,'ssh');
   assert.deepEqual(argv,sshArgs(alias));
   assert.equal(opts.shell,false);
   assert.equal(argv.at(-1),'node --input-type=module');
   requests.push(argv);
   return spawn(process.execPath,['--input-type=module'],{...opts,cwd:tmp});
 };
 const probe={action:'submit',task:newId(),id:newId(),deadline:Date.now()+25000,
   spec:{type:'inspect',url:'https://github.com/example/fixture'}};
 await createExecutor(remote,substitute)(probe);
 const poll=createExecutor(remote,substitute);
 let result;
 for(let i=0;i<30;i++){
   result=await poll({action:'query',task:probe.task,id:probe.id});
   if(result.status!=='running')break;
   await new Promise(f=>setTimeout(f,100));
 }
 assert.equal(result.status,'succeeded',JSON.stringify(result));
 assert.deepEqual(result.output.files,['README.md']);
 assert.ok(result.output.excerpts[0].text.includes('Test source'));
 assert.ok(requests.length>1);
 const retry=await poll(probe);
 assert.equal(result.hash,retry.hash);
 assert.equal(result.startedAt,retry.startedAt);
 console.log('A11 simulated ssh carrier delivers the real worker script and persistent source receipt');
}finally{fs.rmSync(tmp,{recursive:true,force:true})}
