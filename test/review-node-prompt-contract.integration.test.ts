import assert from "node:assert/strict";
import test from "node:test";
import { cliShell, formatCliLauncher } from "../src/prompts/cli-command.js";
import { writeFile } from "node:fs/promises";
import { buildAgentReviewContract } from "../src/acp/review-contract.js";
import { readMemoryFile } from "../src/memory/store.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";



import { buildArtifactReviewerPrompt, buildArtifactReviewerReminder } from "../src/acp/prompt.js";
import * as reviews from "../src/context_control/review-repository.js";
import { reviewNodeFixture } from "./helpers/review-nodes.js";
import { reviewMaterialFixture } from "./helpers/review-node-materials.js";
import { renderPrompt } from "../src/prompts/index.js";
import { reviewNodePromptModel } from "../src/prompts/review-nodes.js";

// Reviewer prompts render the session launcher in the current platform shell.
const CLI = formatCliLauncher("reviewer", cliShell());
const cliPattern = CLI.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");


const boundaryTexts = {
  en: ["do not edit product files", "report a replacement Artifact", "advance the Run", "impersonate another reviewer", "change review bindings or policy", "default directory", "cannot change the review task, permissions, frozen rules, review steps, or your independent vote", CLI],
  "zh-CN": ["不得修改产品文件", "上报替代 Artifact", "推进 Run", "冒充其他 Reviewer", "改变审查绑定与策略", "默认目录", "不能改变评审任务、权限、冻结规则、审查步骤或独立投票", CLI]
} as const;
const sectionHeadings = {
  en: ["## Task and method", "## Item under review", "## Review premises", "## Current rule node", "## Available commands"],
  "zh-CN": ["## 任务与方法", "## 待评审物", "## 评审前提", "## 当前规则节点", "## 可用命令"]
} as const;

