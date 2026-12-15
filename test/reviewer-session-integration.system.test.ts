import { formatCliCommand } from "../src/prompts/cli-command.js";
import { graphReviewId } from "../src/context_control/graph-review.js";
import { buildArtifactReviewerPrompt } from "../src/acp/prompt.js";
import { openBusinessStore } from "../src/project/business-stores.js";
import { bytesContent } from "../src/data/extensions/shared/payload.js";
import assert from "node:assert/strict";
import test from "node:test";
import crossSpawn from "cross-spawn";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { openContextControl } from "../src/project/context-control.js";
import { assertWindowsPrerequisites } from "../src/windows-prerequisites.js";
import { sharedAgentReviewCliRuntime } from "./helpers/agent-review-cli-runtime.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import { reviewerEvidenceFixture, reviseEvidence } from "./helpers/reviewer-evidence.js";
import * as reviews from "../src/context_control/review-repository.js";
import { runGit, gitOutput } from "../src/git.js";
import { GraphRuntime } from "../src/context_control/graph-runtime.js";
import { currentReviewNode, reviewNodeProgress } from "../src/review-nodes.js";
const entrypoint = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function evidenceFixture(t: test.TestContext, businessBody?: string, extraSources: string[] = []) {
  const fixture = await reviewerEvidenceFixture(t, businessBody, extraSources), { attempt } = fixture;
  const runtime = await sharedAgentReviewCliRuntime(entrypoint); t.after(() => runtime.cleanup());
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MEMSPHERE_")));
  Object.assign(env, fixture.session);
  async function cli(args: string[], changes: NodeJS.ProcessEnv = {}, cwd = attempt) {
    const r = crossSpawn.sync(runtime.launcherPath, args, { env: { ...env, ...changes }, cwd, encoding: "utf8", timeout: 20000, maxBuffer: 2_000_000 });
    assert.ifError(r.error);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }
  return { ...fixture, runtime, env, cli };
}

async function shellWithWrongGlobalCli(f: Awaited<ReturnType<typeof evidenceFixture>>) {
  const wrongBin=join(f.f.directory,'wrong-global');await mkdir(wrongBin);await writeFile(join(wrongBin,'memsphere'),'#!/bin/sh\necho WRONG_GLOBAL_CLI >&2\nexit 93\n');await chmod(join(wrongBin,'memsphere'),0o700);
  const quote=(s:string)=>"'"+s.replaceAll("'", "'\"'\"'")+"'";
  const bash=process.platform==='win32'?(await assertWindowsPrerequisites())!.gitBashPath:'bash';
  const posix=(s:string)=>s.replaceAll('\\','/').replace(/^([a-zA-Z]):/,(_,drive:string)=>'/'+drive.toLowerCase());
  const launcher=process.platform==='win32'?join(f.runtime.directory,'memsphere'):f.runtime.launcherPath;
  return (command:string,changes:NodeJS.ProcessEnv={})=>{const r=crossSpawn.sync(bash,['-lc',`export PATH=${quote(posix(wrongBin))}:"$PATH"\n${command}`],{cwd:f.attempt,env:{...f.env,MEMSPHERE_CLI:posix(launcher),...changes},encoding:'utf8',timeout:20000,maxBuffer:2_000_000});assert.ifError(r.error);return r;};
}

test('generated Artifact and External read commands execute inside the restricted launcher', { timeout: 120000 }, async t => {
  const f=await evidenceFixture(t),run=await shellWithWrongGlobalCli(f);
  const wrong=run('memsphere --version');assert.equal(wrong.status,93);assert.match(wrong.stderr,/WRONG_GLOBAL_CLI/);
  const previousShell = process.env.MSYSTEM;
  process.env.MSYSTEM = "MINGW64";
  t.after(() => { if (previousShell === undefined) delete process.env.MSYSTEM; else process.env.MSYSTEM = previousShell; });
  const generatedPrompt=(await buildArtifactReviewerPrompt({context:await reviews.readArtifactReviewForActor(f.input),locale:"zh-CN",promptVersion:"artifact-review-v3",permissionControl:"provider_enforced"})).firstMessage;
  // The first message reads the candidate and its frozen contract; premises are listed with read commands by assignment show.
  const candidateReads=[...generatedPrompt.matchAll(/^- (?:导出全文|冻结契约)：(.+)$/gm)].map(m=>m[1]);
  assert.equal(candidateReads.length,2,"the candidate and its frozen contract have read commands");
  assert.equal(candidateReads.filter(command=>command.includes('run artifact contract show')).length,1);
  const listed=run('"$MEMSPHERE_CLI" run review assignment show');assert.equal(listed.status,0,listed.stderr);assert.doesNotMatch(listed.stderr,/WRONG_GLOBAL_CLI/);
  const premiseReads=[...listed.stdout.matchAll(/^\s+(?:读取：|Read: )(.+)$/gm)].map(m=>m[1]);
  assert.equal(premiseReads.filter(command=>command.includes('run external show')).length,2,"both External references have read commands");
  assert.ok(premiseReads.filter(command=>command.includes('run artifact show')).length>=2,"both Artifact inputs have read commands");
  const generatedReads=[...candidateReads,...premiseReads];
  const missing=run(generatedReads[0],{MEMSPHERE_CLI:""});assert.notEqual(missing.status,0);assert.doesNotMatch(missing.stderr,/WRONG_GLOBAL_CLI/);
  // Generated reads share one launcher template per material kind; run one of each kind.
  const representative=["run artifact contract show","run artifact show","run external show"].map(route=>generatedReads.find(command=>command.includes(route)));
  for(const command of representative){assert.ok(command);const r=run(command+' --output json');assert.equal(r.status,0,command+": "+r.stderr);assert.doesNotMatch(r.stderr,/WRONG_GLOBAL_CLI/);}
});

