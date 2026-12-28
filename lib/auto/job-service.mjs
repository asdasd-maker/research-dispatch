// Standalone worker sent over stdin or launched locally. No project imports, caller
// credentials or model text are interpreted as shell source. Templates and weights stay
// on the execution host. The analysis process receives bounded JSON evidence only.
export async function jobService(request) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const {spawn} = await import('node:child_process');
  const crypto = await import('node:crypto');
  const {action,id,task,target:t,deadline,spec}=request;
  const digest = s=>crypto.createHash('sha256').update(s).digest('hex');
  const check=(ok,message)=>{if(!ok)throw new Error(message);};
  const hide=(s)=>{
    // Shared secret redaction for diagnostics, model inputs and isolated worker excerpts.

    const CRED_SOURCE = 'access[_-]?token|refresh[_-]?token|auth[_-]?token|api[_-]?token|id[_-]?token|token|authorization|api[-_]?key|apikey|client[_-]?secret|secret|password|passwd|密码|口令|密钥';
    const CRED_RE = new RegExp('^(?:' + CRED_SOURCE + ')$', 'i');
    const CRED_AT = new RegExp('^(?:' + CRED_SOURCE + ')(?![\\p{L}\\p{N}_$])', 'iu');
    const IDENT_CHAR = /[\p{L}\p{N}_$]/u;
    const TYPE_RE = /^(?:int|str|string|bool|boolean|float|bytes|dict|list|set|tuple|object|any|Any|Optional|Token|None|Union|Literal|List|Dict|Tuple|Set|Sequence|Mapping|Iterable|Iterator|Callable|AnyStr|Text)(?:\[.*\])?$/;
    const CONST_RE = /^(?:None|null|true|false|True|False|0|1|-1)$/;
    const SPECIAL_RE = /^(?:<[^<>\s]+>|\[(?:PAD|UNK|CLS|SEP|MASK|BOS|EOS)\]|eos|bos|pad|unk|cls|sep|mask|sos|eot|eop)$/i;
    const ENV_RE = /^(?:os\.environ\s*\[|os\.environ\.get\s*\(|os\.getenv\s*\(|process\.env[.\[]|env\.get\s*\()/;
    const MARKER_RE = /^\[(?:REDACTED|hidden)\]$/;

    function isCredentialKey(key) { return CRED_RE.test(String(key ?? '')); }

    function decodeQuoted(raw, quote) {
      const body = raw.slice(1, -1);
      if (quote === '"') { try { return JSON.parse(raw); } catch {} }
      return body.replace(/\\(['"\\bfnrtv])/g, (_, c) => ({ b:'\b', f:'\f', n:'\n', r:'\r', t:'\t', v:'\v' }[c] ?? c));
    }

    function safeExpression(x, bareToken, allowExpression = false) {
      if (!x || MARKER_RE.test(x) || CONST_RE.test(x) || TYPE_RE.test(x) || ENV_RE.test(x)) return true;
      if (!bareToken) return false;
      if (SPECIAL_RE.test(x)) return true;
      if (!allowExpression || /[\\'"`]/.test(x)) return false;
      const expr = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*|\s*\[[^\[\]\s]+\])*$/;
      if (!expr.test(x)) return false;
      const ids = x.match(/[A-Za-z_$][\w$]*/g) || [];
      return !ids.some(id => CRED_RE.test(id));
    }

    function safeCredentialValue(value, key, allowExpression = false) {
      if (value === null || typeof value === 'boolean') return true;
      if (typeof value === 'number') return value === 0 || value === 1 || value === -1;
      if (typeof value !== 'string') return false;
      return safeExpression(value.trim(), String(key).toLowerCase() === 'token', allowExpression);
    }

    function scanQuote(s, i) {
      const quote = s[i];
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === quote) return { raw: s.slice(i, j + 1), end: j + 1 };
        if (s[j] === '\r' || s[j] === '\n') return null;
        j++;
      }
      return null;
    }

    function scanUnquoted(s, i) {
      let j = i, br = 0, par = 0;
      while (j < s.length) {
        const c = s[j];
        if (c === '[') br++;
        else if (c === ']') { if (br > 0) br--; else break; }
        else if (c === '(') par++;
        else if (c === ')') { if (par > 0) par--; else break; }
        else if (br === 0 && par === 0 && (/[\s,;{}]/.test(c) || c === '"' || c === "'")) break;
        j++;
      }
      return s.slice(i, j);
    }

    function replaceValue(raw, quote, key, marker) {
      const inner = quote ? decodeQuoted(raw, quote) : raw;
      if (safeCredentialValue(inner, key, !quote)) return raw;
      if (quote) {
        // Preserve escaping for any quote that would otherwise appear in the marker.
        return quote + marker.replace(/\\/g, '\\\\').replaceAll(quote, '\\' + quote) + quote;
      }
      return marker;
    }

    function redactPlainText(input, marker) {
      const s = String(input ?? '');
      if (!s) return s;
      let out = '';
      let i = 0;
      while (i < s.length) {
        const c = s[i];
        let key = null, keyEnd = i, quotedKey = false;
        if (c === '"' || c === "'") {
          const q = scanQuote(s, i);
          if (!q) { out += c; i++; continue; }
          const inner = decodeQuoted(q.raw, c);
          if (!isCredentialKey(inner)) { out += q.raw; i = q.end; continue; }
          key = inner; keyEnd = q.end; quotedKey = true;
        } else if (IDENT_CHAR.test(c) && (i === 0 || !IDENT_CHAR.test(s[i - 1]))) {
          const m = s.slice(i).match(CRED_AT);
          if (!m) { out += c; i++; continue; }
          key = m[0]; keyEnd = i + key.length;
        } else { out += c; i++; continue; }

        let p = keyEnd;
        while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
        const sep = s[p];
        const badSep = sep === ':' && (s[p + 1] === ':' || s[p + 1] === '=');
        if (![':', '='].includes(sep) || badSep || s[p + 1] === '=' || s[p + 1] === '>') {
          out += s.slice(i, keyEnd); i = keyEnd; continue;
        }
        p++;
        while (p < s.length && (s[p] === ' ' || s[p] === '\t')) p++;
        out += s.slice(i, p);
        if (p >= s.length) { i = p; continue; }
        if (s[p] === '"' || s[p] === "'") {
          const q = scanQuote(s, p);
          if (!q) { out += s[p]; i = p + 1; continue; }
          out += replaceValue(q.raw, s[p], key, marker);
          i = q.end; continue;
        }
        // An unquoted Bearer value consumes the whole credential, not just "Bearer".
        if (/^Bearer[ \t]+/i.test(s.slice(p))) {
          const b = s.slice(p).match(/^Bearer[ \t]+(?:\[(?:REDACTED|hidden)\]|[^\s"',;)\]}]+)/i)[0];
          out += replaceValue(b, '', key, marker);
          i = p + b.length; continue;
        }
        let raw = scanUnquoted(s, p);
        if (!raw) { out += s[p]; i = p + 1; continue; }
        out += replaceValue(raw, '', key, marker);
        i = p + raw.length;
      }
      return out;
    }

    function applyStandalone(text, marker) {
      let s = String(text ?? '');
      s = s.replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g, marker);
      s = s.replace(/\bBearer\s+[A-Za-z0-9._~+\/-]{6,}=*/gi, 'Bearer ' + marker);
      s = s.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|AKIA[0-9A-Z]{12,})\b/g, marker);
      s = s.replace(/(https?:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, '$1' + marker + '$2');
      return s;
    }

    function redactStructured(value, key, marker) {
      if (key && isCredentialKey(key)) {
        if (value && typeof value === 'object') return marker;
        if (!safeCredentialValue(value, key)) return marker;
      }
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if ((trimmed.startsWith('{') || trimmed.startsWith('['))) {
          try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object') return JSON.stringify(redactStructured(parsed, '', marker));
          } catch {}
        }
        return redactPlainText(applyStandalone(value, marker), marker);
      }
      if (Array.isArray(value)) return value.map(item => redactStructured(item, '', marker));
      if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) out[k] = redactStructured(v, k, marker);
        return out;
      }
      return value;
    }

    function redactSecrets(input, marker = '[REDACTED]') {
      const s = String(input ?? '');
      if (!s) return s;
      const trimmed = s.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
        try {
          const parsed = JSON.parse(trimmed);
          const out = redactStructured(parsed, '', marker);
          return typeof out === 'string' ? JSON.stringify(out) : JSON.stringify(out);
        } catch {}
      }
      return redactPlainText(applyStandalone(s, marker), marker);
    }
    return redactSecrets(s,'[hidden]');
  };
  const emit=(value)=>process.stdout.write(JSON.stringify({...value,id,task}));
  for(const s of [task,id])check(/^[0-9a-f]{24}$/.test(s),'Invalid task identifier');
  const base=fs.realpathSync(t.workDir);
  check(base!==path.parse(base).root && !/[\n\r,"]/.test(base),'Invalid work directory');
  check(!path.relative(path.resolve(t.workDir),base),'Use the real execution directory, not an alias');
  const folder=path.join(base,'research-dispatch',task,id);
  const local=(relative='')=>{
    let p=base;
    for(const segment of relative.split('/').filter(Boolean)){
      check(!['.','..'].includes(segment) && !/[\\:\0]/.test(segment),'Outside work directory');
      p=path.join(p,segment);
      try {check(!fs.lstatSync(p).isSymbolicLink(),'Refusing symlink '+segment);}
      catch(e){if(e.code!=='ENOENT')throw e;}
    }
    return p;
  };
  const lookup=(p,job=id)=>local('research-dispatch/'+task+'/'+job+(p?'/'+p:''));
  const directory=p=>{const dest=lookup(p);fs.mkdirSync(dest,{recursive:true,mode:0o700});return dest;};
  const pause=ms=>{const until=Date.now()+ms;while(Date.now()<until){}};
  const json=(p,data)=>{
    const dest=lookup(p);
    let last=null;
    for(let attempt=0;attempt<5;attempt++){
      // A unique sibling temp file prevents one stale EPERM file from blocking
      // every later heartbeat. The final rename stays atomic.
      const tmp=dest+'.'+process.pid+'.'+Date.now().toString(36)+'.'+crypto.randomBytes(6).toString('hex')+'.tmp';
      try {
        fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:'wx'});
        try {fs.renameSync(tmp,dest);}
        catch(e){try{fs.unlinkSync(tmp);}catch{} throw e;}
        return;
      } catch(e) {
        try {if(fs.existsSync(tmp))fs.unlinkSync(tmp);}catch{}
        last=e;
        if(!e||!['EPERM','EACCES','EBUSY','EEXIST','ENOTEMPTY'].includes(e.code)) throw e;
        if(attempt<4) pause(15*(attempt+1));
      }
    }
    throw last;
  };
  const read=p=>JSON.parse(fs.readFileSync(lookup(p),'utf8'));
  const exists=p=>fs.existsSync(lookup(p));
  const timeout=()=>Math.max(0,deadline-Date.now());
  const state=()=>{
    if(!fs.existsSync(lookup(''))) return {status:'missing'};
    if(!exists('status.json'))return {status:'unknown',reason:'等待提交回执'};
    const status=read('status.json');
    if(status.status==='running' && !exists('result.json') && Date.now()>status.deadline+15000){
      return {...status,status:'unknown',reason:'已过截止时间，尚无终止回执'};
    }
    if(exists('result.json'))return read('result.json');
    if(exists('result.recovery.json')){
      let diag='';try{diag=fs.readFileSync(lookup('diagnostic.txt'),'utf8');}catch{}
      return {...status,status:'unknown',reason:'最终回执写入失败，请人工核对 result.recovery.json',diagnostic:diag||status.diagnostic||''};
    }
    return status;
  };
  if(action==='query'){emit(state());return;}
  if(action==='cancel'){
    if(state().status==='running')fs.writeFileSync(lookup('stop'),'requested',{mode:0o600});
    emit(state());return;
  }
  if(action==='submit'){
    const hash=digest(JSON.stringify({spec,t,deadline}));
    fs.mkdirSync(local('research-dispatch/'+task),{recursive:true,mode:0o700});
    try {fs.mkdirSync(lookup(''),{mode:0o700});}
    catch(e){
      if(e.code!=='EEXIST')throw e;
      const prev=state();
      if(prev.hash && prev.hash!==hash)throw new Error('Job id is already bound to another request');
      emit(prev);return;
    }
    const start=Date.now();
    const meta={status:'running',startedAt:start,deadline,hash};
    json('status.json',meta);
    try {
      check(timeout()>0 && timeout()<=t.seconds*1000+3000,'Deadline exceeded or clock skew');
      json('job.json',{...request,action:'execute'});
      const source="import fs from 'node:fs'; await (" + jobService.toString() + ")(JSON.parse(fs.readFileSync('job.json','utf8')));";
      fs.writeFileSync(lookup('worker.mjs'),source,{flag:'wx',mode:0o600});
      const child=spawn(process.execPath,['worker.mjs'],{cwd:folder,windowsHide:true,detached:true,stdio:'ignore',
        env:Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|TEMP|TMP|WINDIR|LANG|LC_ALL|PATHEXT|COMSPEC)$/i.test(k)))});
      await new Promise((ok,no)=>{child.once('spawn',ok);child.once('error',no)});
      child.unref();
      emit(meta);
    }catch(e){
      const error={...meta,status:'failed',error:hide(e.message),elapsedMs:Date.now()-start};
      json('result.json',error);emit(error);
    }
    return;
  }
  check(action==='execute','Invalid execution');
  const start=read('status.json');
  check(start.hash===digest(JSON.stringify({spec,t,deadline})),'Stored request differs from the submitted job');
  const logs=[];
  let activeName='',diagnostic='',timedOut=false;
  function interrupted(){return !timeout() || exists('stop');}
  function command(file,args,opts={}) {
    return new Promise((resolve,reject)=>{
      if(interrupted()){reject(new Error('Stopped'));return;}
      const child=spawn(file,args,{cwd:folder,env:{...process.env,...opts.env},shell:false,
        windowsHide:true,stdio:'pipe',detached:process.platform!=='win32'});
      let out='',err='',size=0,stopped='';
      const stop=reason=>{
        if(stopped)return;
        stopped=reason;
        if(process.platform!=='win32'&&child.pid)try{process.kill(-child.pid,'SIGKILL');return;}catch{}
        child.kill('SIGKILL');
      };
      const tick=setInterval(()=>{
        if(interrupted())stop('Deadline or stop signal');
        if(opts.maxDir) {
          try{checkTree(opts.maxDir,t.sourceMB*1024*1024, true);}
          catch(e){stop(e.message);}
        }
      },350);
      const alarm=setTimeout(()=>stop('Deadline reached'),Math.max(1,timeout()));
      const finish=()=>{clearInterval(tick);clearTimeout(alarm);};
      child.on('error',e=>{finish();reject(e);});
      child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
      child.stdout.on('data',s=>{
        size+=Buffer.byteLength(s);
        if(size>(opts.max||4*1024*1024))stop('Output limit reached');
        else out+=s;
      });
      child.stderr.on('data',s=>{err=(err+s).slice(-4096);});
      child.stdin.on('error',()=>{});
      child.stdin.end(opts.stdin||'');
      child.on('close',code=>{
        finish();
        logs.push({program:file,code,stderr:hide(err).slice(-1400)});
        if(file==='docker' && args[0]==='run' && [124,137].includes(code) && timeout()<=1800)timedOut=true;
        if(stopped||code!==0){reject(new Error(stopped || file+' failed '+code+' · '+hide(err).slice(-1500)));return;}
        resolve(out);
      });
    });
  }
  function checkTree(root,limit,quick=false){
    let size=0,count=0;
    const entries=[];
    if(!fs.existsSync(root))return entries;
    function walk(dir,prefix=''){
      for(const name of fs.readdirSync(dir).sort()){
        if(!quick && name==='.git') continue;
        const f=path.join(dir,name),stat=fs.lstatSync(f);
        check(!stat.isSymbolicLink(),'Source tree contains symlinks');
        check(++count<100000,'Source file count limit');
        if(stat.isDirectory()){walk(f,prefix+name+'/');continue;}
        check(stat.isFile(),'Source contains special files');
        size+=stat.size;
        check(size<=limit,'Source too large');
        if(!quick)entries.push({file:prefix+name,sha:digest(fs.readFileSync(f)),size:stat.size});
      }
    }
    walk(root);
    return entries;
  }
  async function inspect(){
    const prepared=t.repositories.find(x=>x.url===spec.url);
    check((prepared||t.allowGithub) && /^https:\/\/github\.com\/[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(spec.url),'Repository not authorized');
    const gitEnv={GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
      GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'https',GIT_LFS_SKIP_SMUDGE:'1'};
    const source=lookup('source');
    const safe=['-c','http.followRedirects=false','-c','credential.helper=','-c','core.hooksPath='+lookup('no-hooks')];
    let commit;
    if(prepared) {
      const original=local('repositories/'+prepared.folder);
      check(fs.existsSync(original) && fs.statSync(original).isDirectory(),'Prepared repository not found');
      const entries=checkTree(original,t.sourceMB*1024*1024);
      check(entries.length>0,'Prepared repository is empty');
      commit=digest(JSON.stringify(entries));
      check(!prepared.treeSha || prepared.treeSha===commit,'Prepared source digest changed');
      for (const row of entries) {
        check(!interrupted(),'Source staging interrupted');
        const out=path.join(source,row.file);
        fs.mkdirSync(path.dirname(out),{recursive:true});
        fs.copyFileSync(path.join(original,row.file),out,fs.constants.COPYFILE_EXCL);
      }
    }else{
      await command('git',[...safe,'clone','--quiet','--depth','1','--no-local','--no-recurse-submodules','--',spec.url,source],
        {env:gitEnv,maxDir:source});
      commit=(await command('git',[...safe,'-C',source,'rev-parse','HEAD'],{env:gitEnv})).trim();
      check(/^[0-9a-f]{40,64}$/.test(commit),'Repository did not provide a revision');
    }
    const entries=checkTree(source,t.sourceMB*1024*1024);
    if(prepared)check(digest(JSON.stringify(entries))===commit,'Source changed during copy');
    // No .git history or unselected user data is sent back to the planner.
    const excerpts=entries.filter(x=>/(^|\/)(readme.*\.md|requirements.*\.txt|pyproject\.toml|(?:train|eval|run|main|test)[^/]*\.(?:py|js|rs|cpp))$/i.test(x.file))
      .sort((a,b)=>a.file.length-b.file.length).slice(0,8).map(x=>{
        const buf=Buffer.alloc(4096);
        const fd=fs.openSync(path.join(source,x.file),'r');
        try { const n=fs.readSync(fd,buf,0,4096,0);return {file:x.file,text:hide(buf.toString('utf8',0,n))}; }
        finally {fs.closeSync(fd);}
      });
    const editable=[];
    let bytes=0;
    for(const file of t.editableFiles||[]){
      const row=entries.find(x=>x.file===file);
      if(!row)continue;
      bytes+=row.size;
      check(row.size<=96*1024 && bytes<=256*1024,'Selected source exceeds edit limit');
      const buf=fs.readFileSync(path.join(source,file));
      const content=buf.toString('utf8');
      check(digest(buf)===row.sha && Buffer.from(content).equals(buf) && !content.includes('\0'),'Expected unchanged UTF-8 source');
      check(hide(content)===content && !/-----BEGIN (?:\w+ )?PRIVATE KEY-----/.test(content),'Selected source may contain credentials');
      editable.push({file,content,sha:row.sha});
    }
    return {url:spec.url,commit,treeSha:digest(JSON.stringify(entries)),files:entries.slice(0,160).map(x=>x.file),excerpts,editable};
  }
  async function assetFile(asset) {
    check(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(asset.name),'Invalid dataset name');
    const data=local('datasets');
    fs.mkdirSync(data,{recursive:true});
    const dest=local('datasets/'+asset.name);
    const max=asset.sizeMB*1024*1024;
    if(!fs.existsSync(dest) && asset.url){
      check(new URL(asset.url).protocol==='https:','Only authorized HTTPS downloads are allowed');
      const ac=new AbortController();
      const poll=setInterval(()=>{if(interrupted())ac.abort()},200);
      const tmp=lookup('incoming-'+asset.name);
      try {
        const response=await fetch(asset.url,{signal:ac.signal,redirect:'error'});
        check(response.ok && response.body,'Dataset HTTP '+response.status);
        let size=0;
        const hash=crypto.createHash('sha256');
        const fd=fs.openSync(tmp,'wx',0o644);
        try {
          for await (const chunk of response.body) {
            size+=chunk.byteLength;
            check(size<=max,'Dataset exceeds authorized size');
            hash.update(chunk);
            let written=0;
            while(written<chunk.byteLength)written+=fs.writeSync(fd,chunk,written);
          }
        }finally{fs.closeSync(fd);}
        check(hash.digest('hex')===asset.sha256,'Dataset digest mismatch');
        try {fs.linkSync(tmp,dest);} catch(e){if(e.code!=='EEXIST')throw e;}
      }finally{
        clearInterval(poll);
        if(fs.existsSync(tmp))fs.unlinkSync(tmp);
      }
    }
    const st=fs.lstatSync(dest);
    check(st.isFile() && !st.isSymbolicLink() && st.size<=max,'Dataset not accessible or exceeds limit');
    const hash=crypto.createHash('sha256');
    for await(const chunk of fs.createReadStream(dest)){
      check(!interrupted(),'Dataset validation interrupted');hash.update(chunk);
    }
    check(hash.digest('hex')===asset.sha256,'Dataset changed · '+asset.name);
    return dest;
  }
  async function cleanupContainer(){
    if(!activeName)return;
    const name=activeName;
    activeName='';
    const receipt=lookup(name+'.cid');
    if(!fs.existsSync(receipt))return;
    const cid=fs.readFileSync(receipt,'utf8').trim();
    if(!/^[a-f0-9]{64}$/.test(cid))return;
    await new Promise(resolve=>{
      const rm=spawn('docker',['rm','--force',cid],{cwd:folder,shell:false,windowsHide:true,stdio:'ignore',timeout:4500});
      rm.on('error',resolve);rm.on('close',resolve);
    });
  }
  async function experiment() {
    // A local target or an SSH endpoint must not silently delegate Docker to
    // another host selected in the executor's CLI configuration.
    const source=spec.source;
    const mount=(dir,dest)=>['--mount','type=bind,src='+dir+',dst='+dest+',readonly'];
    const extra=[],repos={},trees={};
    const hash=x=>digest(JSON.stringify(x));
    if(source){
      check(/^[a-f0-9]{24}$/.test(source.id),'Invalid source reference');
      const from=lookup('source',source.id);
      check(fs.statSync(from).isDirectory(),'Missing source');
      const entries=checkTree(from,t.sourceMB*1024*1024);
      check(digest(JSON.stringify(entries))===source.treeSha,'Source changed');
      // Each method gets its own immutable tree. Scoring always sees the clean
      // base even when a method changes a module imported by the scorer.
      for(const arm of ['base','candidate','ablation']){
        if(!spec[arm])continue;
        const edits=spec[arm+'Repo']||[];
        if(arm!=='base'&&!edits.length){trees[arm]=trees.base;continue;}
        const patches=new Map(edits.map(e=>[e.file,e]));
        check(patches.size===edits.length && (arm!=='base'||!edits.length),'Invalid patch set');
        const clean=directory(arm==='base'?'repo':'repo-'+arm);
        for(const row of entries){
          check(!interrupted(),'Source staging interrupted');
          const dest=path.join(clean,row.file);
          fs.mkdirSync(path.dirname(dest),{recursive:true});
          const edit=patches.get(row.file);
          if(edit){
            check(t.editableFiles?.includes(row.file) && row.sha===edit.originalSha &&
              digest(edit.content)===edit.editedSha && row.sha!==edit.editedSha,'Unapproved patch or source changed');
            fs.writeFileSync(dest,edit.content,{mode:0o644,flag:'wx'});
            patches.delete(row.file);
          }else fs.copyFileSync(path.join(from,row.file),dest,fs.constants.COPYFILE_EXCL);
        }
        check(!patches.size,'Missing original for a patch');
        fs.chmodSync(clean,0o755);
        const snapshot=checkTree(clean,t.sourceMB*1024*1024);
        const expected=new Map(entries.map(x=>[x.file,x.sha]));
        for(const e of edits)expected.set(e.file,e.editedSha);
        check(snapshot.length===expected.size&&snapshot.every(x=>x.sha===expected.get(x.file)),'Staged source mismatch');
        trees[arm]=hash(snapshot);
        repos[arm]=clean;
      }
    }
    for (const asset of t.assets) extra.push(...mount(await assetFile(asset),'/rd/data/'+asset.name));
    const daemon=(await command('docker',['context','inspect','--format','{{.Endpoints.docker.Host}}'])).trim();
    check(/^(?:unix|npipe):\/\//.test(daemon),'Expected Docker on the chosen execution host');
    if(t.allowImagePull && !t.image.startsWith('sha256:')){
      await command('docker',['pull','--quiet',t.image]);
    }
    const image=(await command('docker',['image','inspect','--format','{{.Id}}',t.image])).trim();
    check(/^sha256:[a-f0-9]{64}$/.test(image),'Expected local image digest');
    if(t.image.startsWith('sha256:'))check(t.image===image,'Image changed');
    async function run(name,program,input,devices) {
      check(!interrupted(),'Job stopped');
      const root=directory(name);
      for(const [rel,content] of Object.entries(program.files)){
        check(/^[a-z0-9_][a-z0-9_.\/-]*$/i.test(rel) && !rel.split('/').some(s=>s.startsWith('.')),'Invalid program path');
        const f=lookup(name+'/'+rel);
        fs.mkdirSync(path.dirname(f),{recursive:true});
        fs.writeFileSync(f,content,{flag:'wx',mode:0o644});
      }
      fs.chmodSync(root,0o755);
      activeName='rd-'+id+'-'+name;
      const cpu=t.cpus;
      const limit=Math.floor((timeout()-300)/1000);
      if(limit<1)timedOut=true;
      check(limit>=1,'Job time exhausted');
      const user=process.getuid?.() ? process.getuid()+':'+process.getgid() : '65534:65534';
      const args=['run','--rm','-i','--name',activeName,'--cidfile',lookup(activeName+'.cid'),'--pull=never','--network=none','--read-only',
        '--user',user,'--security-opt=no-new-privileges','--cap-drop=ALL','--pids-limit=256',
        '--cpus='+cpu,'--memory='+t.memoryMB+'m','--memory-swap='+t.memoryMB+'m',
        '--tmpfs','/tmp:rw,nosuid,nodev,size='+Math.min(t.memoryMB,1024)+'m',
        '--env','HOME=/tmp','--env','PYTHONDONTWRITEBYTECODE=1','--workdir','/rd/work',
        ...mount(root,'/rd/work'),...extra];
      if(source)args.push(...mount(repos[name]||repos.base,'/rd/repo'));
      if(devices.length)args.push('--gpus',devices.length===1?'device='+devices[0]:'"device='+devices.join(',')+'"');
      args.push('--entrypoint','timeout',image,'--signal=KILL',String(limit),t.interpreter,program.entry);
      const raw=await command('docker',args,{stdin:JSON.stringify(input)+'\n'});
      activeName='';
      const data=raw.trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line));
      check(data.length>0&&data.every(x=>x && typeof x==='object'&&!Array.isArray(x)),'Expected non-empty JSONL rows');
      return data;
    }
    const arms={},executions=[];
    for (const arm of ['base','candidate','ablation']) {
      if(!spec[arm])continue;
      const before=Date.now();
      const predictions=await run(arm,spec[arm],spec.inputs,t.devices);
      const programMs=Math.max(0,Date.now()-before);
      const input={condition:spec.inputs,predictions};
      arms[arm]=await run(arm+'-score',spec.scorer,input,[]);
      executions.push({arm,programMs,programSha:hash(spec[arm]),methodSha:hash({program:spec[arm],repoFiles:spec[arm+'Repo']||[]}),
        treeSha:trees[arm]||null,predictionsSha:hash(predictions),rowsSha:hash(arms[arm])});
    }
    check(Buffer.byteLength(JSON.stringify(arms))<11*1024*1024,'Combined readout is too large');
    const execution={version:2,jobId:id,requestSha:start.hash,inputSha:hash(spec.inputs),scorerSha:hash(spec.scorer),
      sourceSha:source?.treeSha||null,devices:t.devices,executions};
    return {arms,image,source,execution,assets:t.assets.map(x=>({name:x.name,sha256:x.sha256}))};
  }
  // Update heartbeat independently of the SSH connection. The sealed result is the
  // only terminal receipt. Never infer "not running" from the client's local PID.
  const persistDiagnostic=()=>{try{fs.writeFileSync(lookup('diagnostic.txt'),String(diagnostic||''),{mode:0o600});}catch{}};
  const heartbeat=setInterval(()=>{
    try {json('status.json',{...start,heartbeat:Date.now(),diagnostic});} catch(e){diagnostic=hide(e.message);persistDiagnostic();}
  },3000);
  let result;
  try {
    check(!interrupted(),'Expired reservation');
    const output=spec.type==='inspect'?await inspect():await experiment();
    check(!interrupted(),'Deadline or stop signal');
    result={status:'succeeded',output};
  } catch(e) {
    await cleanupContainer();
    result={status:exists('stop')?'cancelled':timedOut||!timeout()?'timeout':'failed',error:hide(e.message).slice(0,2000)};
  } finally {clearInterval(heartbeat);}
  const finishedAt=Date.now();
  const receipt={...start,...result,logs,diagnostic,finishedAt,elapsedMs:Math.max(0,finishedAt-start.startedAt)};
  try {json('result.json',receipt);}
  catch(e){
    diagnostic=hide(e.message);persistDiagnostic();
    try{fs.writeFileSync(lookup('result.recovery.json'),JSON.stringify({...receipt,diagnostic}),{mode:0o600});}catch{}
    throw e;
  }
}