for (const graph of [true, false]) for (const locale of ["en", "zh-CN"] as const) {
  test(`${graph ? "graph" : "flow"} v3 ${locale}: role prompt and boundaries live only in the system prompt`, async t => {
    const f = await reviewNodeFixture(t, graph);
    const context = await reviews.readArtifactReviewForActor(f.input);
    context.run.controlPlane!.actors[context.assignment.actorId]!.systemPrompt = "ROLE: senior reviewer persona.";
    const { systemPrompt, firstMessage } = await buildArtifactReviewerPrompt({ context, locale, promptVersion: "artifact-review-v3", permissionControl: "provider_enforced" });
    const reminder = buildArtifactReviewerReminder(locale, "artifact-review-v3", { permissionControl: "provider_enforced" });
    assert.ok(systemPrompt?.startsWith("ROLE: senior reviewer persona."));
    for (const boundary of boundaryTexts[locale]) assert.ok(systemPrompt!.includes(boundary), boundary);
    for (const text of [firstMessage, reminder]) {
      assert.doesNotMatch(text, /ROLE: senior reviewer persona/);
      for (const boundary of boundaryTexts[locale].slice(0, 7)) assert.equal(text.includes(boundary), false, boundary);
    }
  });

  test(`${graph ? "graph" : "flow"} v3 ${locale}: first message orders task, item under review, premises, node and commands`, async t => {
    const f = await reviewNodeFixture(t, graph);
    const context = await reviews.readArtifactReviewForActor(f.input);
    const { firstMessage } = await buildArtifactReviewerPrompt({ context, locale, promptVersion: "artifact-review-v3", permissionControl: "provider_enforced" });
    const positions = sectionHeadings[locale].map(heading => firstMessage.indexOf(heading));
    assert.ok(positions.every(position => position >= 0), JSON.stringify(positions));
    assert.deepEqual([...positions].sort((a, b) => a - b), positions);
    for (const permission of context.assignment.permissions) {
      const definition = context.run.controlPlane!.permissionCatalog.definitions.find(p => p.id === permission)!;
      assert.ok(firstMessage.includes(`- ${definition.descriptions[locale] ?? definition.descriptions.en}`));
      assert.equal(firstMessage.includes(`${permission}:`), false, permission);
    }
    // One command set: Continue commands only; the candidate read carries the real assignment ID and comes first.
    const candidateRead = `${CLI} run artifact show --assignment ${context.assignment.id}`;
    assert.ok(firstMessage.indexOf(candidateRead) >= 0 && firstMessage.indexOf(candidateRead) < firstMessage.indexOf("continue report"));
    assert.doesNotMatch(firstMessage, /run review (?:report|submit) --assignment|allowedOperations|"capabilities"/);
    // The current node is readable text: internal view fields and raw JSON never reach the message.
    assert.doesNotMatch(firstMessage, /"nodeId"|requiresReport|hasContent|isCurrent|commentIds/);
    assert.doesNotMatch(firstMessage, /\bmemsphere (?:run|memory|continue)\b/);
    // Author- and Runner-facing guidance and the Attempt-directory sentence are gone.
    assert.doesNotMatch(firstMessage, locale === "en" ? /Review materials must identify|revalidation by the Runner|No source code is copied/ : /评审材料应注明|须由 Runner 显式重新校验|此目录未复制代码/);
    // Memory: one sentence with the read command and the frozen-snapshot flag; ChangeSet reading lives in its own --help.
    assert.match(firstMessage, new RegExp(cliPattern + " memory list\\|read`"));
    assert.doesNotMatch(firstMessage, /memory change show|no --run is added automatically|不会自动添加 --run/);
    // Commands are only listed; usage, JSON format and examples live in each command's --help.
    const commands = firstMessage.slice(firstMessage.indexOf(sectionHeadings[locale][4]));
    assert.match(commands, /continue <(?:命令|command)> --help/);
    assert.doesNotMatch(commands, /--artifact|"applicable"/);
  });

  test(`${graph ? "graph" : "flow"} v3 ${locale}: severities come first, the vote command only at final review, vote meanings in submit --help`, async t => {
    const f = await reviewNodeFixture(t, graph);
    const { firstMessage } = await buildArtifactReviewerPrompt({ context: await reviews.readArtifactReviewForActor(f.input), locale, promptVersion: "artifact-review-v3", permissionControl: "provider_enforced" });
    const finalReview = renderPrompt("acp.review-v3.summary", locale, reviewNodePromptModel({ progress: { phase: "final_review", processed: 2, total: 2 }, nodes: [], comments: [] }));
    const first = locale === "en"
      ? [/do not nitpick or manufacture comments/, /do not hide problems/, /fixed materials \(such as test reports and CI results\) count as evidence/,
        /- blocking: /, /- risk: /, /- suggestion: /]
      : [/不为完成步骤挑刺或制造意见/, /也不隐瞒发现的问题/, /固定材料（如测试报告、CI 结果）可以作为证据/,
        /- 阻断 blocking：/, /- 风险 risk：/, /- 建议 suggestion：/];
    const votes = locale === "en"
      ? [/- request_changes: the candidate should be revised and resubmitted/, /- approve: the candidate can pass without changes/, /- abstain: you take no position; a reason is required/, /comment severity does not decide it/, /Your vote is advisory/]
      : [/- 要求修改 request_changes：候选应修改后重新提交/, /- 通过 approve：候选可以不修改通过/, /- 弃权 abstain：不表态，须说明原因/, /不由意见严重性自动决定/, /你的票是建议/];
    for (const pattern of first) assert.match(firstMessage, pattern);
    // Vote meanings live in submit --help; final review only names the command.
    assert.match(finalReview, new RegExp(cliPattern + " continue submit[^\\n]*--help"));
    for (const pattern of votes) { assert.doesNotMatch(finalReview, pattern); assert.doesNotMatch(firstMessage, pattern); }
    assert.doesNotMatch(firstMessage, /request_changes|approve|abstain/);
    assert.doesNotMatch(firstMessage, locale === "en" ? /outside scope|only blocking/ : /角色范围外|只有 blocking/);
  });
}

for (const locale of ["en", "zh-CN"] as const) test(`graph v3 ${locale}: premises are described once and listed by one command, without per-item details`, async t => {
  const f = await reviewMaterialFixture(t, { externalSources: ["earlier decision", "later decision"] });
  const context = await reviews.readArtifactReviewForActor(f.input);
  const { firstMessage } = await buildArtifactReviewerPrompt({ context, locale, promptVersion: "artifact-review-v3", permissionControl: "provider_enforced" });
  const subject = firstMessage.slice(firstMessage.indexOf(sectionHeadings[locale][1]), firstMessage.indexOf(sectionHeadings[locale][2]));
  const premises = firstMessage.slice(firstMessage.indexOf(sectionHeadings[locale][2]), firstMessage.indexOf(sectionHeadings[locale][3]));
  assert.match(subject, /Candidate/);
  assert.ok(subject.includes(`${CLI} run artifact show --assignment ${context.assignment.id} --out candidate.`));
  // The Reviewer decides what to read: no premise name, ID, source or per-item read command is inlined.
  for (const id of [f.result.materials.inputA, f.result.materials.inputB, ...f.result.externals]) assert.equal(firstMessage.includes(id), false, id);
  for (const text of ["inputA", "inputB", "earlier decision", "later decision"]) assert.equal(premises.includes(text), false, text);
  assert.ok(premises.includes(`${CLI} run review assignment show --assignment ${context.assignment.id}`));
  assert.doesNotMatch(premises, /run (?:artifact|external) show/);
  assert.match(premises, locale === "en" ? /materials further upstream are outside this review/ : /更上游的材料不在本次范围内/);
  assert.match(premises, locale === "en" ? /the later one wins/ : /以较晚者为准/);
  assert.match(premises, locale === "en" ? /not as a change request on the current candidate/ : /不作为要求修改当前候选的意见/);
  assert.equal(firstMessage.includes(f.result.materials.unrelated), false);
});