test('global Project positions work and explicit conflicting identities are rejected', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  // Identity normalization and the full conflict matrix are covered by
  // reviewer-command-policy.unit; this keeps both option positions and the
  // per-occurrence collection that the command tree feeds into it.
  for (const args of [["--project", "test-project", "run", "artifact", "show"], ["run", "artifact", "show", "--project=test-project"]]) {
    const r = await cli([...args, "--run", runId, "--artifact", a.artifact.id, "--output", "json"]);
    assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /fixed requirements/);
  }
  for (const args of [
    ["--project", "other", "run", "artifact", "show"],
    ["run", "artifact", "show", "--project=other", "--project=test-project"],
    ["run", "artifact", "show", "--run", "other"]
  ]) { const r = await cli([...args, "--output", "json"]); assert.notEqual(r.status, 0); assert.equal(r.stdout, ""); assert.match(r.stderr, /REVIEW_IDENTITY_CONFLICT|REVIEW_SESSION_DENIED/); }

});

test('Artifact and External reads reject unrelated branch resources', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  // The Step entry's denial is kept by the packaged argument-transport case; the
  // complete scope matrix is covered by reviewer-resources.integration.
  for (const args of [["run", "artifact", "show", "--artifact", u.artifact.id], ["run", "external", "show", "--external", outside.id]]) {
    const r = await cli([...args, "--output", "json"]); assert.notEqual(r.status, 0); assert.equal(r.stdout, ""); assert.match(r.stderr, /REVIEW_RESOURCE_DENIED/);
  }

});

test('current Project Memory stays distinct from explicit frozen Run Memory', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  const liveMemory = await cli(["memory", "read", "live-evidence", "--output", "json"]); assert.equal(liveMemory.status, 0, liveMemory.stderr); assert.match(liveMemory.stdout, /Current Project auxiliary evidence/);
  const frozenMemory = await cli(["memory", "list", "--run", runId, "--output", "json"]); assert.equal(frozenMemory.status, 0, frozenMemory.stderr); assert.doesNotMatch(frozenMemory.stdout, /live-evidence/);
  const frozenMissing = await cli(["memory", "read", "live-evidence", "--run", runId, "--output", "json"]); assert.notEqual(frozenMissing.status, 0); assert.equal(frozenMissing.stdout, "");

});

test('literal separator and malformed or empty resource arguments retain CLI error semantics', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  const literal = await cli(["memory","read","--output","json","--","--project"]);assert.equal(literal.status,1);assert.equal(literal.stdout,"");assert.doesNotMatch(literal.stderr,/REVIEW_IDENTITY_CONFLICT/);
  const malformed = await cli(["run", "artifact", "show", "--output", "json", "--artifact"]); assert.notEqual(malformed.status, 0); assert.equal(malformed.stdout, ""); assert.match(malformed.stderr, /INVALID_ARGUMENT/);

});

test('Run summaries exclude unrelated data and peer Review details', async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  const summary = await cli(["run", "show", "--output", "json"]); assert.equal(summary.status, 0, summary.stderr); assert.doesNotMatch(summary.stdout, /UNRELATED_SECRET|EXTERNAL_SECRET|reviewConfig|nodeStates/);

});

test('original Human confirmations are readable while current peer drafts are denied', async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  // Confirmation content is covered by reviewer-resources.integration and the
  // generated confirmation read command runs in the PATH replacement case.
  const confirmations=await cli(["run","review","list","--artifact",a.artifact.id,"--output","json"]);assert.equal(confirmations.status,0,confirmations.stderr);assert.equal(JSON.parse(confirmations.stdout).items.length,2);
  const peer=await cli(["run","review","show","--review",graphReviewId(c.step.reviewRounds![0].id,"owner"),"--output","json"]);assert.equal(peer.status,1);assert.equal(peer.stdout,"");assert.match(peer.stderr,/REVIEW_RESOURCE_DENIED/);

});

