import assert from "node:assert/strict";
import test from "node:test";
import { appManifestSchema } from "../src/app/contracts.js";
import type { AppInstallation, AppProject } from "../src/app/state.js";
import { removeBusinessStore } from "../src/project/business-stores.js";
import { businessFixture } from "./helpers/business-data.js";

import { waitForTestState } from "./helpers/test-state.js";

// Register before starting operations: fixture disposal must follow their completion,
// even when TestContext cancellation has already started its after hooks.
function ownOperations(fixtures: Array<{beforeCleanup: (cleanup: () => Promise<void>) => void}>, release: () => void, removeGlobals = () => {}) {
  const pending: Promise<unknown>[] = [];
  let cleaning: Promise<void> | undefined;
  const cleanup = () => cleaning ??= (async () => {
    release();
    try { await waitForTestState(Promise.allSettled(pending), "App operations to finish during cleanup"); }
    finally { removeGlobals(); }
  })();
  for (const fixture of fixtures) fixture.beforeCleanup(cleanup);
  return {cleanup, track<T>(operation: Promise<T>): Promise<T> {
    pending.push(operation);
    void operation.catch(() => {});
    return operation;
  }};
}

async function valueFixture(t: import("node:test").TestContext) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { configureApp, installApp } = await import("../src/app/install.js");
  const { readAppState, writeAppState } = await import("../src/app/state.js");
  const { projectPaths } = await import("../src/project/paths.js");
  const { readBusinessProject } = await import("../src/project/business-stores.js");
  const { invokeAppOperation } = await import("../src/app/backend.js");
  const { writeData, readData } = await import("../src/project/data-service.js");
  type ProjectContext = import("../src/project/resolver.js").ProjectContext;
  const fixture = await businessFixture(t);
  for (const kind of ["concepts", "statements", "procedures", "schemas"]) await mkdir(join(fixture.root, "memory", kind), { recursive: true });
  await fixture.createStore("first"); await fixture.createStore("second");
  await writeData({}, fixture.root, "first", "one", "create", { kind: "value", value: { name: "old", count: 1 } });
  const root = join(fixture.directory, "app"); await mkdir(root);
  await writeFile(join(root, "backend.mjs"), `export default {operations: {
    read: {kind:'read', execute: async ctx => {const binding=await ctx.getProjectStoreBinding('expenses');const store=await ctx.getStore('expenses',{expectedBinding:binding.token});return {binding,row:await store.get({},'one')};}},
    write: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});return store.upsert({},'one',input.value);}},
    update: {kind:'read', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});return store.update({},'one',input.value);}},
    remove: {kind:'read', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});return store.delete({},'one');}},
    create: {kind:'read', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});return store.create({},input.id,input.value);}},
    caught: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});try {await store.create({},'one',input.value);} catch(e) {if(e.code!=='ALREADY_EXISTS') throw e;} await store.update({},'one',input.value); return 'recovered';}},
    unhandled: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.create({},'one',input.value);return 'started';}},
    unhandledchain: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.create({},'one',input.value).then(()=>{});return 'started';}},
    unhandledfinally: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.create({},'one',input.value).finally(()=>{});return 'started';}},
    caughtchain: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});return store.create({},'one',input.value).then(()=>false).catch(e=>e.code==='ALREADY_EXISTS');}},
    asyncrethrow: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.create({},'one',input.value).catch(async e=>{await Promise.resolve();throw e;});return 'started';}},
    asyncreject: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.create({},'one',input.value).catch(async e=>Promise.reject(e));return 'started';}},
    asyncrecover: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.create({},'one',input.value).catch(async ()=>{await Promise.resolve();return 'recovered';});return 'started';}},
    branchfinally: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});const p=store.create({},'one',input.value);void p.catch(()=> 'recovered');void p.finally(()=>{});return 'started';}},
    branchthen: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});const p=store.create({},'one',input.value);void p.catch(()=> 'recovered');void p.then(()=>{});return 'started';}},
    branchrethrow: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.create({},'one',input.value).catch(e=>e).then(e=>{throw e});return 'started';}},
    branchhandled: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});const p=store.create({},'one',input.value);void p.catch(()=> 'recovered');void p.finally(()=>{}).catch(()=> 'also recovered');return 'started';}},
    native:{kind:'write',execute:async(ctx,input)=>{const store=await ctx.getStore('expenses',{expectedBinding:input.token});const p=store.create({},input.id??'one',input.value);const native=input.mode==='all'?Promise.all([p]):input.mode==='resolve'?Promise.resolve(p):(async()=>{await p})();if(input.recover){await native.catch(()=>{});return 'recovered';}void native;return 'started';}},
    nativebarrier:{kind:'write',execute:async(ctx,input)=>{const store=await ctx.getStore('expenses',{expectedBinding:input.token});const p=store.create({},'one',input.value);const native=input.mode==='all'?Promise.all([p]):(async()=>{await p})();void native.catch(async error=>{globalThis.__issue137RecoveryEntered(input.key);await(globalThis.__issue137RecoveryBarriers?.[input.key]??globalThis.__issue137RecoveryBarrier);if(input.outcome==='throw')throw error;if(input.outcome==='reject')return Promise.reject(error);return 'recovered';});return 'started';}},
    reenter: {kind:'write', execute: async (_ctx,input) => {const {configureApp}=await import(${JSON.stringify(new URL('../src/app/install.ts',import.meta.url).href)});return configureApp(input.context,'example.app',{store:'second'});}},
    throwundefined: {kind:'read', execute: async () => {throw undefined;}},
    fire: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.upsert({},'one',input.value);return 'started';}},
    firethrow: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.upsert({},'one',input.value);throw new Error('backend failure');}},
    cancel: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});void store.upsert({},'one',input.value);await new Promise(resolve=>ctx.signal.addEventListener('abort',resolve,{once:true}));}},
    leak: {kind:'read', execute: async (ctx,input) => {globalThis.__issue137LeakedStore=await ctx.getStore('expenses',{expectedBinding:input.token});}},
    hold: {kind:'write', execute: async (ctx,input) => {const store=await ctx.getStore('expenses',{expectedBinding:input.token});process.send({event:'locked'});await new Promise(resolve=>process.once('message',resolve));await store.upsert({},'one',{name:'child',count:7});}}
  }};`);
  const operations = { read:"read",write:"write",update:"read",remove:"read",create:"read",caught:"write",unhandled:"write",unhandledchain:"write",unhandledfinally:"write",caughtchain:"write",asyncrethrow:"write",asyncreject:"write",asyncrecover:"write",branchfinally:"write",branchthen:"write",branchrethrow:"write",branchhandled:"write",native:"write",nativebarrier:"write",reenter:"write",throwundefined:"read",fire:"write",firethrow:"write",cancel:"write",leak:"read",hold:"write" };
  const manifest = appManifestSchema.parse({ schemaVersion:1,id:"example.app",name:"Example",version:"1.0.0",description:"Example",projectStores:[{key:"expenses",model:"record.json",kind:"ValueStore",configKey:"store"}],backend:{entry:"backend.mjs",operations} });
  await writeFile(join(root,"app.json"),JSON.stringify(manifest));
  const project = {name:"test-project",paths:projectPaths(fixture.root),memoryRoot:join(fixture.root,"memory"),config:await readBusinessProject(fixture.root)} as AppProject;
  const context = {primary:project,home:fixture.home} as ProjectContext;
  await installApp(context,root,{store:"first"});
  const installed=await readAppState(project);installed.installations["example.app"]!.enabled=true;await writeAppState(project,installed);
  const invoke=(operation:string,input:unknown,signal?:AbortSignal)=>invokeAppOperation(project,"example.app",operation,input,signal);
  const read=async()=>await invoke("read",{}) as {binding:{token:string};row?:{value:unknown}};
  return {fixture,project,context,invoke,read,readData,writeData,configureApp,readAppState,writeAppState};
}