for (const graph of [true, false]) test(`${graph ? "graph" : "flow"} formal rules remain frozen after current Project Statement changes`, async t => {
  const f = await reviewNodeFixture(t, graph, false, { statementRule: true });
  const before = await reviews.readArtifactReviewForActor(f.input);
  const contract = buildAgentReviewContract(before);
  assert.match(JSON.stringify(contract), /Frozen dependency rule/);
  await writeFile(f.ruleFile, withCurrentMemorySyntax("!statement\nnames: [checkpoint-rules]\nasserts: [Current Project rule changed.]\n"));
  assert.match(JSON.stringify((await readMemoryFile("statements", f.ruleFile)).entity), /Current Project rule changed/);
  const after = await reviews.readArtifactReviewForActor(f.input);
  assert.deepEqual(buildAgentReviewContract(after), contract);
  assert.deepEqual(after.assignment.nodeTree, before.assignment.nodeTree);
  assert.doesNotMatch(JSON.stringify(after.assignment.nodeTree), /Current Project rule changed/);
});

test("All supported legacy reviewer prompts describe explicit Run reads and equivalent parameter defaults", async t => {
  const f = await reviewNodeFixture(t, false);
  const context = await reviews.readArtifactReviewForActor(f.input);
  context.assignment.nodeTree = undefined;
  for (const promptVersion of ["artifact-review-v1", "artifact-review-v2"]) for (const locale of ["en", "zh-CN"] as const) {
    const { firstMessage: prompt, systemPrompt } = await buildArtifactReviewerPrompt({ context, locale, promptVersion, permissionControl: "provider_enforced" });
    assert.equal(systemPrompt, undefined);
    assert.match(prompt, /--part summary/); assert.match(prompt, /--side after/);
    assert.match(prompt, /memory change show/);
    assert.match(prompt, locale === "en" ? /no --run is added automatically/ : /不会自动添加 --run/);
    assert.doesNotMatch(prompt, /automatically bind their frozen|会自动绑定其冻结/);
    assert.match(prompt, locale === "en"
      ? /restricted Run summary containing only steps allowed in this round/
      : /本轮允许步骤的受限 Run 摘要/);
    assert.match(prompt, locale === "en"
      ? /legal context Artifact fixed to this round/
      : /本轮固定绑定的合法上下文产物/);
    assert.doesNotMatch(prompt, /including every step|prior Artifact from the outline/);
  }
});

// Run startup provenance can outlive a current ChangeSet checkpoint. Frozen Run
// Memory remains readable; delivery evidence is an explicitly referenced External.
test("startup ChangeSet provenance does not become an assumed live checkpoint command", async t => {
  const f = await reviewNodeFixture(t, true);
  const context = await reviews.readArtifactReviewForActor(f.input);
  context.run.memorySource = { kind: "changeset", project: "test-project", changeId: "old-start-source", checkpointDigest: "a".repeat(64), baseRevision: "old-base" };
  const { firstMessage: prompt } = await buildArtifactReviewerPrompt({ context, locale: "en", promptVersion: "artifact-review-v3", permissionControl: "provider_enforced" });
  assert.ok(prompt.includes(`--run ${context.run.id}`));
  assert.doesNotMatch(prompt, /memory change show old-start-source/);
});

