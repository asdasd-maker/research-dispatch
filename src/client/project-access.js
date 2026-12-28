// The only always-mounted project UI is the user preference list. Session components
// are keyed by both the session and the grant. Late reads cannot populate a new view.
export function createProjectAccess({ React, bridge, createRuntime, themeRuntime, useThemePreference }) {
  const h = React.createElement;
  const listeners = new Set();
  const notify = (removed=[]) => { for (const fn of listeners) fn(removed); };
  let channel = null;
  let sessionList = null;
  const subscribers = new Set();

  function attach(ctx) {
    const off = [];
    function bind(store) {
      if (!store?.getSnapshot || !store?.subscribe || sessionList === store) return;
      sessionList = store;
      off.push(store.subscribe(() => { for (const fn of subscribers) fn(); }));
      for (const fn of subscribers) fn();
    }
    try { bind(ctx.get?.('sessions')?.list || ctx.sessions?.list); } catch { /* Optional host. */ }
    try { ctx.inject?.(['sessions'], child => {
      const current = child.sessions?.list;
      bind(current);
      child.on?.('dispose',()=>{
        if (sessionList === current) {
          sessionList = null;
          for (const fn of subscribers) fn();
        }
      });
    }); } catch { /* No global session means the management list only. */ }
    if (typeof window !== 'undefined' && window.BroadcastChannel) {
      try {
        channel = new window.BroadcastChannel('research-dispatch:scope');
        channel.onmessage = () => notify();
      } catch { /* Signals are optional. Server enforces revocation on every call. */ }
    }
    return () => {
      for (const stop of off) if (typeof stop === 'function') stop();
      sessionList = null;
      channel?.close();
      channel = null;
      subscribers.clear();
      listeners.clear();
    };
  }

  async function request(body, resource='projects') {
    const rpc = bridge.resolveRpcCaller();
    const method = 'research-dispatch/' + resource;
    let result;
    if (rpc) result = await rpc.call('/api', method, body);
    else {
      const call = bridge.resolveFetchFn();
      if (!call) throw new Error('暂时无法连接 DSH，请重试');
      const response = await call('/api/' + method, { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body) });
      result = await response.json();
    }
    if (!result?.ok) {
      const failure = new Error(result?.error?.message || result?.error || '项目设置请求失败');
      failure.code = result?.error?.details?.code || result?.code;
      throw failure;
    }
    return result.value;
  }

  function currentMain() {
    const sessions = Object.values(sessionList?.getSnapshot()?.byId || {});
    const active = sessions.filter(row => row.retainedBy?.mainView > 0);
    return active.length === 1 ? active[0].id : '';
  }
  function subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); }
  function useConnection() {
    const [, refresh] = React.useState(0);
    React.useEffect(() => {
      const onChange = () => refresh(x=>x+1);
      bridge.watchers.add(onChange);
      return () => bridge.watchers.delete(onChange);
    },[]);
    return bridge.connectionSeq();
  }

  function useAccess(sessionId, identity) {
    const [active,setActive] = React.useState(null);
    const connection = useConnection();
    const key = JSON.stringify([sessionId,identity,connection]);
    React.useEffect(()=>{
      let disposed=false, seq=0, interval;
      const sync = async (revoke=false) => {
        const mine=++seq;
        if (revoke || !sessionId) setActive(null);
        if (!sessionId) return;
        try {
          const value=await request({op:'resolve',sessionId});
          if (disposed || mine!==seq) return;
          const access=value?.access;
          if (!value?.enabled || access?.sessionId!==sessionId || !access.scopeToken || !access.repoRoot) {
            setActive(null);
            clearInterval(interval);
            interval=null;
            return;
          }
          setActive(old=> old?.key===key && old.access.scopeToken===access.scopeToken
              && old.initialized===value.initialized ? old : {...value,key});
          if (!interval) interval=setInterval(()=>sync(),10000);
        } catch { if (!disposed && mine===seq) setActive(null); }
      };
      const reload = removed => {
        // A change elsewhere must not discard an unrelated project's open draft.
        if (removed.length) setActive(x=>removed.includes(x?.access.repoRoot)?null:x);
        sync();
      };
      const focus = () => sync();
      listeners.add(reload);
      if (typeof window !== 'undefined') window.addEventListener?.('focus',focus);
      sync();
      return () => {
        disposed=true;
        clearInterval(interval);
        listeners.delete(reload);
        if (typeof window !== 'undefined') window.removeEventListener?.('focus',focus);
      };
    },[key]);
    return active?.key === key ? active : null;
  }

  function ProjectList() {
    const [theme]=useThemePreference(React,themeRuntime);
    const [list,setList]=React.useState(null);
    const [draft,setDraft]=React.useState([]);
    const [busy,setBusy]=React.useState(false);
    const [msg,setMsg]=React.useState('');
    const [error,setError]=React.useState(false);
    const [life]=React.useState(()=>({seq:0}));
    const connection=useConnection();
    const load=async save=>{
      const seq=++life.seq;
      setBusy(true);setError(false);setMsg('');
      try {
        const next=await request(save ? {op:'save',expectedRevision:list.revision,enabled:draft} : {op:'list'});
        if (save) {
          notify(list.enabled.filter(dir=>!next.enabled.includes(dir)));
          channel?.postMessage({changed:true});
        }
        if (life.seq!==seq) return;
        setList(next);
        setDraft(next.enabled);
        if (save) setMsg('启用范围已保存');
      } catch(e) {
        if (life.seq===seq) { setMsg(e.message || '未能保存，草稿已保留');setError(true); }
      } finally { if (life.seq===seq) setBusy(false); }
    };
    React.useEffect(()=>{ load(false); return ()=>{life.seq++;}; },[connection]);
    const dirty = Boolean(list && (list.enabled.length!==draft.length || draft.some(x=>!list.enabled.includes(x))));
    return h('section',{className:'rdp rdp-project-access','data-rdp-theme':theme.effectiveScheme,'aria-label':'启用科研的项目'},
      h('div',{className:'rdp-scope-heading'},h('h2',null,'启用科研的项目'),
        list ? h('span',null,'已启用 '+list.enabled.length+' / '+list.items.length) : null),
      h('p',null,'仅在勾选并保存的项目里显示科研入口。取消后不再派工，已提交的远程实验按原限额继续。'),
      list?.items?.length ? h('div',{className:'rdp-scope-list'},list.items.map(item=>
        h('label',{key:item.dir,className:'rdp-scope-row'},
          h('input',{type:'checkbox',checked:draft.includes(item.dir),disabled:busy,
            onChange:e=>setDraft(e.target.checked ? [...draft,item.dir] : draft.filter(x=>x!==item.dir))}),
          h('span',null,h('strong',null,item.name),h('small',null,item.dir)),
          h('span',{className:'rdp-scope-marker'},item.configured ? '已有科研配置' : '未初始化'))))
        : h('p',null,busy?'正在读取项目…':list?'请先在 DSH 中添加项目。':''),
      h('div',{className:'rdp-scope-actions'},
        h('span',{role:error?'alert':'status'},msg || (dirty?'有未保存的选择':'')),
        h('button',{type:'button',disabled:busy,onClick:()=>load(false)},dirty?'放弃并重载':'刷新'),
        h('button',{type:'button',className:'rdp-scope-confirm',disabled:!dirty||busy,onClick:()=>load(true)},'保存范围')));
  }

  function Modal({close, children}) {
    const [ref]=React.useState(()=>({current:null}));
    React.useEffect(()=>{
      const dialog=ref.current;
      if (!dialog) return;
      dialog.showModal();
      return ()=>dialog.close();
    },[]);
    return h('dialog',{className:'rdp-project-modal',ref,'aria-label':'当前项目科研工作区',
      onCancel:e=>{e.preventDefault();close();}},
      h('div',{className:'rdp-project-modal-head'},h('strong',null,'科研工作区'),
        h('button',{type:'button',onClick:close,'aria-label':'关闭科研工作区'},'关闭')),
      h('div',{className:'rdp-project-modal-content'},children));
  }

  function Initialize({access}) {
    const [busy,setBusy]=React.useState(false);
    const [message,setMessage]=React.useState('');
    const initialize=async()=>{
      if (busy) return;
      setBusy(true);
      try {
        await request({...access,kind:'init',topic:'default'},'action');
        notify();channel?.postMessage({changed:true});
      } catch(e) {setMessage(e.message);setBusy(false);}
    };
    return h('section',{className:'rdp rdp-project-access rdp-init-prompt'},
      h('h2',null,'初始化科研'), h('p',null,access.repoRoot),
      h('p',null,'在此项目创建工作流配置与模板。已有同名文件会保留。'),
      message?h('p',{role:'alert'},message):null,
      h('button',{type:'button',className:'rdp-scope-confirm',onClick:initialize,disabled:busy},busy?'创建中…':'初始化科研'));
  }

  function Bound({access,initialized,mode,ctx}) {
    const [show,setShow]=React.useState(false);
    const [rt]=React.useState(()=>createRuntime({
      access, connection:bridge.connection(), themeRuntime,
      panel:()=>request({...access,op:'panel'}),
      savePanel:(patch,expectedRevision)=>request({...access,op:'save-panel',patch,expectedRevision}),
      request:(params,method)=>request({...params,...access},method),
    }));
    React.useEffect(()=>rt.mount(),[rt]);
    const open=()=>setShow(true);
    const init=()=>h(Initialize,{access});
    const ui=mode==='settings'
      ? (initialized ? h(rt.Page,{ctx,openView:open,lockedRoot:true}) : init())
      : initialized ? h(rt.SessionHeaderSwarmPill,{sessionId:access.sessionId,projectRoot:access.repoRoot,openView:open})
        : h('button',{className:'rdp-hdr-pill',type:'button',onClick:open},'初始化科研');
    return h('div',{className:mode==='settings'?'rdp-scoped-settings':'rdp-scoped-trigger'},ui,
      show?h(Modal,{close:()=>setShow(false)}, initialized?h(rt.ProjectStudio,{repoRoot:access.repoRoot}) : init()):null);
  }

  function scoped(active,mode,ctx) {
    return active && h(Bound,{key:active.key+'|'+active.access.scopeToken+'|'+active.initialized,
      mode,ctx,access:active.access,initialized:active.initialized});
  }
  function Header(props) {
    const sid=props.sessionId || props.session?.id || '';
    const cwd=typeof props.useSessions==='function'
      ? props.useSessions(s=>s.byId?.[sid]?.cwd || '') : props.session?.cwd || '';
    return scoped(useAccess(sid,cwd),'header',props.ctx);
  }
  function Settings(props) {
    const current=React.useSyncExternalStore(subscribe,currentMain,currentMain);
    const sid=props.sessionId || current;
    const active=useAccess(sid,sid);
    return h('div',{className:'rdp-scope-page'},h(ProjectList),scoped(active,'settings',props.ctx));
  }
  return { Header, Settings, attach, request, notify };
}