function queueWorker(child: import("node:child_process").ChildProcess) {
  const queue: Array<{event:string;name?:string;code?:string}> = [];
  let waiter: {resolve:(value:{event:string;name?:string;code?:string})=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>} | undefined;
  let ended: Error | undefined;
  child.on("message", value => { const item=value as {event:string;name?:string;code?:string}; if(waiter){const w=waiter;waiter=undefined;clearTimeout(w.timer);w.resolve(item);} else queue.push(item); });
  const fail=(error:Error)=>{ended=error;if(waiter){const w=waiter;waiter=undefined;clearTimeout(w.timer);w.reject(error);}};
  child.once("error",fail); child.once("close",(code,signal)=>fail(new Error(`worker closed: ${code ?? signal}`)));
  return {child,next:()=>new Promise<{event:string;name?:string;code?:string}>((resolve,reject)=>{const item=queue.shift();if(item){resolve(item);return;}if(ended){reject(ended);return;}if(waiter){reject(new Error("concurrent worker waits"));return;}const timer=setTimeout(()=>{waiter=undefined;reject(new Error("worker did not respond"));},15000);waiter={resolve,reject,timer};})};
}

async function launchWorker(t:import("node:test").TestContext,root:string,mode:string,arg?:string,beforeCleanup?:(cleanup:()=>Promise<void>)=>void) {
  const {fork}=await import("node:child_process");const {resolve}=await import("node:path");
  const child=fork(resolve("test/helpers/shared-store-lock-worker.ts"),[mode,root,...(arg?[arg]:[])],{execArgv:["--import","tsx"],stdio:["ignore","ignore","inherit","ipc"]});
  const queued=queueWorker(child);
  const stop=async()=>{if(child.exitCode!==null||child.signalCode!==null)return;const closed=new Promise<void>(resolve=>child.once("close",()=>resolve()));child.kill();let timer:ReturnType<typeof setTimeout>|undefined;try{await Promise.race([closed,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("worker did not exit")),5000);})]);}finally{if(timer)clearTimeout(timer);}};
  if(beforeCleanup) beforeCleanup(stop); else t.after(stop);
  return queued;
}

test("shared ValueStore reads existing records and writes are visible to Project data", {timeout:30000}, async t=>{
  const f=await valueFixture(t);const current=await f.read();assert.deepEqual(current.row?.value,{name:"old",count:1});
  await f.invoke("write",{token:current.binding.token,value:{name:"updated",count:2}});
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"updated",count:2});
});

test("App configuration reentry fails promptly and releases the shared Project lock", {timeout:10000}, async t => {
  const f = await valueFixture(t);
  const before = await f.read();
  await assert.rejects(f.invoke("reenter", {context:f.context}), {code:"SHARED_STORE_LOCK_REENTRY"});
  const state = await f.readAppState(f.project);
  assert.equal(state.installations["example.app"]!.config.store, "first");
  const after = await f.read();
  assert.equal(after.binding.token, before.binding.token);
  assert.deepEqual(after.row?.value, {name:"old",count:1});
  await f.configureApp(f.context, "example.app", {store:"second"});
  const rebound = await f.read();
  assert.notEqual(rebound.binding.token, before.binding.token);
  assert.equal(rebound.row, undefined);
});

test("old-page delete after rebind cannot alter either Store", {timeout:30000}, async t=>{
  const f=await valueFixture(t);await f.writeData({},f.fixture.root,"second","one","create",{kind:"value",value:{name:"other",count:2}});
  const old=await f.read();await f.configureApp(f.context,"example.app",{store:"second"});
  await assert.rejects(f.invoke("remove",{token:old.binding.token}),{code:"APP_STORE_BINDING_CHANGED"});
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"old",count:1});
  assert.deepEqual((await f.readData({},f.fixture.root,"second","one")).value,{name:"other",count:2});
  const fresh=await f.read();assert.equal(await f.invoke("remove",{token:fresh.binding.token}),true);
});

for (const operation of ["create", "update", "write", "remove"] as const) test(`${operation} rejects missing and stale shared binding tokens`, {timeout:30000}, async t => {
  const f=await valueFixture(t);const old=(await f.read()).binding.token;
  const input={id:"new",value:{name:"wrong",count:1}};
  await assert.rejects(f.invoke(operation,input),{code:"APP_STORE_BINDING_CHANGED"});
  await f.configureApp(f.context,"example.app",{store:"second"});
  await assert.rejects(f.invoke(operation,{...input,token:old}),{code:"APP_STORE_BINDING_CHANGED"});
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"old",count:1});
  await assert.rejects(f.readData({},f.fixture.root,"second",operation==="create"?"new":"one"),{code:"NOT_FOUND"});
});

test("a binding token cannot be used by another App in the same Project",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  const state=await f.readAppState(f.project);const other=structuredClone(state.installations["example.app"]!);other.manifest.id="example.other";
  state.installations["example.other"]=other;await f.writeAppState(f.project,state);
  const {invokeAppOperation}=await import("../src/app/backend.js");
  await assert.rejects(invokeAppOperation(f.project,"example.other","write",{token,value:{name:"wrong",count:1}}),{code:"APP_STORE_BINDING_CHANGED"});
});

test("a binding token cannot be used in another Project",{timeout:30000},async t=>{
  const first=await valueFixture(t);const second=await valueFixture(t);const token=(await first.read()).binding.token;
  await assert.rejects(second.invoke("write",{token,value:{name:"wrong",count:1}}),{code:"APP_STORE_BINDING_CHANGED"});
});

