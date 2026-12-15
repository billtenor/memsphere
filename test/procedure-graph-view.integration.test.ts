import assert from "node:assert/strict";
import test from "node:test";



import { businessFixture } from "./helpers/business-data.js";
import { openContextControl } from "../src/project/context-control.js";



import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { openNewContextControl } from "./helpers/context-control.js";
import { contextRunDetailPayload, lazyRunPayload } from "../src/context_control/view.js";

test("graph overview reads neither artifact bodies nor reviews", async t=>{
  const f=await businessFixture(t,{}),service=(await openNewContextControl(f.root));
  const procedure:GraphProcedureMemory={tag:"!procedure",syntax:graphMemorySyntax,names:["lazy-graph"],mode:"graph",defines:["Lazy overview"],actions:[{tag:"!action",id:"A",description:"Prepare",dependencies:[{tag:"!dependency",from:"START"}],artifact:{name:"Result",model:{definedBy:"raw.json",definition:"{}"},payload:{contentType:"text/plain"}}}]};
  const run=await service.withGraph(async g=>{const started=await g.start({name:"Lazy",procedure,controlPlane:{runner:{permissions:["artifact.read","artifact.submit"]},actors:{},acpProviders:{}}});await g.enter(started.run.id,started.steps[0].id);await g.report(started.run.id,started.steps[0].id,{text:"body must stay lazy"});return started.run;});
  const savedArtifact=service.stores.artifact.get,savedReview=service.stores.review.list;
  service.stores.artifact.get=async()=>{throw Error("unexpected artifact read");};
  service.stores.review.list=async()=>{throw Error("unexpected review enumeration");};
  try{const view=await service.viewProjection(run.id,"overview");assert.ok(view);assert.equal(view.steps[0].status,"done");assert.deepEqual(view.artifacts,[]);assert.deepEqual(view.reviews,[]);assert.equal(view.steps[0].reviewRounds,undefined);}
  finally{service.stores.artifact.get=savedArtifact;service.stores.review.list=savedReview;}
  const detail=await service.viewProjection(run.id,"action","A");assert.equal(detail?.artifacts.length,1);assert.equal(detail?.artifacts[0].content,undefined);assert.deepEqual(detail?.reviews,[]);
});
test("the lazy overview names the frozen participants without exposing the permission configuration", async t=>{
  const f=await businessFixture(t,{}),service=(await openNewContextControl(f.root));
  const procedure:GraphProcedureMemory={tag:"!procedure",syntax:graphMemorySyntax,names:["named"],mode:"graph",defines:["Named participants"],actions:[{tag:"!action",id:"A",description:"Prepare",dependencies:[{tag:"!dependency",from:"START"}],artifact:{name:"Result",model:{definedBy:"raw.json",definition:"{}"},payload:{contentType:"text/plain"}}}]};
  const agent={kind:"agent" as const,name:"Claude 验收",permissions:["artifact.read" as const,"decision.assess" as const],agent:{provider:"claude",providerType:"claude" as const,command:process.execPath,args:[],env:{},startupTimeoutMs:10000,idleTimeoutMs:10000,maxRuntimeMs:null}};
  const run=await service.withGraph(g=>g.start({name:"Named",procedure,controlPlane:{runner:{permissions:["artifact.read","artifact.submit"]},actors:{claude:agent},acpProviders:{}}}));
  const projection=(await service.viewProjection(run.run.id,"overview"))!;
  const payload=lazyRunPayload(await contextRunDetailPayload(projection,true,{surface:"overview"}));
  assert.deepEqual(payload.context.run.participantNames,{claude:"Claude 验收"});
  assert.equal(JSON.stringify(payload).includes("permissionConfig"),false);
  assert.equal(JSON.stringify(payload).includes("artifact.read"),false);
});