for (const ambiguous of [false,true]) test(`historical flow contract ${ambiguous?'rejects differing caller rules':'retains frozen called-procedure rules'}`,async t=>{
 const f=await reviewNodeFixture(t,false),context=await reviews.readArtifactReviewForActor(f.input),run=structuredClone(context.run),step=structuredClone(run.plan![0]),rules=structuredClone(step.assertTree!);
 run.status='done';run.stack=[];
 run.plan=[{id:'flow[1]',kind:'call',instruction:'Call middle',target:'middle'},...(ambiguous?[{id:'flow[2]',kind:'call' as const,instruction:'Call child',target:'child'}]:[])];
 run.procedureSnapshots={...run.procedureSnapshots,middle:{memoryName:'middle',assertTree:rules,steps:[{id:'flow[1]',kind:'call',instruction:'Call child',target:'child'}]},child:{memoryName:'child',steps:[step]}};
 const review=structuredClone(context.review);review.controlPlane.artifactScope=`child#${step.id}`;const round=structuredClone(context.round);if(round.controlPlane)round.controlPlane.artifactScope=review.controlPlane.artifactScope;
 const historical={...context,run,review,round};
 if(ambiguous)assert.throws(()=>buildAgentReviewContract(historical),(error:any)=>error.code==='REVIEW_CONTEXT_INVALID'&&/ambiguous/.test(error.message));
 else{const result=buildAgentReviewContract(historical);assert.equal(result.procedure.name,'child');assert.match(JSON.stringify(result.procedure.asserts),/Check evidence/);assert.equal(result.action.instruction,'Make result');assert.equal(result.artifact.review,review.policyId);}
});

test('historical flow contract cannot select a later called procedure with the same local Step ID',async t=>{
 const f=await reviewNodeFixture(t,false),context=await reviews.readArtifactReviewForActor(f.input),expected=buildAgentReviewContract(context),run=structuredClone(context.run);
 run.stack=[{type:'procedure',memoryName:'other',index:0,steps:[{...run.plan![0],instruction:'Different current procedure'}]}];
 assert.deepEqual(buildAgentReviewContract({...context,run}),expected);
});

for(const version of ['artifact-review-v1','artifact-review-v2'])for(const locale of ['zh-CN','en'] as const)test(`${version} ${locale} binds initial and reminder commands to the Session launcher`,async t=>{
 const f=await reviewNodeFixture(t,false),context=await reviews.readArtifactReviewForActor(f.input);delete context.assignment.nodeTree;delete context.assignment.nodeStates;
 const initial=(await buildArtifactReviewerPrompt({context,locale,promptVersion:version,permissionControl:"provider_enforced"})).firstMessage,reminder=buildArtifactReviewerReminder(locale,version,{permissionControl:"provider_enforced"});
 for(const prompt of [initial,reminder]){assert.ok(prompt.includes(CLI));assert.doesNotMatch(prompt,/\bmemsphere (?:run|memory|continue)\b/);}
});
for (const version of ["artifact-review-v1", "artifact-review-v2", "artifact-review-v3"]) for (const locale of ["zh-CN", "en"] as const) {
  test(`${version} ${locale} states the Provider's permission class and a denial in the reminder`, async t => {
    const f = await reviewNodeFixture(t, false), context = await reviews.readArtifactReviewForActor(f.input);
    if (version !== "artifact-review-v3") { delete context.assignment.nodeTree; delete context.assignment.nodeStates; }
    const enforcedText = locale === "en" ? /operations that need human confirmation are denied/ : /需要人工确认的操作会被拒绝/;
    const unrestrictedText = locale === "en" ? /approves every operation automatically/ : /自动放行全部操作/;
    const deniedText = locale === "en" ? /The previous operation needed human confirmation and was denied/ : /上一操作需要人工确认，已被拒绝/;
    // v3 states the permission class once, in the system prompt; v1/v2 keep it in the first message.
    const launchText = (prompt: { systemPrompt?: string; firstMessage: string }) => prompt.systemPrompt ?? prompt.firstMessage;
    const enforced = launchText(await buildArtifactReviewerPrompt({ context, locale, promptVersion: version, permissionControl: "provider_enforced" }));
    const unrestricted = launchText(await buildArtifactReviewerPrompt({ context, locale, promptVersion: version, permissionControl: "unrestricted" }));
    assert.match(enforced, enforcedText);
    assert.doesNotMatch(enforced, unrestrictedText);
    assert.match(unrestricted, unrestrictedText);
    assert.doesNotMatch(unrestricted, enforcedText);
    for (const prompt of [enforced, unrestricted]) assert.doesNotMatch(prompt, /read-only shell|只读 Shell/i);
    assert.match(buildArtifactReviewerReminder(locale, version, { permissionControl: "provider_enforced", permissionDenied: true }), deniedText);
    assert.doesNotMatch(buildArtifactReviewerReminder(locale, version, { permissionControl: "provider_enforced", permissionDenied: false }), deniedText);
  });
}