test('Assignment discovery returns every authorized reference beyond 8 KiB in both languages and formats', { timeout: 120000 }, async t => {
  const longSource = "材料".repeat(1600) + "-end";
  const sources = [longSource, ...Array.from({ length: 7 }, (_, i) => "source-" + i)];
  const { f, cli, outside, u } = await evidenceFixture(t, undefined, sources);
  // JSON facts do not depend on the display language; text output is checked in both.
  await writeFile(join(f.home, "config.json"), JSON.stringify({ language: "zh-CN" }));
  const args = ["run", "review", "assignment", "show"];
  const json = await cli([...args, "--output", "json"]);
  assert.equal(json.status, 0, json.stderr);
  const { references } = JSON.parse(json.stdout) as { references: Array<{ kind: string; id: string; source?: string; readCommand: string }> };
  assert.equal(references.filter(r => r.kind === "external").length, 10);
  assert.equal(references.filter(r => r.kind === "review").length, 4);
  assert.equal(references.filter(r => r.kind === "artifact").length, 3);
  for (const source of sources) assert.ok(references.some(r => r.source === source));
  for (const language of ["zh-CN", "en"]) {
    await writeFile(join(f.home, "config.json"), JSON.stringify({ language }));
    const text = await cli(args);
    assert.equal(text.status, 0, text.stderr);
    for (const result of language === "zh-CN" ? [json, text] : [text]) {
      assert.equal(result.stderr, "");
      assert.ok(Buffer.byteLength(result.stdout) > 8192);
      assert.ok(result.stdout.includes(longSource));
      assert.ok(!result.stdout.includes(outside.id));
      assert.ok(!result.stdout.includes(u.artifact.id));
      for (const reference of references) assert.ok(result.stdout.includes(reference.id));
    }
  }
});

test('External previews and exports preserve full inline bytes and reject changed content', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  const external = await cli(["run", "external", "show", "--external", e.id, "--output", "json"]); assert.equal(external.status, 0, external.stderr); assert.equal(JSON.parse(external.stdout).truncated, true); assert.deepEqual(JSON.parse(external.stdout).viaArtifactIds, [c.artifact.id]);
  const exported = await cli(["run", "external", "show", "--external", e.id, "--out", "full.txt", "--output", "json"]); assert.equal(exported.status, 0, exported.stderr); assert.deepEqual(await readFile(join(attempt, "full.txt")), bytes);
  await opened.store.update({}, { id: "source.txt", model: "text.json", payload: { contentType: "text/plain", content: bytesContent(Buffer.from("changed")) } });
  const corruptRef = await cli(["run", "external", "show", "--external", eRef.id, "--out", "corrupt.txt", "--output", "json"]); assert.notEqual(corruptRef.status, 0); assert.equal(corruptRef.stdout, ""); assert.match(corruptRef.stderr, /CONTENT_CHANGED/); await assert.rejects(readFile(join(attempt,"corrupt.txt")), { code: "ENOENT" });
  // contentRef export bytes and candidate reads after source deletion are covered by reviewer-resources.integration.

});

test('a failed Attempt cannot read while its claimed retry can', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  assert.equal((await reviews.readArtifactReviewForActor(input)).assignment.attempts![0].cliReadyAt, undefined, "reads must not handshake");
  await reviews.failArtifactReviewAgentAssignment({ ...input, attemptId: first.attempt.id, failure: { stage: "process", code: "fixture", message: "controlled failure" } });
  const failed = await cli(["run","artifact","show","--output","json"]);assert.notEqual(failed.status,0);assert.equal(failed.stdout,"");assert.match(failed.stderr,/REVIEW_SESSION_INVALID/);
  // Queued and replaced Attempts are rejected by the same Session binding; see reviewer-resources.integration.
  await reviews.retryArtifactReviewAgentAssignment(input);
  const second = (await reviews.claimArtifactReviewAgentAssignment({ ...input }))!;
  env.MEMSPHERE_REVIEW_ATTEMPT_ID = second.attempt.id;
  const current = await cli(["run", "artifact", "show", "--output", "json"]); assert.equal(current.status, 0, current.stderr);

});

test('submitted Assignments retain fixed reads and reject further writes', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  await reviews.markArtifactReviewAgentCliReady({ ...input, attemptId: first.attempt.id });
  let context = await reviews.readArtifactReviewForActor(input);
  while (currentReviewNode(context.assignment)) context = await reviews.mutateArtifactReviewNodes({ ...input, attemptId: first.attempt.id, mutation: { operation: "report", expectedNodeId: currentReviewNode(context.assignment)!.nodeId, artifact: { applicable: true } } });
  await reviews.submitArtifactReviewAgentAssignment({ ...input, attemptId: first.attempt.id, vote: "approve" });
  for (const entry of [["run", "review"], ["continue"]]) {
    const list = await cli([...entry, "list", "--output", "json"]);
    assert.equal(list.status, 0, list.stderr);
    assert.ok(JSON.parse(list.stdout).tree);
    // `continue show --all` after submission is covered by review-node-cli.system.
    const shown = await cli([...entry, "show", "--output", "json"]);
    assert.equal(shown.status, 0, shown.stderr);
    const view = JSON.parse(shown.stdout);
    assert.equal(view.progress.phase, "submitted");
    assert.ok(view.nodes.length);
    assert.equal(view.nextAction, undefined);
  }
  const submitted = await cli(["run", "artifact", "show", "--output", "json"]); assert.equal(submitted.status, 0, submitted.stderr);
  const write = await cli(["continue", "report", "--artifact", '{"applicable":true}', "--output", "json"]); assert.notEqual(write.status, 0); assert.equal(write.stdout, "");

});