test("a read and its binding token remain consistent across a rebinding attempt",{timeout:30000},async t=>{
  const f=await valueFixture(t);const {withSharedStoreLock}=await import("../src/project/shared-store-lock.js");
  const {FilesystemJsonValueStoreFactory}=await import("../src/data/extensions/filesystem-json-valuestore/index.js");
  let release!:()=>void,reached!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve});const entered=new Promise<void>(resolve=>{reached=resolve});const owned=ownOperations([f.fixture],()=>release());
  const original=FilesystemJsonValueStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemJsonValueStoreFactory.prototype,"openExisting",async function(...args:Parameters<typeof original>){const store=await original.apply(this,args);const get=store.get.bind(store);store.get=async(...a)=>{reached();await barrier;return get(...a)};return store;});
  const reading=owned.track(f.read());await waitForTestState(entered,"Store read entry",t.signal);
  let switched=false;
  const switching=owned.track(f.configureApp(f.context,"example.app",{store:"second"}).then(()=>{switched=true;}));
  await assert.rejects(withSharedStoreLock(f.fixture.root,async()=>{},AbortSignal.timeout(300)),{name:"TimeoutError"});
  assert.equal(switched,false,"configure must not complete while the read is in flight");
  assert.equal((await f.readAppState(f.project)).installations["example.app"]!.config.store,"first");
  release();const fromA=await reading;assert.deepEqual(fromA.row?.value,{name:"old",count:1});
  await switching;assert.equal(switched,true);
  await assert.rejects(f.invoke("write",{token:fromA.binding.token,value:{name:"wrong",count:1}}),{code:"APP_STORE_BINDING_CHANGED"});
});

test("a captured Store error can be handled by the App and followed by a successful write", {timeout:30000}, async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  assert.equal(await f.invoke("caught",{token,value:{name:"recovered",count:2}}),"recovered");
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"recovered",count:2});
});

test("an unobserved rejected Store write fails the operation", {timeout:30000}, async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  await assert.rejects(f.invoke("unhandled",{token,value:{name:"duplicate",count:2}}),{code:"ALREADY_EXISTS"});
});

test("a chained catch can handle a Store error",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  assert.equal(await f.invoke("caughtchain",{token,value:{name:"duplicate",count:2}}),true);
});

for (const operation of ["asyncrethrow", "asyncreject"] as const) test(`${operation} cannot hide a Store rejection`,{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  await assert.rejects(f.invoke(operation,{token,value:{name:"duplicate",count:2}}),{code:"ALREADY_EXISTS"});
});

test("an asynchronous catch can recover from a Store rejection",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  assert.equal(await f.invoke("asyncrecover",{token,value:{name:"duplicate",count:2}}),"started");
});

for (const operation of ["branchfinally","branchthen","branchrethrow"] as const) test(`${operation} preserves an unhandled derived rejection`,{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  await assert.rejects(f.invoke(operation,{token,value:{name:"duplicate",count:2}}),{code:"ALREADY_EXISTS"});
});

test("each rejected branch can recover independently",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  assert.equal(await f.invoke("branchhandled",{token,value:{name:"duplicate",count:2}}),"started");
});

for(const mode of ["all","resolve","async"])test(`native ${mode} preserves success, recovery and unhandled failure`,{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  const input={mode,token,value:{name:"new",count:2}};
  assert.equal(await f.invoke("native",{...input,id:"new"}),"started");
  assert.equal(await f.invoke("native",{...input,recover:true}),"recovered");
  await assert.rejects(f.invoke("native",input),{code:"ALREADY_EXISTS"});
});

for (const mode of ["all", "async"]) for (const outcome of ["recover", "throw", "reject"]) {
  test(`native ${mode} waits for delayed ${outcome} before returning and releasing the lock`, {timeout:30000}, async t => {
    const f = await valueFixture(t);
    const token = (await f.read()).binding.token;
    let release!: () => void;
    let entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    Object.assign(globalThis, {__issue137RecoveryBarrier:barrier, __issue137RecoveryEntered:entered});
    const owned = ownOperations([f.fixture], release, () => {
      delete (globalThis as Record<string,unknown>).__issue137RecoveryBarrier;
      delete (globalThis as Record<string,unknown>).__issue137RecoveryEntered;
    });
    let completed = false;
    let configured = false;
    try {
      const result = owned.track(f.invoke("nativebarrier", {mode, outcome, token, value:{name:"duplicate",count:2}})
        .then(value => { completed = true; return {value}; }, error => { completed = true; return {error}; }));
      await waitForTestState(reached, "native recovery entry", t.signal);
      const switching = owned.track(f.configureApp(f.context, "example.app", {store:"second"}).then(() => { configured = true; }));
      const {withSharedStoreLock} = await import("../src/project/shared-store-lock.js");
      await assert.rejects(withSharedStoreLock(f.fixture.root, async () => {}, AbortSignal.timeout(300)), {name:"TimeoutError"});
      assert.equal(completed, false);
      assert.equal(configured, false);
      release();
      const settled = await result;
      if (outcome === "recover") assert.deepEqual(settled, {value:"started"});
      else assert.equal("error" in settled && settled.error.code, "ALREADY_EXISTS");
      await switching;
      assert.equal(configured, true);
    } finally {
      await owned.cleanup();
    }
  });
}

for (const failure of ["missing notification", "cancelled wait"] as const) {
  test(`recovery cleanup finishes after ${failure}`, {timeout:30000}, async t => {
    let directory!: string;
    await t.test("controlled recovery wait", async child => {
      const f = await valueFixture(child);
      directory = f.fixture.directory;
      const token = (await f.read()).binding.token;
      let release!: () => void, actualEntry!: () => void;
      const barrier = new Promise<void>(resolve => { release = resolve; });
      const actuallyEntered = new Promise<void>(resolve => { actualEntry = resolve; });
      // Observe the real recovery callback but deliberately omit the notification
      // consumed by the test wait. No product failure or scheduling delay is faked.
      const missing = new Promise<void>(() => {});
      Object.assign(globalThis, {__issue137RecoveryBarrier:barrier, __issue137RecoveryEntered:actualEntry});
      const owned = ownOperations([f.fixture], release, () => {
        delete (globalThis as Record<string,unknown>).__issue137RecoveryBarrier;
        delete (globalThis as Record<string,unknown>).__issue137RecoveryEntered;
      });
      let completed = false;
      const operation = owned.track(f.invoke("nativebarrier", {mode:"all", outcome:"recover", token, value:{name:"duplicate",count:2}})
        .then(value => { completed = true; return value; }));
      try {
        await waitForTestState(actuallyEntered, "actual recovery callback", child.signal);
        assert.equal(completed, false);
        const controller = new AbortController();
        const waiting = waitForTestState(missing, "deliberately omitted recovery notification", AbortSignal.any([child.signal, controller.signal]), 25);
        if (failure === "cancelled wait") controller.abort(new Error("controlled cancellation"));
        await assert.rejects(waiting, failure === "cancelled wait" ? /controlled cancellation/ : {code:"TEST_STATE_TIMEOUT"});
      } finally { await owned.cleanup(); }
      assert.equal(await operation, "started");
      assert.equal(completed, true);
      assert.equal("__issue137RecoveryEntered" in globalThis, false);
      assert.equal("__issue137RecoveryBarrier" in globalThis, false);
      const {withSharedStoreLock} = await import("../src/project/shared-store-lock.js");
      await withSharedStoreLock(f.fixture.root, async () => {}, AbortSignal.timeout(5000));
      await f.configureApp(f.context, "example.app", {store:"second"});
    });
    const {stat} = await import("node:fs/promises");
    await assert.rejects(stat(directory), {code:"ENOENT"});
  });
}

