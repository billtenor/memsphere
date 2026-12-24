import { effectiveRuleStyles } from "../../../shared/view/effective-rules.js";
import { joinEvidence, type JoinFrame } from './graph-run-projection.js';
import { createGraphCanvas, graphStatistics } from '../../../shared/view/graph-canvas.js';
import { createProcedureGraph, type ProcedureDefinition, type ProcedureAction } from "../../../shared/view/procedure-graph.js";
import { graphRuleGroup } from "../../../shared/view/graph-rules.js";
import type { ViewUi } from "@memsphere/view-sdk";
import { renderArtifactValue } from "./artifact-value.js";
import { contextControlStyles } from "./context-control-styles.js";
import { layoutGraph } from "./graph-layout.js";

type Dependency = { kind: "artifact" | "external"; id: string };
type Artifact = { schema?: string; writingProgress?: { index: number; items: Array<{ path?: string }>; skipped: string[]; validation?: {issues: Array<{message: string}>}; submitting?: boolean }; id: string; stepId: string; name: string; status: string; tags: string[]; revisedFrom?: string; dependencies: Dependency[] };
type WorkflowStep = { writing?: { draftId: string }; id: string; createdAt: string; startedAt?: string; endedAt?: string; status: string; artifact?: unknown; source?: { actionId: string }; reviewRounds?: Array<{ id: string; artifactId: string }>; inputs?: Record<string, Dependency[]>; reviewHandle?: string; reviewConfiguration?: unknown };
type StepSelection = { action: ProcedureAction; stepId?: string; artifactId?: string };
type RunDetail = Dependency | { kind: "step"; selection: StepSelection };
type ExplorationReview = { id: string; artifactId: string; roundId: string; reviewer?: string; status: string; createdAt: string; vote?: string };
export type InlineReviewHistory = { roundIds: readonly string[]; selectRound: (roundId: string) => Promise<void> };
export type InlineReview = { id: string; roundId: string; history?: InlineReviewHistory };
export type InlineReviewNote = { reviewer: { source?: string }; comments: { body: string }[]; createdAt: string };
type RunWorkflow = { procedure: ProcedureDefinition; work: WorkflowStep[] };
type Snapshot = { lazy?:boolean; graph?: RunWorkflow; workflow?: RunWorkflow; explorationReviews?: ExplorationReview[]; run: { id: string; status: string; participantNames?: Record<string, string>; permissionConfig?: { actors?: Record<string, { name?: string }> }; frames?: Array<{ type: string; graphFrame?: JoinFrame }>; origin?: { snapshot?: { claimExternalId: string } } }; outputArtifactIds: string[]; artifacts: Artifact[]; externals?: Array<{ id: string; source: string }>; steps: Array<{ id: string; createdAt: string }>; completeIds: string[]; reviews: Array<InlineReviewNote & { artifactId: string }> };
const element = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag); node.className = className; if (text !== undefined) node.textContent = text; return node;
};

/** Groups and projections are computed from immutable IDs, never stored as selection. */
export function artifactHistory(records: Artifact[]) {
  const byId = new Map(records.map(a => [a.id, a]));
  const family = (id: string): string => { const seen = new Set<string>(); while (byId.get(id)?.revisedFrom) { if (seen.has(id)) throw Error("Cyclic revision history"); seen.add(id); id = byId.get(id)!.revisedFrom!; } if (!byId.has(id)) throw Error("Missing revision source"); return id; };
  const groups = new Map<string, Artifact[]>();
  for (const a of records) { const key = family(a.id); const group = groups.get(key) ?? []; group.push(a); groups.set(key, group); }
  const order = new Map(records.map((a, i) => [a.id, i]));
  const ancestor = (id: string, candidate: Artifact): boolean => {
    let parent = candidate.revisedFrom;
    while (parent) { if (parent === id) return true; parent = byId.get(parent)?.revisedFrom; }
    return false;
  };
  for (const group of groups.values()) group.sort((a, b) => ancestor(a.id, b) ? -1 : ancestor(b.id, a) ? 1 : order.get(a.id)! - order.get(b.id)!);
  const closure = (roots: string[]) => {
    const done = new Set<string>(), active = new Set<string>(); const ordered: Artifact[] = [];
    const visit = (id: string) => { if (active.has(id)) throw Error("Cyclic dependencies"); if (done.has(id)) return; const a = byId.get(id); if (!a) throw Error(`Missing Artifact: ${id}`); active.add(id); a.dependencies.filter(r => r.kind === "artifact").forEach(r => visit(r.id)); active.delete(id); done.add(id); ordered.push(a); };
    roots.forEach(visit); return ordered;
  };
  const latest = (roots?: string[]) => closure(roots ?? [...groups.values()].map(g => g.at(-1)!.id));
  const around = (id: string) => {
    const descendants = new Set([id]); let changed = true;
    while (changed) { changed = false; for (const a of records) if (!descendants.has(a.id) && a.dependencies.some(r => r.kind === "artifact" && descendants.has(r.id))) { descendants.add(a.id); changed = true; } }
    const continuations = [...groups.values()].map(g => g.filter(a => descendants.has(a.id)).at(-1)).filter((a): a is Artifact => !!a);
    return closure([id, ...continuations.map(a => a.id)]);
  };
  return { latest, around, versions: (id: string) => groups.get(family(id))!, family };
}