test('rewind revokes the affected restricted Session without deleting history', { timeout: 120000 }, async t => {
  const { f, service, runId, a, u, e, eRef, outside, c, input, first, attempt, runtime, env, cli, bytes, opened } = await evidenceFixture(t);
  // No worker was spawned in this fixture. OS cleanup is covered by the real
  // ACP worker suite; keep this test focused on persisted revocation + real CLI.
  t.mock.method(GraphRuntime.prototype, "stopReviewer", async () => {});
  await service.withGraph(g => g.rewind(runId, a.step.id, "new requirement"));
  const revoked = await cli(["run", "artifact", "show", "--output", "json"]); assert.notEqual(revoked.status, 0); assert.equal(revoked.stdout, "");
});

test("restricted Embedded Memory uses the launching worktree with a custom Home and independent Attempt cwd", { timeout: 60000 }, async t => {
 const f=await initializedContextFixture(t), main=join(f.directory,'repo'), worktree=join(f.directory,'other-worktree'), memoryPath='.memsphere/memory';
 await mkdir(main);
 for(const kind of ['concepts','statements','procedures','schemas'])await mkdir(join(main,memoryPath,kind),{recursive:true});
 const concept=(text:string)=>`!concept\nsyntax: ${graphMemorySyntax}\nnames: [workspace-evidence]\ndefines: [${text}]\n`;
 await writeFile(join(main,memoryPath,'concepts/workspace-evidence.yaml'),concept('MAIN_CANONICAL'));
 await runGit(['init','-b','master'],{cwd:main});await runGit(['add','.'],{cwd:main});await runGit(['-c','user.name=Test','-c','user.email=test@example.com','commit','-qm','main'],{cwd:main});
 await runGit(['worktree','add','-b','review-source',worktree],{cwd:main});
 await writeFile(join(worktree,memoryPath,'concepts/workspace-evidence.yaml'),concept('SOURCE_WORKTREE'));
 const configPath=join(f.root,'config.json'), config=JSON.parse(await readFile(configPath,'utf8'));config.store={type:'embedded',repository_path:main,memory_path:memoryPath};await writeFile(configPath,JSON.stringify(config));
 const {reviewerSessionEnvironment}=await import('./helpers/reviewer-session.js');
 const session=await reviewerSessionEnvironment(f.root,f.home,f.cwd);
 const env={...process.env,...session,MEMSPHERE_REVIEW_SOURCE_WORKSPACE:worktree};
 const runtime=await sharedAgentReviewCliRuntime(entrypoint);t.after(()=>runtime.cleanup());
 const read=crossSpawn.sync(runtime.launcherPath,['--project','test-project','memory','read','workspace-evidence','--output','json'],{cwd:f.cwd,env,encoding:'utf8',timeout:20000});
 assert.equal(read.status,0,read.stderr);assert.match(read.stdout,/SOURCE_WORKTREE/);assert.doesNotMatch(read.stdout,/MAIN_CANONICAL/);
 const statements = join(worktree, memoryPath, "statements");
 await mkdir(statements, { recursive: true });
 await writeFile(join(statements, "source-rules.yaml"), `!statement\nsyntax: ${graphMemorySyntax}\nnames: [source-rules]\nasserts: [Keep source facts]\n`);
 // Format and --effective rendering are covered by memory-command.module.
 for (const options of [[], ["--effective"]]) {
   const result = crossSpawn.sync(runtime.launcherPath, ["memory", "read", "source-rules", ...options, "--output", "json"], {cwd:f.cwd,env,encoding:"utf8",timeout:20000});
   assert.equal(result.status, 0, result.stderr);
   assert.match(result.stdout, /Keep source facts/);
   const value = JSON.parse(result.stdout);
   const declared = options.length ? value.declared : value;
   assert.deepEqual(declared.asserts, ["Keep source facts"]);
   if (options.length) assert.ok(value.effective);
 }
 const bad=crossSpawn.sync(runtime.launcherPath,['memory','read','workspace-evidence','--output','json'],{cwd:f.cwd,env:{...env,MEMSPHERE_REVIEW_SOURCE_WORKSPACE:main,MEMSPHERE_CONFIG_PATH:join(f.cwd,'config.json')},encoding:'utf8',timeout:20000});
 assert.notEqual(bad.status,0);assert.equal(bad.stdout,'');assert.match(bad.stderr,/REVIEW_SESSION_INVALID/);
});