test("overlapping App scopes remain independent when one closes before the other fails", {timeout:30000}, async t => {
  const first = await valueFixture(t);
  const second = await valueFixture(t);
  const firstToken = (await first.read()).binding.token;
  const secondToken = (await second.read()).binding.token;
  let releaseFirst!: () => void, releaseSecond!: () => void;
  let firstEntered!: () => void, secondEntered!: () => void;
  const barriers = {
    first: new Promise<void>(resolve => { releaseFirst = resolve; }),
    second: new Promise<void>(resolve => { releaseSecond = resolve; })
  };
  const bothEntered = Promise.all([
    new Promise<void>(resolve => { firstEntered = resolve; }),
    new Promise<void>(resolve => { secondEntered = resolve; })
  ]);
  Object.assign(globalThis, {
    __issue137RecoveryBarriers: barriers,
    __issue137RecoveryEntered: (key:string) => key === "first" ? firstEntered() : secondEntered()
  });
  const owned = ownOperations([first.fixture, second.fixture], () => { releaseFirst(); releaseSecond(); }, () => {
    delete (globalThis as Record<string,unknown>).__issue137RecoveryBarriers;
    delete (globalThis as Record<string,unknown>).__issue137RecoveryEntered;
  });
  try {
    const successful = owned.track(first.invoke("nativebarrier", {key:"first", mode:"all", outcome:"recover", token:firstToken, value:{name:"duplicate",count:2}}));
    const failing = owned.track(second.invoke("nativebarrier", {key:"second", mode:"async", outcome:"throw", token:secondToken, value:{name:"duplicate",count:2}})
      .then(value => ({value}), error => ({error})));
    await waitForTestState(bothEntered, "both recovery entries", t.signal);
    releaseFirst();
    assert.equal(await successful, "started");
    const {withSharedStoreLock} = await import("../src/project/shared-store-lock.js");
    await assert.rejects(withSharedStoreLock(second.fixture.root, async () => {}, AbortSignal.timeout(300)), {name:"TimeoutError"});
    releaseSecond();
    const settled = await failing;
    assert.equal("error" in settled && settled.error.code, "ALREADY_EXISTS");
  } finally {
    await owned.cleanup();
  }
});

test("an unhandled Promise branch drains the failing write before reconfiguration",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  const {FilesystemJsonValueStoreFactory}=await import("../src/data/extensions/filesystem-json-valuestore/index.js");
  let release!:()=>void,started!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve});const entered=new Promise<void>(resolve=>{started=resolve});const owned=ownOperations([f.fixture],()=>release());
  const original=FilesystemJsonValueStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemJsonValueStoreFactory.prototype,"openExisting",async function(...args:Parameters<typeof original>){
    const store=await original.apply(this,args);const create=store.create.bind(store);
    store.create=async(...a)=>{started();await barrier;return create(...a);};return store;
  });
  const result=owned.track(f.invoke("branchfinally",{token,value:{name:"duplicate",count:2}}).then(()=>undefined,error=>error));await waitForTestState(entered,"Store create entry",t.signal);
  let configured=false;const switching=owned.track(f.configureApp(f.context,"example.app",{store:"second"}).then(()=>{configured=true;}));
  const {withSharedStoreLock}=await import("../src/project/shared-store-lock.js");
  await assert.rejects(withSharedStoreLock(f.fixture.root,async()=>{},AbortSignal.timeout(300)),{name:"TimeoutError"});
  assert.equal(configured,false);release();assert.equal((await result as {code?:string})?.code,"ALREADY_EXISTS");await switching;assert.equal(configured,true);
});

test("a fulfillment-only chain does not hide an unobserved Store rejection",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  await assert.rejects(f.invoke("unhandledchain",{token,value:{name:"duplicate",count:2}}),{code:"ALREADY_EXISTS"});
});

test("an unobserved finally chain does not hide a Store rejection",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  await assert.rejects(f.invoke("unhandledfinally",{token,value:{name:"duplicate",count:2}}),{code:"ALREADY_EXISTS"});
});

test("a backend rejection is not reported as success when it throws undefined",{timeout:30000},async t=>{
  const f=await valueFixture(t);let rejected=false;
  try {await f.invoke("throwundefined",{});} catch(error) {rejected=true;assert.equal(error,undefined);}
  assert.equal(rejected,true);
});

test("shared Store handles cannot be reused after the operation", {timeout:30000}, async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  try {await f.invoke("leak",{token});const leaked=(globalThis as Record<string,unknown>).__issue137LeakedStore as {get:(context:object,id:string)=>Promise<unknown>};assert.throws(()=>leaked.get({},"one"),{code:"APP_OPERATION_CLOSED"});}
  finally {delete (globalThis as Record<string,unknown>).__issue137LeakedStore;}
});

test("a binding token stays stale after A-to-B-to-A", {timeout:30000}, async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  await f.configureApp(f.context,"example.app",{store:"second"});await f.configureApp(f.context,"example.app",{store:"first"});
  await assert.rejects(f.invoke("write",{token,value:{name:"wrong",count:0}}),{code:"APP_STORE_BINDING_CHANGED"});
});

test("an invalid rebind preserves the previous target", {timeout:30000}, async t=>{
  const f=await valueFixture(t);const old=(await f.read()).binding.token;
  await assert.rejects(f.configureApp(f.context,"example.app",{store:"missing"}),{code:"STORE_NOT_FOUND"});
  await f.invoke("write",{token:old,value:{name:"still first",count:2}});
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"still first",count:2});
});

