// Unit adapter for the pre-existing single-project codecs, CAS races, snapshots,
// logger and loader event tests. Their fixtures act below project selection and
// emulate an already bound host. Real apply() with no injected authority is tested
// independently by project-scope.selftest and the isolated DSH Web run.
import path from 'node:path';
import fs from 'node:fs';
import { discoverDshWorkspaces, isDshProfileDir } from '../../lib/telemetry.mjs';
export function boundHost(mod) {
  function key(p) {
    if (!p || isDshProfileDir(p)) return '';
    p = path.resolve(p);
    if (fs.existsSync(p)) p = fs.realpathSync(p);
    return process.platform === 'win32' ? p.toLowerCase() : p;
  }
  const workspaces=()=>discoverDshWorkspaces(process.env.DSH_HOME);
  return {...mod, apply(ctx,config) {
    return mod.bindProjectServices(ctx,config,{
      workspaces,
      manage:async()=>({ok:false,statusCode:403}),
      authorized:(body,kind,fn)=>fn(body),
      onGlobalChange:(sync,patch)=>sync(patch),
      canTarget:(root,getDefault)=>{
        const targets=[mod.resolveDefaultRepoRoot(),getDefault(),...workspaces().map(w=>w.dir)];
        return Boolean(key(root)) && targets.some(p=>key(p)===key(root));
      }
    });
  }};
}

// Exercise isolated legacy inner views without granting an anonymous product session.
export function bindSettingsView(mod,ctx) {
  const register=ctx.slots.register;
  ctx.slots.register=(def,component)=>register(def,def.name==='settings.section'
    ? props=>({type:mod.__test.Page,props:{...props,ctx}}) : component);
  return mod.apply(ctx);
}