async function revisedJsonFixture(t: test.TestContext) {
 const f=await initializedContextFixture(t), service=(await openContextControl(f.root))!;
 const {reviewerSessionEnvironment}=await import('./helpers/reviewer-session.js');
 const session=await reviewerSessionEnvironment(f.root,f.home,f.cwd,{contentType:'application/json',text:'{"version":1}'});
 const runId=session.MEMSPHERE_REVIEW_RUN_ID, step=(await service.snapshot(runId)).steps[0];
 const input={service,runsRoot:join(f.root,'runs'),reviewId:reviews.graphReviewHandle(runId,step.id),roundId:step.reviewRounds![0].id,actorId:'reader',attemptId:session.MEMSPHERE_REVIEW_ATTEMPT_ID};
 await reviews.markArtifactReviewAgentCliReady(input);let c=await reviews.readArtifactReviewForActor(input);
 while(currentReviewNode(c.assignment))c=await reviews.mutateArtifactReviewNodes({...input,mutation:{operation:'report',expectedNodeId:currentReviewNode(c.assignment)!.nodeId,artifact:{applicable:true}}});
 await reviews.submitArtifactReviewAgentAssignment({...input,vote:'approve'});
 await reviews.submitArtifactReviewRunnerVote({...input,vote:'request_changes',comment:'Revise JSON'});
 const revised=await service.withGraph(g=>g.report(runId,step.id,{text:'{"version":2}',revisionSummary:'Updated JSON evidence'}));
 const claimed=(await reviews.claimArtifactReviewAgentAssignment({...input,roundId:revised.step.reviewRounds!.at(-1)!.id}))!;
 const env={...process.env,...session,MEMSPHERE_REVIEW_ASSIGNMENT_ID:claimed.assignment.id!,MEMSPHERE_REVIEW_ATTEMPT_ID:claimed.attempt.id};
 const runtime=await sharedAgentReviewCliRuntime(entrypoint);t.after(()=>runtime.cleanup());
 return {f,step,env,runtime};
}

test("scoped candidate reads preserve decoded JSON and structured revision metadata", async t => {
 const {f,step,env,runtime}=await revisedJsonFixture(t);
 const r=crossSpawn.sync(runtime.launcherPath,['run','artifact','show','--output','json'],{cwd:f.cwd,env,encoding:'utf8',timeout:20000});assert.equal(r.status,0,r.stderr);
 const payload=JSON.parse(r.stdout);assert.deepEqual(payload.artifact.value,{version:2});assert.equal(payload.artifact.type,'object');assert.equal(payload.artifact.format.name,'json');assert.equal(payload.artifact.storage,'inline');assert.equal(payload.revisionSummary.body,'Updated JSON evidence');assert.equal(payload.revisionSummary.previousSubmissionId,step.artifact!.mode==='produce'?step.artifact.id:undefined);assert.match(payload.revisionSummary.digest,/^[a-f0-9]{64}$/);
});

test('current Session reads survive a missing unrelated old-round Artifact record', async t => {
  const f = await evidenceFixture(t), revised = await reviseEvidence(f);
  await f.service.withGraph(g => g.records.stores.artifact.delete({}, g.records.key('artifact', f.runId, f.c.artifact.id)));
  // Assignment detail and Session binding reads are covered by reviewer-resources.integration.
  const r = await f.cli(['run','artifact','show','--output','json'], revised.changes); assert.equal(r.status,0,r.stderr);
  const missing = await f.cli(['run','artifact','show','--output','json']); assert.notEqual(missing.status,0); assert.equal(missing.stdout,'');
});

test('submitted historical Session does not load a later candidate record', async t => {
  const f = await evidenceFixture(t), revised = await reviseEvidence(f);
  await f.service.withGraph(g => g.records.stores.artifact.delete({}, g.records.key('artifact', f.runId, revised.next.artifact.id)));
  const old = await f.cli(['run','artifact','show','--output','json']); assert.equal(old.status,0,old.stderr); assert.equal(JSON.parse(old.stdout).artifact.value,'candidate');
  const missing = await f.cli(['run','artifact','show','--output','json'],revised.changes); assert.notEqual(missing.status,0); assert.equal(missing.stdout,'');
});

test('peer draft anchors never load their damaged content during personal reads', async t => {
  const f = await evidenceFixture(t);
  await f.service.withGraph(async g => {
    const row = await g.records.require<any>('review',f.runId,graphReviewId(f.input.roundId,'owner'));
    await g.records.update('review',f.runId,row,{...row.value,comments:[{commentId:'peer-anchor',body:'Peer private draft',severity:'risk',createdAt:new Date().toISOString(),anchor:{targetRef:{kind:'external',id:f.eRef.id},location:'line 1'}}]});
  });
  await f.opened.store.delete({},'source.txt');
  // Assignment detail and Session binding reads are covered by reviewer-resources.integration.
  const r=await f.cli(['run','artifact','show','--output','json']);assert.equal(r.status,0,r.stderr);assert.doesNotMatch(r.stdout,/Peer private draft/);
  const denied=await f.cli(['run','external','show','--external',f.eRef.id,'--out','damaged.txt','--output','json']);assert.notEqual(denied.status,0);assert.equal(denied.stdout,'');await assert.rejects(readFile(join(f.attempt,'damaged.txt')),{code:'ENOENT'});
});