for(const mode of ["fire","firethrow","cancel"] as const) test(`in-flight Store writes retain the lock when backend ${mode} completes`,{timeout:30000},async t=>{
  const f=await valueFixture(t);const {withSharedStoreLock}=await import("../src/project/shared-store-lock.js");
  const {FilesystemJsonValueStoreFactory}=await import("../src/data/extensions/filesystem-json-valuestore/index.js");
  const token=(await f.read()).binding.token;let release!:()=>void,reached!:()=>void;
  const barrier=new Promise<void>(resolve=>{release=resolve});const entered=new Promise<void>(resolve=>{reached=resolve});
  const controller=new AbortController();const owned=ownOperations([f.fixture],()=>{release();controller.abort();});
  const original=FilesystemJsonValueStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemJsonValueStoreFactory.prototype,"openExisting",async function(...args:Parameters<typeof original>){const store=await original.apply(this,args);const upsert=store.upsert!.bind(store);store.upsert=async(...a)=>{reached();await barrier;return upsert(...a)};return store;});
  const pending=owned.track(f.invoke(mode,{token,value:{name:"pending",count:4}},controller.signal));const outcome=pending.then(()=>undefined,error=>error);
  await waitForTestState(entered,"Store write entry",t.signal);if(mode==="cancel")controller.abort();
  await assert.rejects(withSharedStoreLock(f.fixture.root,async()=>{},AbortSignal.timeout(300)),{name:"TimeoutError"});
  release();const result=await outcome;if(mode!=="fire")assert(result);else assert.equal(result,undefined);
  await f.configureApp(f.context,"example.app",{store:"second"});
});

for(const [mode,arg] of [["remove","first"],["model",undefined],["recovery",undefined]] as const) test(`shared App operation excludes ${mode} across processes`,{timeout:45000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;const child=await launchWorker(t,f.fixture.root,"invoke",token,f.fixture.beforeCleanup);assert.equal((await child.next()).event,"locked");
  const w=await launchWorker(t,f.fixture.root,`${mode}-blocked`,arg,f.fixture.beforeCleanup);assert.equal((await w.next()).event,"started");assert.deepEqual(await w.next(),{event:"failed",name:"TimeoutError"});
  child.child.send("release");assert.equal((await child.next()).event,"finished");
  if(mode==="recovery"){const recovery=await launchWorker(t,f.fixture.root,"recovery",undefined,f.fixture.beforeCleanup);assert.equal((await recovery.next()).event,"started");assert.equal((await recovery.next()).event,"recovered");}
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"child",count:7});
});

test("removing and re-registering a Store preserves data but invalidates old tokens",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;await removeBusinessStore({},f.fixture.root,"first");
  await assert.rejects(f.invoke("write",{token,value:{name:"wrong",count:3}}),{code:"STORE_NOT_FOUND"});await f.fixture.createStore("first");
  await assert.rejects(f.invoke("write",{token,value:{name:"wrong",count:3}}),{code:"APP_STORE_BINDING_CHANGED"});
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"old",count:1});
});

test("Settings re-registration assigns a fresh identity and rejects an earlier App write",{timeout:30000},async t=>{
  const f=await valueFixture(t);const first=(await f.read()).binding;
  const {writeFile}=await import("node:fs/promises"),{join}=await import("node:path");
  const {readProjectConfig}=await import("../src/config.js");
  const {readProjectConfigDocument,editableProjectConfigDraft,writeProjectConfigDraft}=await import("../src/config-management.js");
  const globalConfigPath=join(f.fixture.home,"config.json");await writeFile(globalConfigPath,"{}");
  const resolved=await readProjectConfig("test-project",f.fixture.home);
  const initial=await readProjectConfigDocument(resolved.configPath,resolved),binding=initial.raw.dataStores!.first;
  const remove=editableProjectConfigDraft(initial);delete remove.dataStores!.first;
  const removed=await writeProjectConfigDraft({document:initial,expectedRevision:initial.revision,draft:remove,globalConfigPath});
  const recreate=editableProjectConfigDraft(removed);recreate.dataStores!.first=binding;
  const restored=await writeProjectConfigDraft({document:removed,expectedRevision:removed.revision,draft:recreate,globalConfigPath});
  // Identity lives in the binding ledger; re-registration starts a new generation.
  const before=initial.raw.storeBindings?.first?.generation??binding.registrationId,after=restored.raw.storeBindings?.first?.generation;
  assert.ok(after);assert.notEqual(after,before);
  await assert.rejects(f.invoke("write",{token:first.token,value:{name:"wrong",count:3}}),{code:"APP_STORE_BINDING_CHANGED"});
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"old",count:1});
});

test("a new host rejects an old token after same-ID re-registration without intervening App calls",{timeout:30000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;
  await removeBusinessStore({},f.fixture.root,"first");await f.fixture.createStore("first");
  const restarted=await launchWorker(t,f.fixture.root,"replay",token,f.fixture.beforeCleanup);
  assert.deepEqual(await restarted.next(),{event:"failed",code:"APP_STORE_BINDING_CHANGED"});
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"old",count:1});
});

test("terminating a stuck shared App releases the Project lock",{timeout:45000},async t=>{
  const f=await valueFixture(t);const token=(await f.read()).binding.token;const stuck=await launchWorker(t,f.fixture.root,"invoke",token,f.fixture.beforeCleanup);assert.equal((await stuck.next()).event,"locked");
  const blocked=await launchWorker(t,f.fixture.root,"remove-blocked","first",f.fixture.beforeCleanup);assert.equal((await blocked.next()).event,"started");assert.deepEqual(await blocked.next(),{event:"failed",name:"TimeoutError"});
  const exited=new Promise<void>(resolve=>stuck.child.once("exit",()=>resolve()));stuck.child.kill("SIGKILL");await waitForTestState(exited,"terminated worker exit",t.signal);
  const removal=await launchWorker(t,f.fixture.root,"remove","first",f.fixture.beforeCleanup);assert.equal((await removal.next()).event,"started");assert.equal((await removal.next()).event,"removed");
  await f.fixture.createStore("first");
  assert.deepEqual((await f.readData({},f.fixture.root,"first","one")).value,{name:"old",count:1});
});

test("Project Store removal in another process waits for a shared lock",{timeout:30000},async t=>{
  const f=await businessFixture(t);await f.createStore();const holder=await launchWorker(t,f.root,"hold",undefined,f.beforeCleanup);assert.equal((await holder.next()).event,"locked");
  const blocked=await launchWorker(t,f.root,"remove-blocked",undefined,f.beforeCleanup);assert.equal((await blocked.next()).event,"started");assert.deepEqual(await blocked.next(),{event:"failed",name:"TimeoutError"});
  holder.child.send("release");assert.equal((await holder.next()).event,"released");const next=await launchWorker(t,f.root,"remove",undefined,f.beforeCleanup);assert.equal((await next.next()).event,"started");assert.equal((await next.next()).event,"removed");
});