export function createContextGraph(ui: ViewUi, request: (path: string, init?: RequestInit) => Promise<any>, locale?: string, projectApiBase?: string, mountReview?: (runId: string, container: HTMLElement, content: HTMLElement, panel: HTMLElement, notes: InlineReviewNote[], review?: InlineReview) => Promise<void>, disposeReview?:()=>void) {
  const english = locale?.startsWith("en");
  const label = (zh: string, en: string) => english ? en : zh;
  const root = element("section", "cc-exploration"); root.dataset.contextControl = "";
  const style = element("style"); style.textContent = contextControlStyles + effectiveRuleStyles; root.append(style);
  const graphHost = element("div", "cc-canvas-scroll");
  const graphCard = element("section", "cc-graph-card"); graphCard.setAttribute("aria-label", label("产物依赖图", "Artifact dependency graph")); const artifactCanvas=createGraphCanvas({locale,viewport:graphHost});graphCard.append(artifactCanvas.element);root.append(graphCard);
  const work = element("section", "cc-work"); root.insertBefore(work, graphCard);
  const definitionInfo = element("details", "cc-procedure-definition");
  definitionInfo.append(element("summary", "cc-procedure-summary", label("流程信息", "Procedure information")));
  const definitionBody = element("div", "cc-procedure-definition-body");
  definitionInfo.append(definitionBody);
  let definitionKey = "";
  // Agent participants' context continuity for this Run; a change applies from the next round.
  const participantsInfo = element("details", "cc-participants");
  participantsInfo.append(element("summary", "cc-participants-summary", label("评审参与者上下文", "Reviewer context continuity")));
  const participantsBody = element("div", "cc-participants-body");
  participantsInfo.append(participantsBody);
  let participantsKey = "";
  const continuityLabels: Record<string, string> = { round: label("每轮新会话", "New session each round"), review: label("同一评审延续", "Continue within a review"), run: label("整个 Run 延续", "Continue across the Run") };
  async function loadParticipants(run: Snapshot["run"]) {
    const key = JSON.stringify([run.id, run.status]);
    participantsKey = key;
    let payload: { participants?: Record<string, string>; defaultParticipants?: string[] };
    try { payload = await request(`/api/runs/${encodeURIComponent(run.id)}/bindings`); }
    catch (error) { if (participantsKey === key) participantsBody.replaceChildren(element("div", "cc-state", error instanceof Error ? error.message : String(error))); return; }
    if (participantsKey !== key || disposed) return;
    const entries = Object.entries(payload.participants ?? {});
    participantsInfo.hidden = !entries.length;
    participantsBody.replaceChildren(element("p", "", label("调整从下一轮开始生效；改为“每轮新会话”时，本轮的重试也会新开会话。", "Changes apply from the next round; switching to a new session each round also makes this round's retries start a new session.")));
    for (const [actorId, mode] of entries) {
      // The overview carries only the frozen names; a full Run payload still has its permission configuration.
      const name = run.participantNames?.[actorId] || run.permissionConfig?.actors?.[actorId]?.name || actorId;
      const options = Object.entries(continuityLabels).map(([value, text]) => ({ value, label: { text } }));
      const defaulted = payload.defaultParticipants?.includes(actorId);
      const descriptor = { label: { text: name }, value: defaulted ? "default" : mode, disabled: run.status !== "running",
        options: defaulted ? [{ value: "default", label: { text: label("默认（同一评审延续）", "Default (continue within a review)") } }, ...options] : options,
        onChange: async (value: string) => {
          if (value === "default") return;
          try {
            await request(`/api/runs/${encodeURIComponent(run.id)}/bindings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ participant: actorId, contextContinuity: value }) });
            descriptor.value = value;
            descriptor.options = options;
            field.update(descriptor);
          } catch (error) {
            // A rejected change keeps the saved value and says why.
            field.update({ ...descriptor, error: { text: error instanceof Error ? error.message : String(error) } });
          }
        } };
      const field = ui.select(descriptor);
      field.root.classList.add("cc-select-field");
      participantsBody.append(field.root);
    }
  }
  let snapshot: Snapshot, history: ReturnType<typeof artifactHistory>, selected: string | undefined, currentId: string | undefined;
  let currentKind: "artifact" | "external" = "artifact";
  let dialog: HTMLDialogElement | undefined, origin: HTMLElement | undefined, generation = 0, disposed = false, layoutGeneration = 0;
  let snapshotKey = "", graphKey = "", refreshEpoch = 0;
  let graphSelection: StepSelection | undefined;
  const navigation: RunDetail[] = [];
  const loadedActions=new Set<string>();
  const actionDefinitions=new Map<string,ProcedureAction>();
  const selectedReviewRounds = new Map<string, string>();
  let artifactsLoaded=false;
  let graphView: "workflow" | "artifacts" = "workflow";
  const graphViews = element("div", "cc-graph-view-tabs"); root.insertBefore(graphViews, work);
  const syncGraphView = () => { const graph = Boolean(snapshot?.graph);root.classList.toggle("cc-artifact-perspective",graph&&graphView==="artifacts"); graphViews.hidden = !graph; [...graphViews.querySelectorAll("button")].forEach((button, index) => button.setAttribute("aria-pressed", String(index === (graphView === "workflow" ? 0 : 1)))); work.hidden = !graph || graphView !== "workflow"; graphCard.hidden = graph && graphView !== "artifacts"; };
  for (const [id, title] of [["workflow", label("流程视角", "Workflow view")], ["artifacts", label("产物视角", "Artifact view")]] as const) { const tab = element("button", "", title); tab.type = "button"; tab.addEventListener("click", () => { graphView = id; syncGraphView(); if(id==="artifacts"){graphKey="";void graph();}else procedureCanvas?.refreshLayout(); }); graphViews.append(tab); }
  let procedureCanvas: ReturnType<typeof createProcedureGraph> | undefined;
  let renderController: AbortController | undefined; let activePane = "content";
  let reviewRatio=(100-(Number(localStorage.getItem("memsphere.artifactReviewSplit.v1"))||70))/100,reviewCollapsed=false;
  const button = (text: string, action: () => void, cls = "cc-button") => { const node = element("button", cls, text); node.type = "button"; node.addEventListener("click", action); return node; };
  const reset = button(label("回到最新", "Latest"), () => { selected = undefined; close(); graph(); }); artifactCanvas.header.append(reset);
  const close = () => { disposeReview?.(); refreshEpoch++; navigation.length=0;graphSelection = undefined; renderController?.abort(); activePane = "content"; generation++; dialog?.close(); dialog?.remove(); dialog = undefined; currentId = undefined; const node = graphHost.querySelector<HTMLButtonElement>(`[data-artifact-id="${selected ?? origin?.dataset.artifactId ?? ""}"]`); (node ?? origin)?.focus(); };
  const stopDrag=artifactCanvas.stopPan;
  const versions = (a: Artifact) => snapshot.graph ? artifactHistory(snapshot.artifacts).versions(a.id) : snapshot.completeIds.includes(a.id) ? history.versions(a.id) : [a];
  const choose = (id: string) => { selected = id; graph(); };
  const select = (id: string) => { choose(id); graphHost.querySelector<HTMLButtonElement>(`[data-artifact-id="${id}"]`)?.focus(); };
  function openArtifact(id: string) {
    const a = snapshot.artifacts.find(artifact => artifact.id === id), step = snapshot.graph?.work.find(s => s.id === a?.stepId);
    const action = snapshot.graph?.procedure.actions.find(definition => definition.id === step?.source?.actionId);
    if (action) return openGraphAction(action, step?.id, id);
    graphSelection = undefined;
    return open(id);
  }
  async function graph() {
    if(snapshot.graph&&graphView!=="artifacts")return;
    if(snapshot.lazy&&snapshot.graph&&!artifactsLoaded){
      const payload=await request(`/api/runs/${encodeURIComponent(snapshot.run.id)}?representation=artifacts`);
      if(disposed)return;Object.assign(snapshot,{artifacts:payload.run.context.artifacts,completeIds:payload.run.context.completeIds,externals:payload.run.context.externals});
      history=artifactHistory(snapshot.artifacts);artifactsLoaded=true;
    }
    const projectionKey = JSON.stringify([snapshot, selected]);
    if (projectionKey === graphKey) return;
    graphKey = projectionKey;
    const requestId = ++layoutGeneration;
    const scroll = { left: graphHost.scrollLeft, top: graphHost.scrollTop };
    const openMenus = new Set([...graphHost.querySelectorAll<HTMLDetailsElement>(".cc-history[open]")].map(d => d.parentElement?.querySelector<HTMLElement>("[data-node-key]")?.dataset.nodeKey));
    try {
      reset.hidden = !selected; reset.textContent = snapshot.run.status === "done" ? label("回到交付视图", "Delivery view") : label("回到当前成果", "Current outputs");
      const defaultView = () => history.latest(snapshot.graph && !snapshot.workflow ? undefined : snapshot.outputArtifactIds);
      const tapped = snapshot.artifacts.find(a => a.id === selected);
      const visible = selected && tapped ? history.around(selected) : [...new Map([...defaultView(), ...snapshot.artifacts.filter(a => snapshot.workflow && a.status === "draft")].map(a => [a.id, a])).values()];
      stopDrag();
      const referenced = new Set(visible.flatMap(a => a.dependencies.filter(d => d.kind === "external").map(d => d.id)));
      const used = new Set(snapshot.artifacts.filter(a => snapshot.completeIds.includes(a.id)).flatMap(a => a.dependencies.filter(d => d.kind === "external").map(d => d.id)));
      // The snapshot's internal claim record is not material of the Run.
      const claim = snapshot.run.origin?.snapshot?.claimExternalId;
      const externals = (snapshot.externals ?? []).filter(e => e.id !== claim && (referenced.has(e.id) || !selected && snapshot.run.status === "running" && !used.has(e.id)));
      const key = (kind: string, id: string) => `${kind}:${id}`;
      artifactCanvas.world.replaceChildren();
      if (!visible.length && !externals.length) { artifactCanvas.world.append(element("div", "cc-state", label("暂无成果", "No outputs"))); return; }
      const canvas = element("div", "cc-graph");
      const graphNodes = [...externals.map(e => ({ id: key("external", e.id), dependencies: [] as string[] })), ...visible.map(a => ({ id: key("artifact", a.id), dependencies: a.dependencies.map(r => key(r.kind, r.id)) }))];
      for (const external of externals) {
        const stack = element("div", "cc-node-stack");
        const node = button("", () => { origin = node; void openExternal(external.id); }, "cc-node cc-external");
        node.dataset.nodeKey = key("external", external.id); node.dataset.externalId = external.id;
        node.append(ui.badge({ text: label("外部资料", "External") }), element("strong", "", external.source));
        stack.append(node); canvas.append(stack);
      }
      for (const a of visible) {
        const group = versions(a), index = group.findIndex(v => v.id === a.id);
        const stack = element("div", "cc-node-stack");
        const node = button("", () => { origin = node; void openArtifact(a.id); }, "cc-node"); node.dataset.artifactId = a.id; node.dataset.nodeKey = key("artifact", a.id); node.dataset.selected = String(selected === a.id); node.setAttribute("aria-label", `${a.name} v${index + 1}`);
        const tagRow = element("div", "cc-node-tags"); a.tags.filter(t => t !== "default").forEach(t => tagRow.append(ui.badge({ text: t })));
        const comments = snapshot.reviews.filter(r => r.artifactId === a.id).reduce((n, r) => n + r.comments.length, 0);
        const footer = element("div", "cc-node-footer"); footer.append(element("span", "", a.status === "draft" ? label("草稿", "Draft") : snapshot.completeIds.includes(a.id) ? label("已提交", "Submitted") : label("提交未完成", "Incomplete submission")));if(comments)footer.append(element("span","",`${comments} ${label("条评论","comments")}`));
        node.append(element("div", "cc-node-version", `v${index + 1}${index === group.length - 1 ? label(" · 最新", " · Latest") : ""}`), element("strong", "", a.name), tagRow, footer); stack.append(node);
        if (group.length > 1) { const details = element("details", "cc-history"); details.append(element("summary", "", `${label("历史版本", "History")} · ${group.length - 1}`)); const menu = element("div", "cc-history-menu"); [...group].reverse().forEach((v) => menu.append(button(`v${group.indexOf(v) + 1} · ${v.name}`, () => select(v.id), "cc-history-option"))); details.append(menu); stack.append(details); }
        canvas.append(stack);
      }
      // Measure rendered cards and folded history controls before assigning coordinates.
      canvas.style.visibility = "hidden"; artifactCanvas.world.append(canvas);
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      if (disposed || requestId !== layoutGeneration) return;
      const stacks = [...canvas.querySelectorAll<HTMLElement>(".cc-node-stack")];
      const measured = graphNodes.map(input => {
        const stack = stacks.find(s => s.querySelector<HTMLElement>("[data-node-key]")?.dataset.nodeKey === input.id)!;
        return { ...input, width: stack.offsetWidth, height: stack.offsetHeight };
      });
      const layout = await layoutGraph(measured);
      if (disposed || requestId !== layoutGeneration) return;
      canvas.style.width = `${layout.width}px`; canvas.style.height = `${layout.height}px`;artifactCanvas.setSize(layout.width,layout.height);
      stacks.forEach(stack => {
        const node = stack.querySelector<HTMLElement>("[data-node-key]")!, pos = layout.positions.get(node.dataset.nodeKey!)!;
        stack.style.left = `${pos.x}px`; stack.style.top = `${pos.y}px`;
        if (openMenus.has(node.dataset.nodeKey)) stack.querySelector<HTMLDetailsElement>(".cc-history")?.setAttribute("open", "");
      });
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg"); svg.setAttribute("aria-hidden", "true");
      for (const edge of layout.edges) {
        const path = document.createElementNS(svg.namespaceURI, "path") as SVGPathElement;
        path.setAttribute("class", "cc-edge graph-edge"); path.setAttribute("d", edge.path);
        path.dataset.dependency = `${edge.from.slice(edge.from.indexOf(":") + 1)}:${edge.to.slice(edge.to.indexOf(":") + 1)}`; svg.append(path);
        const hit = path.cloneNode(true) as SVGPathElement; hit.setAttribute("class", "cc-edge-hit");
        hit.addEventListener("pointerenter", () => {
          path.dataset.highlighted = "true";
          canvas.querySelectorAll<HTMLElement>("[data-node-key]").forEach(node => { if ([edge.from, edge.to].includes(node.dataset.nodeKey!)) node.dataset.edgeHighlighted = "true"; });
        });
        hit.addEventListener("pointerleave", () => { delete path.dataset.highlighted; canvas.querySelectorAll<HTMLElement>("[data-edge-highlighted]").forEach(node => delete node.dataset.edgeHighlighted); }); svg.append(hit);
      }
      canvas.prepend(svg); canvas.style.visibility = ""; canvas.dataset.layoutReady = "true";
      graphHost.scrollLeft = scroll.left; graphHost.scrollTop = scroll.top;
      if (selected) graphHost.querySelector<HTMLButtonElement>(`[data-artifact-id="${selected}"]`)?.focus({ preventScroll: true });
    } catch (error) {
      if (disposed || requestId !== layoutGeneration) return;
      graphKey = "";
      const message = element("div", "cc-state", error instanceof Error ? error.message : String(error));
      message.append(button(label("重试", "Retry"), () => { void graph(); })); artifactCanvas.world.replaceChildren(message);
    }
  }
  async function open(id: string): Promise<void> {
    const a = snapshot.artifacts.find(a => a.id === id); if (!a) return;
    currentKind = "artifact"; currentId = id; const currentGeneration = ++generation;
    renderController?.abort(); renderController = new AbortController();
    if (!dialog) { dialog = element("dialog", "cc-dialog"); dialog.setAttribute("aria-label", label("产物", "Artifact")); dialog.addEventListener("cancel", event => { event.preventDefault(); close(); }); root.append(dialog); }
    dialog.dataset.artifactId = id; delete dialog.dataset.externalId; dialog.setAttribute("aria-label", label("产物", "Artifact"));
    const head = element("header", "cc-modal-head"); head.append(element("h2", "", a.name), button(label("关闭", "Close"), close));
    detailBack(head);
    const columns = element("div", "cc-modal-columns"), content = element("section", "cc-pane cc-pane-content"), reviews = element("section", "cc-pane cc-pane-review");
    content.setAttribute("aria-label", label("产物内容", "Artifact content")); reviews.setAttribute("aria-label", label("评审", "Reviews"));
    const metadata = element("div", "cc-metadata"); metadata.append(element("span", "cc-chip", a.id), ...a.tags.filter(t=>!snapshot.graph||t!=="default").map(t => ui.badge({ text: t }))); if(!snapshot.graph)content.append(metadata);
    const group = versions(a), bar = element("div", "cc-version-bar");
    const switchTo = async (next: string) => {
      await openArtifact(next);
      if (currentKind === "artifact" && currentId === next) dialog?.querySelector<HTMLSelectElement>('[data-version-action="select"]')?.focus();
    };
    const versionField=ui.select({label:{text:label("产物版本","Artifact version")},value:id,options:group.map((version,i)=>({value:version.id,label:{text:`v${i+1} · ${version.name}`}})),onChange:switchTo});versionField.root.classList.add("cc-select-field");const selectVersion=versionField.control;selectVersion.classList.add("cc-version-select");selectVersion.setAttribute("aria-label",label("历史版本","History"));
    selectVersion.dataset.versionAction = "select"; bar.append(versionField.root);
    if(snapshot.graph){
      const header=element("section","cc-artifact-header");header.setAttribute("aria-label",label("产物导航","Artifact navigation"));
      const details=element("details","cc-artifact-info");details.append(element("summary","",label("产物信息","Artifact information")),metadata);
      header.append(bar,details);content.append(header);
    }else content.append(bar);
    if (!graphSelection) content.append(...dependencyGroups(a.dependencies));
    const body = element("article", "cc-document", a.status === "draft" ? label("未提交", "Not submitted") : label("加载中…", "Loading…")); content.append(body);
    const reviewStep=snapshot.graph?.work.find(step=>step.id===a.stepId);
    const reviewRound=reviewStep?.reviewRounds?.filter(round=>round.artifactId===id).at(-1);
    const progressive = (snapshot.explorationReviews ?? []).filter(r => r.artifactId === id);
    const selectedReview = progressive.find(r => r.roundId === selectedReviewRounds.get(id)) ?? progressive.at(-1);
    const reviewHistory: InlineReviewHistory | undefined = selectedReview ? {
      roundIds: progressive.map(review => review.roundId),
      selectRound: async roundId => {
        if (currentId !== id) return;
        selectedReviewRounds.set(id, roundId);
        await refreshDetail();
      }
    } : undefined;
    const inlineId = selectedReview?.id ?? reviewStep?.reviewHandle, inlineRound = selectedReview?.roundId ?? reviewRound?.id;
    const review = inlineId && inlineRound ? { id: inlineId, roundId: inlineRound, history: reviewHistory } : undefined;
    const notes = snapshot.reviews.filter(r => r.artifactId === id);
    const hasReview = Boolean(mountReview && (review || notes.length));
    if (!hasReview) disposeReview?.();
    const tabs = element("div", "cc-mobile-tabs"), media = window.matchMedia("(max-width: 760px)");
    const divider=element("div","cc-review-divider");divider.tabIndex=0;divider.setAttribute("role","separator");divider.setAttribute("aria-orientation","vertical");divider.setAttribute("aria-label",label("调整评审栏宽度","Resize review panel"));
    const clampRatio=(ratio:number)=>Math.max(.25,Math.min(.7,ratio));
    const applyWidth=()=>{reviewRatio=clampRatio(reviewRatio);columns.style.setProperty("--cc-review-width",`${reviewRatio*100}%`);divider.setAttribute("aria-valuemin","25");divider.setAttribute("aria-valuemax","70");divider.setAttribute("aria-valuenow",String(Math.round(reviewRatio*100)));divider.setAttribute("aria-valuetext",`${Math.round(reviewRatio*100)}%`);};
    const saveRatio=()=>localStorage.setItem("memsphere.artifactReviewSplit.v1",String(100-reviewRatio*100));
    const reviewToggle=ui.iconButton({label:{text:label("展开评审","Show reviews")},icon:{kind:"system",name:"sidebar-simple"},run:()=>{reviewCollapsed=false;applyPane();dialog?.dispatchEvent(new Event("cc-review-visible"));}});reviewToggle.classList.add("cc-review-toggle");head.insertBefore(reviewToggle,head.lastChild);
    const reviewClose=ui.iconButton({label:{text:label("收起评审","Hide reviews")},icon:{kind:"system",name:"x"},run:()=>{reviewCollapsed=true;activePane="content";applyPane();}});reviewClose.classList.add("cc-review-close");const reviewHeader=element("header","cc-review-pane-head");reviewHeader.append(element("h3", "cc-pane-title", label("评审", "Reviews")),reviewClose);
    const reviewScroll = element("div", "cc-review-scroll");
    reviews.append(reviewHeader, reviewScroll);
    if (!hasReview) reviewScroll.append(element("div", "cc-no-review", label("暂无评审", "No reviews")));
    const applyPane = () => { content.hidden = media.matches && activePane !== "content"; reviews.hidden = media.matches ? activePane !== "review" : reviewCollapsed;divider.hidden=media.matches||reviewCollapsed;columns.classList.toggle("cc-review-collapsed",!media.matches&&reviewCollapsed);reviewToggle.hidden=!reviewCollapsed||media.matches;reviewToggle.setAttribute("aria-expanded",String(!reviewCollapsed));applyWidth(); };
    tabs.append(button(label("产物内容", "Content"), () => { activePane = "content"; applyPane(); }), button(label("评审", "Reviews"), () => { activePane = "review";reviewCollapsed=false;applyPane();dialog?.dispatchEvent(new Event("cc-review-visible")); })); media.addEventListener("change", applyPane, { signal: renderController.signal });window.addEventListener("resize",applyPane,{signal:renderController.signal});
    let drag:{x:number;ratio:number}|undefined;
    divider.addEventListener("pointerdown",event=>{if(event.button!==0)return;event.preventDefault();drag={x:event.clientX,ratio:reviewRatio};divider.setPointerCapture(event.pointerId);});
    divider.addEventListener("pointermove",event=>{if(!drag)return;reviewRatio=clampRatio(drag.ratio+(drag.x-event.clientX)/columns.clientWidth);applyWidth();});
    for(const name of ["pointerup","pointercancel","lostpointercapture"])divider.addEventListener(name,()=>{if(drag)saveRatio();drag=undefined;});
    divider.addEventListener("keydown",event=>{if(!["ArrowLeft","ArrowRight","Home"].includes(event.key))return;event.preventDefault();reviewRatio=clampRatio(event.key==="Home"?.3:reviewRatio+(event.key==="ArrowLeft"?.02:-.02));applyWidth();saveRatio();});
    columns.append(content,divider,reviews); dialog.replaceChildren(head, tabs, columns); if (!dialog.open) dialog.showModal();applyPane();
    if(hasReview){
      const material=element("div","cc-review-material");
      if (review) {
        content.append(material);
        material.addEventListener("cc-review-material-ready",()=>{body.hidden=true;},{signal:renderController.signal});
      }
      const panel=element("div","cc-review-session");reviewScroll.append(panel);
      void mountReview!(snapshot.run.id,dialog,material,panel,notes,review).catch(error=>{if(!disposed&&generation===currentGeneration)panel.textContent=error instanceof Error?error.message:String(error);});
      body.hidden=Boolean(material.querySelector(".artifact-review-material-heading"));
    }
    if (!body.hidden) await showContent(body, { kind: "artifact", id }, a.name, currentGeneration);
  }
  function openDetail(target: RunDetail) {
    if (target.kind === "step") {
      const { action, stepId, artifactId } = target.selection;
      return openGraphAction(action, stepId, artifactId);
    }
    return target.kind === "external" ? openExternal(target.id) : openArtifact(target.id);
  }
  function detailBack(head: HTMLElement) {
    if (!navigation.length) return;
    head.prepend(button(label("← 返回", "← Back"), () => {
      const previous = navigation.pop();
      if (previous) void openDetail(previous);
    }, "cc-text-button cc-back-button"));
  }
  function memberLink(ref: Dependency, upstream = false) {
    const artifact = ref.kind === "artifact" ? snapshot.artifacts.find(value => value.id === ref.id) : undefined;
    const external = ref.kind === "external" ? snapshot.externals?.find(value => value.id === ref.id) : undefined;
    const owner = snapshot.graph?.work.find(step => step.id === artifact?.stepId);
    const action = snapshot.graph?.procedure.actions.find(definition => definition.id === owner?.source?.actionId);
    const row = button("", () => {
      if (graphSelection) navigation.push({ kind: "step", selection: { ...graphSelection } });
      else if (currentId) navigation.push({ kind: currentKind, id: currentId });
      void openDetail(ref);
    }, "cc-member-row");
    if (upstream) row.classList.add("cc-upstream-link");
    row.disabled = !artifact && !external;
    row.append(element("strong", "", artifact?.name ?? external?.source ?? ref.id),
      element("span", "", action?.description ?? ""), element("span", "cc-member-arrow", upstream ? "←" : "→"));
    return row;
  }
  function dependencyGroups(refs: Dependency[]) {
    const inputs = [...new Map(refs.map(ref => [`${ref.kind}:${ref.id}`, ref])).values()];
    return ([["artifact", label("上游步骤", "Upstream steps")], ["external", label("外部资料", "External sources")]] as const).flatMap(([kind, title]) => {
      const matches = inputs.filter(ref => ref.kind === kind);
      if (!matches.length) return [];
      const section = element("section", "cc-upstream-steps");
      section.setAttribute("aria-label", title);
      const links = element("div", "cc-upstream-links");
      links.append(...matches.map(ref => memberLink(ref, true)));
      section.append(element("h3", "", title), links);
      return [section];
    });
  }
  function executionInformation(step:NonNullable<Snapshot["graph"]>["work"][number], artifact?: Artifact){
    const statuses:Record<string,string>={pending:label("待执行","Pending"),running:label("执行中","Running"),awaiting_review:label("待评审","Awaiting review"),done:label("已完成","Done"),failed:label("失败","Failed"),cancelled:label("已取消","Cancelled")};
    const info=element("details","cc-execution-info");info.dataset.disclosureKey=`execution:${step.id}`;info.append(element("summary","",label("执行信息","Execution information")));
    const facts=element("dl","cc-execution-facts");for(const [name,value]of [[label("状态","Status"),statuses[step.status]??step.status],[label("创建时间","Created"),step.createdAt],[label("开始时间","Started"),step.startedAt],[label("结束时间","Ended"),step.endedAt]])if(value){const content=element("dd");if(name!==label("状态","Status")){const time=element("time","",new Date(value).toLocaleString(english?"en":"zh-CN"));time.dateTime=value;content.append(time);}else content.textContent=value;facts.append(element("dt","",name),content);}info.append(facts);
    if (artifact?.writingProgress) {
      const writing = artifact.writingProgress, progress = element("section", "cc-schema-writing");
      progress.setAttribute("aria-label", label("Schema 撰写进度", "Schema writing progress"));
      progress.append(element("p", "", `${label("进度", "Progress")} ${writing.index}/${writing.items.length}`));
      const current = writing.items[writing.index]?.path;
      if (artifact.schema) progress.append(element("p", "", artifact.schema));
      if (current) progress.append(element("p", "", `${label("当前项", "Current field")}: ${current}`));
      else progress.append(element("p", "", writing.submitting ? label("提交处理中", "Submitting") : label("待完整检查与提交", "Ready for final inspection and submission")));
      progress.append(element("p", "", `${label("已跳过", "Skipped")}: ${writing.skipped.length}`));
      for (const issue of writing.validation?.issues ?? []) progress.append(element("p", "cc-schema-issue", issue.message));
      info.append(progress);
    }
    return info;
  }
  function actionDefinition(action: ProcedureAction) {
    const details = element("details", "cc-action-definition");
    details.dataset.disclosureKey = `action-definition:${action.id}`;
    details.append(element("summary", "", label("流程定义", "Procedure definition")), procedureCanvas!.actionBody(action));
    return details;
  }
  async function openGraphAction(action: ProcedureAction, stepId?: string, chosenArtifactId?: string): Promise<void> {
    const explorationStep = snapshot.workflow?.work.find(step => step.source?.actionId === action.id);
    const needsDefinition = snapshot.lazy || Boolean(explorationStep && (explorationStep.reviewConfiguration || action.artifact?.model));
    if(needsDefinition && !loadedActions.has(action.id)){
      disposeReview?.();renderController?.abort();const requestGeneration=++generation;
      if(!dialog){dialog=element("dialog","cc-dialog");dialog.addEventListener("cancel",event=>{event.preventDefault();close();});root.append(dialog);}
      const head=element("header","cc-modal-head");head.append(element("h2","",action.artifact?.name??action.description),button(label("关闭","Close"),close));
      const loading=element("section","cc-step-body");loading.setAttribute("aria-busy","true");loading.append(ui.feedback({state:"loading",title:{text:label("加载中…","Loading…")}}));dialog.replaceChildren(head,loading);if(!dialog.open)dialog.showModal();
      let payload:any;
      try{payload=await request(`/api/runs/${encodeURIComponent(snapshot.run.id)}?representation=action&action=${encodeURIComponent(action.id)}`);}
      catch(error){if(disposed||generation!==requestGeneration)return;loading.removeAttribute("aria-busy");loading.replaceChildren(element("p","",error instanceof Error?error.message:String(error)),button(label("重试","Retry"),()=>void openGraphAction(action,stepId,chosenArtifactId)));return;}
      if(disposed||generation!==requestGeneration)return;const next=payload.run.context as Snapshot;
      const workflow = next.graph ?? next.workflow;
      if (!workflow) return;
      snapshot.graph!.work=workflow.work.map(s=>s.source?.actionId===action.id?s:(snapshot.graph!.work.find(old=>old.id===s.id)??s));
      snapshot.artifacts=[...new Map([...snapshot.artifacts,...next.artifacts].map(a=>[a.id,a])).values()];
      snapshot.externals = [...new Map([...(snapshot.externals ?? []), ...(next.externals ?? [])].map(external => [external.id, external])).values()];
      action=workflow.procedure.actions.find(a=>a.id===action.id)??action;
      actionDefinitions.set(action.id,action);loadedActions.add(action.id);
    }
    action=actionDefinitions.get(action.id)??action;
    const selection: StepSelection = { action, stepId }; graphSelection = selection;
    const steps = snapshot.graph!.work.filter(step => step.source?.actionId === action.id);
    const step = steps.find(s => s.id === stepId) ?? steps.at(-1);
    if (!step) { close(); graphSelection = selection; procedureCanvas!.show(action.description, procedureCanvas!.actionBody(action)); return; }
    selection.stepId = step.id;
    const stateLabels:Record<string,string>={pending:label("待执行","Pending"),running:label("执行中","Running"),awaiting_review:label("待评审","Awaiting review"),done:label("已完成","Done"),failed:label("失败","Failed"),cancelled:label("已取消","Cancelled")};
    const executionSelect = () => {
      const field=ui.select({label:{text:label("执行实例","Execution")},value:step.id,options:steps.map((candidate,index)=>({value:candidate.id,label:{text:`${label("第", "Execution ")}${index+1}${label("次执行", "")} · ${stateLabels[candidate.status]??candidate.status}`}})),onChange:value=>{void openGraphAction(action,value);}});
      field.root.classList.add("cc-select-field","cc-execution-select");field.control.classList.add("cc-version-select");return field.root;
    };
    const result = step.artifact as { mode?: string; id?: string; items?: Record<string,string[]> } | undefined;
    const candidates = snapshot.artifacts.filter(a => a.stepId === step.id);
    const artifactId = candidates.some(a => a.id === chosenArtifactId) ? chosenArtifactId : candidates.find(a => a.id === step.writing?.draftId)?.id ?? result?.id ?? step.reviewRounds?.at(-1)?.artifactId ?? candidates.at(-1)?.id;
    selection.artifactId = artifactId;
    if (!artifactId) {
      disposeReview?.();
      renderController?.abort(); generation++; currentId = undefined;
      const body = element("section","cc-step-body");
      const intro=element("div","cc-step-intro");intro.append(element("p","cc-step-description",action.description),ui.badge({text:stateLabels[step.status]??step.status}));body.append(intro);
      if (!dialog) { dialog = element("dialog", "cc-dialog"); dialog.addEventListener("cancel", event => { event.preventDefault(); close(); }); root.append(dialog); }
      const head = element("header", "cc-modal-head"); head.append(element("h2", "", result?.mode==="collect"?label("收集产物","Collected artifacts"):action.artifact?.name??action.description), button(label("关闭", "Close"), close));
      const selectors=element("div","cc-version-bar");selectors.append(executionSelect());body.prepend(selectors, ...dependencyGroups(Object.values(step.inputs ?? {}).flat()));
      if(result?.mode==="collect"){
        const items=Object.entries(result.items??{}),count=items.reduce((total,[,ids])=>total+ids.length,0);
        const heading=element("div","cc-member-heading");heading.append(element("h3","",label("产物成员","Artifact members")),ui.badge({text:String(count)}));body.append(heading);
        const list=element("div","cc-member-list");for(const [source,ids]of items){if(!ids.length){const definition=snapshot.graph!.procedure.actions.find(a=>a.id===source);list.append(element("p","cc-member-empty",`${definition?.artifact?.name??source} · ${label("0 个产物","0 artifacts")}`));}for(const id of ids)list.append(memberLink({kind:"artifact",id}));}body.append(list);
      }else body.append(element("p","cc-step-empty",label("本次执行尚未产生产物。","This execution has no artifact yet.")));
      body.append(actionDefinition(action), executionInformation(step));detailBack(head);
      dialog.replaceChildren(head, body); dialog.setAttribute("aria-label",label("运行详情","Run details")); if (!dialog.open) dialog.showModal(); return;
    }
    await open(artifactId);
    if (!dialog || currentId !== artifactId || graphSelection !== selection) return;
    dialog.querySelector(".cc-version-bar")?.prepend(executionSelect());
    const header=dialog.querySelector(".cc-artifact-header");
    const artifact = snapshot.artifacts.find(a => a.id === artifactId);
    const info=executionInformation(step, artifact),metadata=header?.querySelector(".cc-metadata");
    if(metadata){const facts=info.querySelector("dl")!;facts.append(element("dt","",label("产物 ID","Artifact ID")),element("dd","cc-artifact-id",metadata.textContent??""));}
    header?.querySelector(".cc-artifact-info")?.remove();
    const externalRefs = artifact?.dependencies.filter(ref => ref.kind === "external") ?? [];
    header?.append(...dependencyGroups([...Object.values(step.inputs ?? {}).flat(), ...externalRefs]));
    header?.append(actionDefinition(action), info);

  }
  async function openExternal(id: string) {
    disposeReview?.();
    graphSelection = undefined;
    const external = snapshot.externals?.find(e => e.id === id); if (!external) return;
    currentKind = "external"; currentId = id; const currentGeneration = ++generation;
    renderController?.abort(); renderController = new AbortController();
    if (!dialog) { dialog = element("dialog", "cc-dialog"); dialog.addEventListener("cancel", event => { event.preventDefault(); close(); }); root.append(dialog); }
    dialog.dataset.externalId = id; delete dialog.dataset.artifactId;
    dialog.setAttribute("aria-label", label("外部资料", "External"));
    const head = element("header", "cc-modal-head"); head.append(element("h2", "", label("外部资料", "External")), button(label("关闭", "Close"), close));
    detailBack(head);
    const pane = element("section", "cc-pane cc-external-pane");
    pane.append(element("div", "cc-metadata", id), element("p", "cc-external-source", external.source));
    const body = element("article", "cc-document", label("加载中…", "Loading…")); pane.append(body);
    dialog.replaceChildren(head, pane); if (!dialog.open) dialog.showModal();
    await showContent(body, { kind: "external", id }, id, currentGeneration);
  }
  async function showContent(body: HTMLElement, ref: Dependency, filename: string, currentGeneration: number) {
    const collection = ref.kind === "external" ? "externals" : "artifacts";
    const path = `/runs/${encodeURIComponent(snapshot.run.id)}/${collection}/${encodeURIComponent(ref.id)}/content`;
    try {
      const value = await request(`/api${path}`, { signal: renderController?.signal });
      if (disposed || generation !== currentGeneration) return;
      if (value.previewable === false) {
        const link = element("a", "cc-text-button", ref.kind === "artifact" ? label("下载产物内容", "Download content") : label("下载内容", "Download content"));
        link.href = `${projectApiBase ?? "/api"}${path}?download=1`;
        link.download = filename;
        body.replaceChildren(element("p", "", value.contentType), link);
      } else body.replaceChildren(renderArtifactValue(value));
    } catch (error) { if (!disposed && generation === currentGeneration) body.textContent = error instanceof Error ? error.message : String(error); }
  }
  const detailIdentity = () => JSON.stringify([graphSelection?.action.id, graphSelection?.stepId, graphSelection?.artifactId, currentKind, currentId]);
  const detailFingerprint = (value: Snapshot) => JSON.stringify({
    steps: graphSelection ? value.graph?.work.filter(step => step.source?.actionId === graphSelection!.action.id) : undefined,
    artifacts: graphSelection ? value.artifacts.filter(a => value.graph?.work.some(step => step.source?.actionId === graphSelection!.action.id && step.id === a.stepId)) : value.artifacts.find(a => a.id === currentId),
    reviews: [...value.reviews, ...(value.explorationReviews ?? [])].filter(review => review.artifactId === currentId),
    external: currentKind === "external" ? value.externals?.find(item => item.id === currentId) : undefined
  });
  async function refreshDetail() {
    const epoch = ++refreshEpoch, identity = detailIdentity();
    const disclosureKey = (node: HTMLDetailsElement) => (node.dataset.disclosureKey ?? node.id) || JSON.stringify([node.className, node.textContent]);
    const oldDetails = [...dialog?.querySelectorAll<HTMLDetailsElement>('details') ?? []];
    const opened = new Map(oldDetails.filter(node => oldDetails.filter(other => disclosureKey(other) === disclosureKey(node)).length === 1).map(node => [disclosureKey(node), node.open]));
    const scrolling = ['.cc-pane-content', '.cc-pane-review', '.cc-step-body', '.cc-external-pane'].map(selector => ({ selector, top: dialog?.querySelector(selector)?.scrollTop ?? 0 }));
    if (graphSelection) await openGraphAction(graphSelection.action, graphSelection.stepId, graphSelection.artifactId);
    else if (currentId) await (currentKind === "external" ? openExternal(currentId) : open(currentId));
    if (disposed || epoch !== refreshEpoch || identity !== detailIdentity()) return;
    const details = [...dialog?.querySelectorAll<HTMLDetailsElement>('details') ?? []];
    for (const node of details) {
      const key = disclosureKey(node);
      if (opened.has(key) && details.filter(other => disclosureKey(other) === key).length === 1) node.open = opened.get(key)!;
    }
    for (const state of scrolling) { const node = dialog?.querySelector(state.selector); if (node) node.scrollTop = state.top; }
  }
  return {
    element: root,
    update(value: Snapshot) {
      value = { ...value, graph: value.graph ?? value.workflow };
      const nextKey = JSON.stringify(value);
      if (nextKey === snapshotKey) return;
      const detailChanged = !snapshot || detailFingerprint(snapshot) !== detailFingerprint(value);
      if (snapshot && snapshot.run.id !== value.run.id) definitionInfo.open = false;
      if(value.lazy&&snapshot?.run.id===value.run.id){
        value.artifacts=snapshot.artifacts;value.externals=snapshot.externals;artifactsLoaded=false;
        if(value.graph&&snapshot.graph)value.graph.work=value.graph.work.map(step=>{
          const old=snapshot.graph!.work.find(s=>s.id===step.id);
          if(old?.status===step.status&&JSON.stringify(old.artifact)===JSON.stringify(step.artifact)&&JSON.stringify(old.writing)===JSON.stringify(step.writing))return {...old,...step};
          if(step.source)loadedActions.delete(step.source.actionId);return step;
        });
      }else{loadedActions.clear();actionDefinitions.clear();artifactsLoaded=false;}
      snapshotKey = nextKey; snapshot = value;
      work.hidden = !value.graph;
      if (value.graph) {
        const definition = value.graph.procedure as ProcedureDefinition;
        const nextDefinitionKey = JSON.stringify([value.run.id, definition.names, definition.defines, definition.goals, definition.asserts, definition.suggests, definition.effectiveRules]);
        if (nextDefinitionKey !== definitionKey) {
        definitionKey = nextDefinitionKey;
        definitionBody.replaceChildren();
        for (const [title, values] of [[label("名称", "Names"), definition.names], [label("定义", "Definitions"), definition.defines], [label("目标", "Goals"), definition.goals]] as const) {
          if (!values?.length) continue;
          const section = element("section"), list = element("ul"); section.append(element("h3", "", title), list);
          values.forEach(value => list.append(element("li", "", value))); definitionBody.append(section);
        }
        for (const channel of ["asserts", "suggests"] as const) {
          const group = graphRuleGroup(channel === "asserts" ? label("总体要求", "Overall requirements") : label("总体建议", "Overall suggestions"), definition[channel], definition.effectiveRules, channel, Boolean(english));
          if (group) definitionBody.append(group);
        }
        }
        artifactCanvas.setStatistics(graphStatistics(definition.actions));
        const summary = (id: string) => `${snapshot.graph!.work.filter(step => step.source?.actionId === id).length} ${label("次执行", "executions")}`;
        if (!procedureCanvas) {
          procedureCanvas = createProcedureGraph(definition, { ui, locale, summary, badges: id => {
            const steps = snapshot.graph!.work.filter(step => step.source?.actionId === id);
            const labels: Record<string,string> = {pending:label("待执行","Pending"),running:label("执行中","Running"),awaiting_review:label("待评审","Awaiting review"),done:label("已完成","Done"),failed:label("失败","Failed"),cancelled:label("已取消","Cancelled")};
            return Object.entries(labels).flatMap(([status,text]) => { const count = steps.filter(s => s.status === status).length; return count ? [{label:`${text} ${count}`,tone:status === "awaiting_review" ? "wait" : status === "done" ? "done" : "neutral"}] : []; });
          }, edgeDetails: edge => {
            if(edge.collect || edge.group.length < 2) return;
            const frame = snapshot.run.frames?.find(f => f.type === "graph")?.graphFrame;
            const evidence = joinEvidence(frame, edge.to, edge.dependencyIndex!, edge.group);
            const body = element("section", "cc-join-evidence");
            if (evidence.state === "arrivals") {
              for (const [title, ids] of [[label("已到达", "Arrived"), evidence.arrived], [label("尚未到达", "Missing"), evidence.missing]] as const) {
                const group = element("section"), list = element("ul"); group.append(element("h4", "", title), list);
                for (const id of ids) list.append(element("li", "", id === "START" ? label("开始", "Start") : definition.actions.find(a => a.id === id)?.artifact?.name ?? id));
                body.append(group);
              }
            } else if (evidence.state === "triggered") {
              body.append(element("p", "", label("已汇合并触发执行", "Joined and triggered execution")));
              const step = snapshot.graph!.work.find(s => s.id === evidence.stepId), action = definition.actions.find(a => a.id === step?.source?.actionId);
              if (step && action) body.append(button(action.artifact?.name ?? action.description, () => { procedureCanvas!.close(); void openGraphAction(action, step.id); }, "cc-text-button"));
            } else body.append(element("p", "", evidence.state === "condition-not-accepted" ? label("最近一次汇合的条件未通过", "The latest join condition was not accepted") : label("暂无可用的汇合记录", "No join evidence available")));
            return body;
          }, onClose:()=>{graphSelection=undefined;}, onAction: action => { void openGraphAction(action); } });
          work.replaceChildren(definitionInfo, participantsInfo, procedureCanvas.element);
        } else procedureCanvas.update(definition);
        if (JSON.stringify([value.run.id, value.run.status]) !== participantsKey) void loadParticipants(value.run);
      } else { procedureCanvas?.dispose(); procedureCanvas = undefined; work.replaceChildren();artifactCanvas.setStatistics(); }
      syncGraphView();
      const times = new Map(value.steps.map(s => [s.id, s.createdAt]));
      history = artifactHistory(value.artifacts.filter(a => value.graph && !value.workflow || value.completeIds.includes(a.id) || a.status === "draft" && value.workflow?.work.some(s => s.id === a.stepId)).sort((a, b) => (times.get(a.stepId) ?? "").localeCompare(times.get(b.stepId) ?? "") || a.id.localeCompare(b.id)));
      if (selected && !value.artifacts.some(a => a.id === selected)) selected = undefined;
      try { void graph(); if (detailChanged && (graphSelection || currentId)) void refreshDetail(); } catch (error) { graphHost.replaceChildren(element("div", "cc-state", error instanceof Error ? error.message : String(error))); }
    },
    dispose() { procedureCanvas?.dispose(); disposed = true; layoutGeneration++; stopDrag(); artifactCanvas.dispose(); close(); root.remove(); }
  };
}