test('personal node reports survive a missing unrelated old candidate and reject unauthorized anchors',async t=>{
 const f=await evidenceFixture(t),revised=await reviseEvidence(f),input={...f.input,roundId:revised.next.step.reviewRounds!.at(-1)!.id};
 const context=await reviews.readArtifactReviewForActor(input);
 const nodes=(n:any):any[]=>[n,...n.children.flatMap(nodes)],openNode=nodes(context.assignment.nodeTree!.root).find(n=>n.kind==='open_review').nodeId;
 await f.service.withGraph(g=>g.records.stores.artifact.delete({},g.records.key('artifact',f.runId,f.c.artifact.id)));
 const cli=async(args:string[])=>{const r=await f.cli([...args,'--output','json'],revised.changes);assert.equal(r.status,0,r.stderr);return r;};
 // Update and comment add/update/delete over the same binding are covered by reviewer-resources.integration.
 await cli(['continue','report','--artifact','{"applicable":true}']);
 assert.ok(reviewNodeProgress((await reviews.readArtifactReviewForActor(input)).assignment)?.processed);
 const before=(await reviews.readArtifactReviewForActor(input)).assignment;
 const denied=await f.cli(['continue','comment','add','--node',openNode,'--artifact',JSON.stringify({body:'Outside',severity:'risk',anchor:{targetRef:{kind:'external',id:f.outside.id},location:'1'}}),'--output','json'],revised.changes);
 assert.notEqual(denied.status,0);assert.equal(denied.stdout,'');const after=(await reviews.readArtifactReviewForActor(input)).assignment;assert.deepEqual(after.nodeStates,before.nodeStates);assert.deepEqual(after.draft,before.draft);
});


test("packaged Reviewer reads an authorized Step and rejects an unrelated Step through the argument transport", async t => {
  const f = await evidenceFixture(t);
  const step = (id: string) => ["--windows-argv", "run", "step", "show", "--step",
    "msarg_" + Buffer.from(JSON.stringify(id)).toString("base64url")];
  const allowed = await f.cli([...step(f.c.step.id), "--output", "json"]);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(JSON.parse(allowed.stdout).steps.map((s: {id: string}) => s.id), [f.c.step.id]);
  const denied = await f.cli([...step(f.u.step.id), "--output", "json"]);
  assert.notEqual(denied.status, 0);
  assert.equal(denied.stdout, "");
  assert.match(denied.stderr, /REVIEW_RESOURCE_DENIED/);
});

test('Reviewer production commands remain forbidden independently of target identity',async t=>{
 const f=await evidenceFixture(t),r=await f.cli(['run','report','--run',f.runId,'--step',f.c.step.id,'--artifact','attack','--output','json']);assert.notEqual(r.status,0);assert.equal(r.stdout,'');assert.match(r.stderr,/REVIEW_SESSION_DENIED/);
});
test('Reviewer reads reject a cwd outside the bound Attempt',async t=>{
 const f=await evidenceFixture(t),r=await f.cli(['run','artifact','show','--output','json'],{},f.f.cwd);assert.notEqual(r.status,0);assert.equal(r.stdout,'');assert.match(r.stderr,/REVIEW_SESSION_INVALID/);
});


test('graph sessions without a HANDLE hint discover External help and retain actual capability',async t=>{
 const f=await evidenceFixture(t),help=await f.cli(['run','--help']);assert.equal(help.status,0,help.stderr);assert.match(help.stdout,/external/);
 const detail=await f.cli(['run','review','assignment','show','--output','json']);assert.equal(detail.status,0,detail.stderr);assert.equal(JSON.parse(detail.stdout).protocol,'graph');
 const read=await f.cli(['run','external','show','--external',f.e.id,'--output','json']);assert.equal(read.status,0,read.stderr);
});

test('assignment references, preview export and node commands stay bound after shell PATH replacement',async t=>{
 const f=await evidenceFixture(t),run=await shellWithWrongGlobalCli(f),detail=await f.cli(['run','review','assignment','show','--output','json'], { MSYSTEM: 'MINGW64' });assert.equal(detail.status,0,detail.stderr);
 // References share one launcher template per kind; run one artifact, External and confirmation read.
 const references=JSON.parse(detail.stdout).references as Array<{kind:string;readCommand:string}>;
 for(const reference of ["artifact","external","review"].map(kind=>references.find(r=>r.kind===kind)!)){const r=run(reference.readCommand);assert.equal(r.status,0,reference.readCommand+': '+r.stderr);assert.doesNotMatch(r.stderr,/WRONG_GLOBAL_CLI/);}
 const preview=await f.cli(['run','external','show','--external',f.e.id,'--output','json']);assert.equal(preview.status,0,preview.stderr);const action=JSON.parse(preview.stdout).nextAction;assert.equal(action.launcher,'reviewer');action.args[action.args.indexOf('<file>')]='preview-body.txt';const exported=run(formatCliCommand(action, "bash"));assert.equal(exported.status,0,exported.stderr);assert.deepEqual(await readFile(join(f.attempt,'preview-body.txt')),f.bytes);
 await reviews.markArtifactReviewAgentCliReady({...f.input,attemptId:f.first.attempt.id});
 const node=await f.cli(['run','review','show','--output','json']);assert.equal(node.status,0,node.stderr);
 const next=JSON.parse(node.stdout).nextAction;assert.equal(next.launcher,'reviewer');
 await writeFile(join(f.attempt,'node-report.json'),JSON.stringify({applicable:true}));
 next.args[next.args.indexOf('<node-result>')]='node-report.json';
 const reported=run(formatCliCommand(next, "bash"));assert.equal(reported.status,0,reported.stderr);
 assert.ok((await reviews.readArtifactReviewForActor(f.input)).assignment.nodeStates!.some(s=>s.reported));
});