async function dataFixture(t: import("node:test").TestContext) {
  const { writeFile, mkdir } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { configureApp, installApp } = await import("../src/app/install.js");
  const { readAppState, writeAppState } = await import("../src/app/state.js");
  const { projectPaths } = await import("../src/project/paths.js");
  const { readBusinessProject } = await import("../src/project/business-stores.js");
  const { invokeAppOperation } = await import("../src/app/backend.js");
  const { writeData, readData } = await import("../src/project/data-service.js");
  type ProjectContext = import("../src/project/resolver.js").ProjectContext;
  const fixture = await businessFixture(t);
  for (const kind of ["concepts", "statements", "procedures", "schemas"]) await mkdir(join(fixture.root, "memory", kind), { recursive: true });
  await fixture.createStore("files", "record.json", "data");
  await writeData({}, fixture.root, "files", "one.json", "create", { kind: "value", value: { name: "first", count: 1 } });
  const root = join(fixture.directory, "data-app"); await mkdir(root);
  const manifest = appManifestSchema.parse({ schemaVersion: 1, id: "example.data", name: "Example", version: "1.0.0", description: "Example", projectStores: [{ key: "files", model: "record.json", kind: "DataStore", configKey: "store" }], backend: { entry: "backend.mjs", operations: { read: "read", write: "write", broken: "write", appendfail: "write", streamunhandled:"read", streamcaught:"read", streamresponse:"read", streammode:"read", streamwrite:"read", streampartial:"read", streamcancel:"read" } } });
  await writeFile(join(root, "app.json"), JSON.stringify(manifest));
  await writeFile(join(root, "backend.mjs"), `export default {operations:{
    read:{kind:'read',execute:async ctx=>{const binding=await ctx.getProjectStoreBinding('files');const store=await ctx.getStore('files',{expectedBinding:binding.token});const item=await store.get({},'one.json');const text=await new Response(item.data.payload.content.stream()).text();return {token:binding.token,value:JSON.parse(text)};}},
    streamunhandled:{kind:'read',execute:async ctx=>{const b=await ctx.getProjectStoreBinding('files');const s=await ctx.getStore('files',{expectedBinding:b.token});const item=await s.get({},'one.json');item.data.payload.content.stream();return 'started';}},
    streamcaught:{kind:'read',execute:async ctx=>{const b=await ctx.getProjectStoreBinding('files');const s=await ctx.getStore('files',{expectedBinding:b.token});const item=await s.get({},'one.json');try {await item.data.payload.content.stream().getReader().read();} catch(e) {if(e.message!=='read failure')throw e;return 'recovered';}}},
    streamresponse:{kind:'read',execute:async ctx=>{const b=await ctx.getProjectStoreBinding('files');const s=await ctx.getStore('files',{expectedBinding:b.token});const item=await s.get({},'one.json');try {await new Response(item.data.payload.content.stream()).text();} catch(e) {if(e.message!=='read failure')throw e;return 'recovered';}}},
    streammode:{kind:'read',execute:async(ctx,input)=>{const b=await ctx.getProjectStoreBinding('files');const s=await ctx.getStore('files',{expectedBinding:b.token});const item=await s.get({},'one.json');let stream=item.data.payload.content.stream();try {if(input.mode==='tee')stream=stream.tee()[0];if(input.mode==='through')stream=stream.pipeThrough(new TransformStream());if(input.mode==='pipe')await stream.pipeTo(new WritableStream({write(){}}));else if(input.mode==='values')for await(const _ of stream.values()){}else for await(const _ of stream){}return 'complete';} catch(e){if(!input.recover)throw e;if(e.message!=='read failure')throw e;return 'recovered';}}},
    streamwrite:{kind:'read',execute:async(ctx,input)=>{const s=await ctx.getStore('files',{expectedBinding:input.token});if(input.method==='delete')return s.delete({},'one.json');const data={id:input.method==='create'?'new.json':'one.json',model:'record.json',payload:{contentType:'application/json',content:{stream:()=>{globalThis.__issue137Streams++;return new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('{}'));c.close();}});}}}};return s[input.method]({},data);}},
    streampartial:{kind:'read',execute:async(ctx,input)=>{const b=await ctx.getProjectStoreBinding('files');const s=await ctx.getStore('files',{expectedBinding:b.token});const item=await s.get({},'one.json');const reader=item.data.payload.content.stream().getReader();await reader.read();if(input.recover){try{await reader.read();}catch(e){if(e.message!=='later read failure')throw e;return 'recovered';}}return 'started';}},
    streamcancel:{kind:'read',execute:async(ctx,input)=>{const b=await ctx.getProjectStoreBinding('files');const s=await ctx.getStore('files',{expectedBinding:b.token});const item=await s.get({},'one.json');const stream=item.data.payload.content.stream();if(input.prefetch)await new Promise(resolve=>setImmediate(resolve));try{await(input.reader?stream.getReader().cancel():stream.cancel());return 'cancelled';}catch(error){if(!input.recover)throw error;if(error.message!=='cancel failure')throw error;return 'recovered';}}},
    write:{kind:'write',execute:async(ctx,input)=>{const store=await ctx.getStore('files',{expectedBinding:input.token});const bytes=new TextEncoder().encode(JSON.stringify(input.value));await store.update({}, {id:'one.json',model:'record.json',payload:{contentType:'application/json',content:{stream:()=>new ReadableStream({start(c){c.enqueue(bytes);c.close();}})}}});}},
    broken:{kind:'write',execute:async(ctx,input)=>{const store=await ctx.getStore('files',{expectedBinding:input.token});await store.update({}, {id:'one.json',model:'record.json',payload:{contentType:'application/json',content:{stream:()=>new ReadableStream({pull(c){c.error(new Error('input failure'));}})}}});}},
    appendfail:{kind:'write',execute:async(ctx,input)=>{const store=await ctx.getStore('files',{expectedBinding:input.token});await store.append({}, {id:'one.json',model:'record.json',payload:{contentType:'application/json',content:{stream:()=>{globalThis.__issue137Streams++;let count=0;return new ReadableStream({pull(c){if(count++===0)c.enqueue(new TextEncoder().encode('x'));else c.error(new Error('append input failure'));}});}}}});}}
  }};`);
  const project = { name: "test-project", paths: projectPaths(fixture.root), memoryRoot: join(fixture.root, "memory"), config: await readBusinessProject(fixture.root) } as AppProject;
  const context = { primary: project, home: fixture.home } as ProjectContext;
  await installApp(context, root, { store: "files" });
  const state = await readAppState(project); state.installations["example.data"]!.enabled = true; await writeAppState(project, state);
  return { fixture, project, context, configureApp, invokeAppOperation, readData };
}

