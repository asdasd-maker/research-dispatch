// A standalone browser check must never pick up stale files in the checkout.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export function renderFixtures(mode) {
  const temp=fs.realpathSync.native(os.tmpdir());
  const dir=fs.mkdtempSync(path.join(temp,'rd-preview-'));
  process.once('exit',()=>{
    if(path.dirname(dir)!==temp || fs.realpathSync.native(dir)!==dir || fs.lstatSync(dir).isSymbolicLink())
      throw Error('Preview folder changed');
    fs.rmSync(dir,{recursive:true,maxRetries:3});
  });
  const script=fileURLToPath(new URL('../preview.mjs',import.meta.url));
  const result=spawnSync(process.execPath,[script,mode,'--ephemeral'],{
    cwd:dir,encoding:'utf8',timeout:90000,windowsHide:true
  });
  if(result.status!==0)throw result.error||Error('无法生成离线夹具 · '+(result.stderr||result.stdout).slice(-600));
  return name=>path.join(dir,name);
}