test("scoped Reviewer reads bound Artifact previews and exports its original body", async t => {
  const body = "长".repeat(350);
  const { cli, a, attempt, f, runId } = await evidenceFixture(t, body);
  const artifact = ["run", "artifact", "show", "--artifact", a.artifact.id];
  const preview = await cli([...artifact, "--output", "json"]);
  assert.equal(preview.status, 0, preview.stderr);
  const projected = JSON.parse(preview.stdout).business;
  assert.equal(projected.destination.storeId, "records");
  assert.equal(Array.from(projected.valuePreview).length, 200);
  assert.equal(projected.valueTruncated, true);
  const exported = await cli([...artifact, "--out", "stored.md", "--output", "json"]);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(JSON.parse(exported.stdout).business, undefined);
  assert.equal(await readFile(join(attempt, "stored.md"), "utf8"), body);
  const full = await cli(["run", "artifact", "show", "--output", "json"]);
  assert.equal(full.status, 0, full.stderr);
  assert.equal(JSON.parse(full.stdout).contextArtifacts.find((item: { artifactId: string }) => item.artifactId === a.artifact.id).artifact.business.value, body);
  const retry = await cli(["run", "step", "store", "retry", "--run", runId, "--step", a.step.id, "--output", "json"]);
  assert.equal(retry.status, 1);
  assert.match(retry.stderr, /REVIEW_SESSION_DENIED/);
  const { store } = await openBusinessStore({}, f.root, "records");
  assert.equal(store.kind, "ValueStore");
  assert.deepEqual((await store.get({}, projected.destination.dataId))?.value, body);
  assert.equal((await store.get({}, projected.destination.dataId))?.revision, "1");
});

test("restricted Reviewer can verify persisted nodes and comments through its own launcher after stdout fails", async t => {
  const f = await evidenceFixture(t);
  await reviews.markArtifactReviewAgentCliReady({ ...f.input, attemptId: f.first.attempt.id });
  const before = await reviews.readArtifactReviewForActor(f.input);
  const nodeId = currentReviewNode(before.assignment)!.nodeId;
  const preload = join(f.f.directory, "receipt-channel.mjs");
  await writeFile(preload, 'process.stdout.write = (_chunk, callback) => { setImmediate(() => callback(new Error("private-write-error"))); return false; };');
  const { pathToFileURL } = await import("node:url");
  const failed = await f.cli(["continue", "report", "--artifact", '{"applicable":true}', "--output", "json"],
    { NODE_OPTIONS: "--import=" + pathToFileURL(preload).href });
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  const inspect = { kind: "command", launcher: "reviewer", args: ["continue", "show", "--all"] };
  assert.deepEqual(JSON.parse(failed.stderr), { error: { code: "OUTPUT_RENDER_FAILED", details: { savedId: nodeId }, nextAction: inspect } });
  const verified = await f.cli([...inspect.args, "--output", "json"]);
  assert.equal(verified.status, 0, verified.stderr);
  const saved = JSON.parse(verified.stdout);
  assert.equal(saved.progress.processed, 1);
  assert.ok(saved.nodes.find((node: { nodeId: string; reported: boolean }) => node.nodeId === nodeId && node.reported));
  const openNode = saved.nodes.find((node: { kind?: string }) => node.kind === "open_review");
  assert.ok(openNode);
  const commentFailure = await f.cli(["continue", "comment", "add", "--node", openNode.nodeId,
    "--artifact", JSON.stringify({ body: "Verify persisted comment", severity: "suggestion" }), "--output", "json"],
    { NODE_OPTIONS: "--import=" + pathToFileURL(preload).href });
  assert.equal(commentFailure.status, 1);
  assert.equal(commentFailure.stdout, "");
  const persisted = (await reviews.readArtifactReviewForActor(f.input)).assignment.draft.comments
    .filter(comment => comment.body === "Verify persisted comment");
  assert.equal(persisted.length, 1);
  assert.ok(persisted[0].commentId);
  assert.deepEqual(JSON.parse(commentFailure.stderr), { error: {
    code: "OUTPUT_RENDER_FAILED", details: { savedId: persisted[0].commentId }, nextAction: inspect
  } });
});