test("App reads and updates an existing Project DataStore",{timeout:30000},async t=>{
  const {project,fixture,invokeAppOperation,readData}=await dataFixture(t);
  const loaded=await invokeAppOperation(project,"example.data","read",{}) as {token:string;value:unknown};
  assert.deepEqual(loaded.value,{name:"first",count:1});
  await invokeAppOperation(project,"example.data","write",{token:loaded.token,value:{name:"second",count:2}});
  assert.deepEqual((await readData({},fixture.root,"files","one.json")).value,{name:"second",count:2});
  const {execFileSync}=await import("node:child_process");const {resolve}=await import("node:path");
  execFileSync(process.execPath,[resolve("dist/cli.js"),"--project","test-project","data","update","one.json","--store","files","--value",'{"name":"cli","count":3}',"--output","json"],{cwd:fixture.cwd,env:{...process.env,MEMSPHERE_HOME:fixture.home},encoding:"utf8"});
  assert.deepEqual((await invokeAppOperation(project,"example.data","read",{}) as {value:unknown}).value,{name:"cli",count:3});
});

for (const operation of ["streamunhandled", "streamcaught", "streamresponse"] as const) test(`DataStore output stream ${operation} preserves failure observation`,{timeout:30000},async t=>{
  const {project,invokeAppOperation}=await dataFixture(t);
  const {FilesystemDataStoreFactory}=await import("../src/data/extensions/filesystem-datastore/index.js");
  const original=FilesystemDataStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemDataStoreFactory.prototype,"openExisting",async function(...args:Parameters<typeof original>){
    const store=await original.apply(this,args);if(args[1]!=="files")return store;const get=store.get.bind(store);
    store.get=async(...a)=>{const item=await get(...a);if(item)item.data.payload.content.stream=()=>new ReadableStream({pull(c){c.error(new Error("read failure"));}});return item;};
    return store;
  });
  if(operation==="streamunhandled") await assert.rejects(invokeAppOperation(project,"example.data",operation,{}),/read failure/);
  else assert.equal(await invokeAppOperation(project,"example.data",operation,{}),"recovered");
});

for(const mode of ["pipe","iterator","values","tee","through"] as const) test(`DataStore ${mode} consumption preserves success and error recovery`,{timeout:30000},async t=>{
  const {project,invokeAppOperation}=await dataFixture(t);
  assert.equal(await invokeAppOperation(project,"example.data","streammode",{mode,recover:false}),"complete");
  const {FilesystemDataStoreFactory}=await import("../src/data/extensions/filesystem-datastore/index.js");
  const original=FilesystemDataStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemDataStoreFactory.prototype,"openExisting",async function(...args:Parameters<typeof original>){
    const store=await original.apply(this,args);if(args[1]!=="files")return store;const get=store.get.bind(store);
    store.get=async(...a)=>{const item=await get(...a);if(item)item.data.payload.content.stream=()=>new ReadableStream({pull(c){c.error(new Error("read failure"));}});return item;};return store;
  });
  assert.equal(await invokeAppOperation(project,"example.data","streammode",{mode,recover:true}),"recovered");
  await assert.rejects(invokeAppOperation(project,"example.data","streammode",{mode,recover:false}),/read failure/);
});

for(const recover of [false,true]) test(`a later DataStore stream failure is ${recover?"recovered when caught":"reported after a partial read"}`,{timeout:30000},async t=>{
  const {project,invokeAppOperation}=await dataFixture(t);
  const {FilesystemDataStoreFactory}=await import("../src/data/extensions/filesystem-datastore/index.js");
  const original=FilesystemDataStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemDataStoreFactory.prototype,"openExisting",async function(...args:Parameters<typeof original>){
    const store=await original.apply(this,args);if(args[1]!=="files")return store;const get=store.get.bind(store);
    store.get=async(...a)=>{const item=await get(...a);if(item)item.data.payload.content.stream=()=>{let count=0;return new ReadableStream({pull(c){if(count++===0)c.enqueue(new Uint8Array([1]));else c.error(new Error("later read failure"));}});};return item;};return store;
  });
  if(recover)assert.equal(await invokeAppOperation(project,"example.data","streampartial",{recover}),"recovered");
  else await assert.rejects(invokeAppOperation(project,"example.data","streampartial",{recover}),/later read failure/);
});

for (const reader of [false, true]) for (const outcome of ["success", "recover", "unhandled", "prefetch"]) {
  test(`DataStore ${reader ? "reader.cancel" : "stream.cancel"} handles ${outcome} and releases its lock`, {timeout:30000}, async t => {
    const f = await dataFixture(t);
    const {FilesystemDataStoreFactory} = await import("../src/data/extensions/filesystem-datastore/index.js");
    const original = FilesystemDataStoreFactory.prototype.openExisting;
    t.mock.method(FilesystemDataStoreFactory.prototype, "openExisting", async function(...args:Parameters<typeof original>) {
      const store = await original.apply(this, args);
      if (args[1] !== "files") return store;
      const get = store.get.bind(store);
      store.get = async (...a) => {
        const item = await get(...a);
        if (item) item.data.payload.content.stream = () => new ReadableStream({
          start(controller) {
            if (outcome === "prefetch") controller.error(new Error("cancel failure"));
            else controller.enqueue(new Uint8Array([1]));
          },
          cancel() { if (outcome !== "success") throw new Error("cancel failure"); }
        });
        return item;
      };
      return store;
    });
    const invocation = f.invokeAppOperation(f.project, "example.data", "streamcancel", {reader, prefetch:outcome === "prefetch", recover:outcome === "recover" || outcome === "prefetch"});
    if (outcome === "unhandled") await assert.rejects(invocation, /cancel failure/);
    else assert.equal(await invocation, outcome === "success" ? "cancelled" : "recovered");
    await f.configureApp(f.context, "example.data", {store:"files"});
  });
}