test("the restricted Memory reader selects the declared kind, node and effective rules", async t => {
  const fixture = await evidenceFixture(t);
  const root = join(fixture.f.root, "memory");
  const sources = [
    ["schemas", "labels", "!schema", "fields: [Label]"],
    ["statements", "policy", "!statement", "asserts: [Scope matters]\nsections:\n  - !statement\n    names: [Review]\n    asserts: [Read the candidate]"],
    ["procedures", "flow-policy", "!procedure", "flow:\n  - !action\n    action: Read the candidate\n    artifact: !artifact\n      name: Candidate\n      type: string\n      format: markdown"],
    ["procedures", "graph-policy", "!procedure", "mode: graph\ndefines: [Review procedure]\nactions:\n  - !action\n    id: read\n    description: Read the candidate\n    dependencies: [!dependency {from: START}]\n    artifact:\n      name: Candidate\n      model: {definedBy: raw.json, definition: '{}'}\n      payload: {contentType: text/plain}"]
  ];
  for (const [kind, name, tag, body] of sources) {
    await mkdir(join(root, kind), {recursive: true});
    await writeFile(join(root, kind, name + ".yaml"), tag + "\nsyntax: " + graphMemorySyntax + "\nnames: [" + name + "]\n" + body + "\n");
  }
  await runGit(["add", "."], { cwd: root });
  await runGit(["-c","user.name=Test","-c","user.email=test@example.com","commit","-qm","Publish Memory reader fixtures"], { cwd: root });
  const configPath = join(fixture.f.root, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.store.published_revision = await gitOutput(["rev-parse", "HEAD"], root);
  await writeFile(configPath, JSON.stringify(config));
  // Native reads across kinds are covered by memory-cli.system; default YAML,
  // node and --effective rendering by memory-command.module. The restricted
  // launcher must reach the same published Project catalog for every kind.
  const call = async (args: string[]) => {
    const result = await fixture.cli(args);
    assert.equal(result.status, 0, args.join(" ") + "\n" + result.stderr);
    return result.stdout;
  };
  for (const [, name, tag] of sources) {
    const json = JSON.parse(await call(["memory", "read", name, "--output", "json"]));
    assert.equal(json.tag, tag);
    assert.deepEqual(json.names, [name]);
  }
  const list = JSON.parse(await call(["memory", "list", "policy", "--output", "json"]));
  assert.equal(list.items[0].node_ref, "statement:Review");
  const fragment = JSON.parse(await call(["memory", "read", "policy", "--node", "statement:Review", "--output", "json"]));
  assert.deepEqual(fragment.fragment.asserts, ["Read the candidate"]);
  const effective = JSON.parse(await call(["memory", "read", "policy", "--effective", "--output", "json"]));
  assert.deepEqual(effective.declared.asserts, ["Scope matters"]);
  assert.ok(JSON.stringify(effective.effective).includes("Scope matters"));
});

test("restricted review rejects conflicting options before changing the assignment", async t => {
  const f = await evidenceFixture(t);
  const before = (await reviews.readArtifactReviewForActor(f.input)).assignment;
  // Text rendering of these diagnostics is covered by cli-presentation.integration.
  for (const format of ["json"]) {
    for (const [args, flags, issue] of [
      [["show", "--all", "--node", "private-node"], ["--node", "--all"], "mutually_exclusive"],
      [["report"], ["--artifact", "--artifact-file"], "exactly_one_required"],
      [["report", "--artifact", "private-body", "--artifact-file", "private-path"], ["--artifact", "--artifact-file"], "exactly_one_required"]
    ] as const) {
      const failed = await f.cli(["continue", ...args, "--output", format]);
      assert.equal(failed.status, 1); assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /INVALID_ARGUMENT/);
      assert.doesNotMatch(failed.stderr, /private-node|private-body|private-path/);
      for (const flag of flags) assert.ok(failed.stderr.includes(flag), failed.stderr);
      if (format === "json") assert.deepEqual(JSON.parse(failed.stderr).error.details.diagnostics, [{code: issue, path: flags}]);
    }
  }
  assert.deepEqual((await reviews.readArtifactReviewForActor(f.input)).assignment, before);
});

test("restricted material exports remain verifiable after a closed stdout", async t => {
  const f = await evidenceFixture(t);
  const preload = join(f.f.directory, "closed-channel.mjs");
  const { pathToFileURL } = await import("node:url");
  await writeFile(preload, 'process.stdout.write = (_chunk, callback) => { setImmediate(() => callback(new Error("closed"))); return false; };');
  // The Artifact export's saved receipt is covered by reviewer-resources.integration.
  for (const [kind, id, bytes] of [["external", f.e.id, f.bytes]] as const) {
    const out = kind + ".txt";
    const args = ["run", kind, "show", "--" + kind, id, "--out", out, "--output", "json"];
    const failed = await f.cli(args, { NODE_OPTIONS: "--import=" + pathToFileURL(preload).href });
    assert.equal(failed.status, 1); assert.equal(failed.stdout, "");
    const { error } = JSON.parse(failed.stderr);
    assert.equal(error.code, "OUTPUT_RENDER_FAILED"); assert.deepEqual(error.details, { savedId: out });
    const inspected = await f.cli([...error.nextAction.args, "--output", "json"]);
    assert.equal(inspected.status, 0, inspected.stderr); assert.equal(JSON.parse(inspected.stdout).id, id);
    assert.deepEqual(await readFile(join(f.attempt, out)), bytes);
    const retry = await f.cli(args);
    assert.equal(retry.status, 1); assert.equal(retry.stdout, "");
    assert.equal(JSON.parse(retry.stderr).error.code, "ALREADY_EXISTS");
    assert.deepEqual(await readFile(join(f.attempt, out)), bytes);
  }
});