test("an unfinished output stream keeps reconfiguration waiting until it settles",{timeout:30000},async t=>{
  const {project,context,configureApp,invokeAppOperation,fixture}=await dataFixture(t);
  const {FilesystemDataStoreFactory}=await import("../src/data/extensions/filesystem-datastore/index.js");
  let release!:()=>void,started!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve});const entered=new Promise<void>(resolve=>{started=resolve});const owned=ownOperations([fixture],()=>release());
  const original=FilesystemDataStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemDataStoreFactory.prototype,"openExisting",async function(...args:Parameters<typeof original>){
    const store=await original.apply(this,args);if(args[1]!=="files")return store;const get=store.get.bind(store);
    store.get=async(...a)=>{const item=await get(...a);if(item)item.data.payload.content.stream=()=>new ReadableStream({async pull(c){started();await barrier;c.close();}});return item;};return store;
  });
  const running=owned.track(invokeAppOperation(project,"example.data","streamunhandled",{}));await waitForTestState(entered,"output stream entry",t.signal);
  let configured=false;const switching=owned.track(configureApp(context,"example.data",{store:"files"}).then(()=>{configured=true;}));
  const {withSharedStoreLock}=await import("../src/project/shared-store-lock.js");
  await assert.rejects(withSharedStoreLock(project.paths.root,async()=>{},AbortSignal.timeout(300)),{name:"TimeoutError"});
  assert.equal(configured,false);release();assert.equal(await running,"started");await switching;assert.equal(configured,true);
});

test("a failing DataStore replacement stream preserves the original record",{timeout:30000},async t=>{
  const {project,fixture,invokeAppOperation,readData}=await dataFixture(t);
  const loaded=await invokeAppOperation(project,"example.data","read",{}) as {token:string};
  await assert.rejects(invokeAppOperation(project,"example.data","broken",{token:loaded.token}),/input failure/);
  assert.deepEqual((await readData({},fixture.root,"files","one.json")).value,{name:"first",count:1});
});

test("a stale DataStore token is rejected before consuming the input stream",{timeout:30000},async t=>{
  const {project,invokeAppOperation}=await dataFixture(t);
  (globalThis as Record<string,unknown>).__issue137Streams=0;
  try {
    await assert.rejects(invokeAppOperation(project,"example.data","appendfail",{token:"stale"}),{code:"APP_STORE_BINDING_CHANGED"});
    assert.equal((globalThis as Record<string,unknown>).__issue137Streams,0);
  } finally {delete (globalThis as Record<string,unknown>).__issue137Streams;}
});

for(const method of ["create","update","append","delete"] as const) test(`DataStore ${method} rejects missing and stale tokens before effects`,{timeout:30000},async t=>{
  const {project,fixture,context,configureApp,invokeAppOperation,readData}=await dataFixture(t);
  await fixture.createStore("other-files","record.json","data");
  const token=(await invokeAppOperation(project,"example.data","read",{}) as {token:string}).token;
  (globalThis as Record<string,unknown>).__issue137Streams=0;
  try {
    await assert.rejects(invokeAppOperation(project,"example.data","streamwrite",{method}),{code:"APP_STORE_BINDING_CHANGED"});
    await configureApp(context,"example.data",{store:"other-files"});
    await assert.rejects(invokeAppOperation(project,"example.data","streamwrite",{method,token}),{code:"APP_STORE_BINDING_CHANGED"});
    assert.equal((globalThis as Record<string,unknown>).__issue137Streams,0);
    assert.deepEqual((await readData({},fixture.root,"files","one.json")).value,{name:"first",count:1});
    await assert.rejects(readData({},fixture.root,"other-files",method==="create"?"new.json":"one.json"),{code:"NOT_FOUND"});
  } finally {delete (globalThis as Record<string,unknown>).__issue137Streams;}
});

test("append failure consumes its input once and releases the binding lock",{timeout:30000},async t=>{
  const {project,fixture,context,configureApp,invokeAppOperation}=await dataFixture(t);
  const {join}=await import("node:path");const {readFile}=await import("node:fs/promises");
  const loaded=await invokeAppOperation(project,"example.data","read",{}) as {token:string};
  const file=join(fixture.root,"data","files","one.json");const before=await readFile(file,"utf8");
  (globalThis as Record<string,unknown>).__issue137Streams=0;
  try {
    await assert.rejects(invokeAppOperation(project,"example.data","appendfail",{token:loaded.token}),/append input failure/);
    assert.equal((globalThis as Record<string,unknown>).__issue137Streams,1);assert((await readFile(file,"utf8")).startsWith(before));
    await configureApp(context,"example.data",{store:"files"});
  } finally {delete (globalThis as Record<string,unknown>).__issue137Streams;}
});

test("an App bound to a StoreSet Store keeps its token across a repeated activation and loses it after re-activation",{timeout:30000},async t=>{
  const f=await valueFixture(t);
  const {activateDefaultContextControl}=await import("../src/project/store-sets/bootstrap.js");
  const {previewStoreSet,executeStoreSet}=await import("../src/project/store-sets/activation.js");
  const {createActivationDeps}=await import("../src/project/store-sets/runtime-deps.js");
  const {inspectModelArtifactTarget}=await import("../src/project/model-artifact.js");
  const root=f.fixture.root,deps=createActivationDeps();
  await activateDefaultContextControl(root,{writer:"project-create"});
  const apply=async(request:Parameters<typeof previewStoreSet>[2])=>{const {preview}=await previewStoreSet({},root,request,deps);return executeStoreSet({},root,request,preview.digest,deps);};
  await executeStoreSet({},root,{kind:"create",storeSetId:"biz",definition:{template:{factory:"memsphere/filesystem-json",model:"record.json",config:{directory:"data/{{name}}"}},members:{"biz/expenses":{name:"biz-expenses"}}}},undefined,deps);
  await apply({kind:"activate",storeSetId:"biz"});
  await f.configureApp(f.context,"example.app",{store:"biz/expenses"});
  const first=await f.read();
  await f.invoke("write",{token:first.binding.token,value:{name:"kept",count:1}});
  const target=(await inspectModelArtifactTarget(root,"biz/expenses")).target.fingerprint;
  // Repeating the same activation is a no-op: the token and frozen Procedure targets stay valid.
  await apply({kind:"activate",storeSetId:"biz"});
  assert.equal((await f.read()).binding.token,first.binding.token);
  assert.equal((await inspectModelArtifactTarget(root,"biz/expenses")).target.fingerprint,target);
  // Deactivating and activating again rebinds the same location under a new generation.
  await apply({kind:"deactivate",storeSetId:"biz"});
  await apply({kind:"activate",storeSetId:"biz"});
  await assert.rejects(f.invoke("write",{token:first.binding.token,value:{name:"stale",count:2}}),{code:"APP_STORE_BINDING_CHANGED"});
  assert.notEqual((await inspectModelArtifactTarget(root,"biz/expenses")).target.fingerprint,target,"frozen Procedure targets see the change");
  const again=await f.read();assert.notEqual(again.binding.token,first.binding.token);
  assert.deepEqual(again.row?.value,{name:"kept",count:1},"the data itself is untouched");
});
