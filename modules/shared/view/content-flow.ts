import type { ViewUi, ContentComponentKind } from "@memsphere/view-sdk";

export function presentContent(kind: ContentComponentKind, content: HTMLElement, ui?: ViewUi): HTMLElement {
  return ui ? ui.contentComponent({ kind, content, defaultRender: () => content }) : content;
}

export const contentFlowStyles = `
  [data-mem-content-canvas]{position:relative;min-width:0;margin:16px 0;padding:20px;border:1px solid var(--line);border-radius:12px;background:var(--surface);font-size:13px;line-height:1.65}
  [data-mem-content-list]{display:grid;gap:8px;margin:0;padding-left:20px;font-size:13px;line-height:1.65}
  [data-mem-content-list]>li{padding:2px 4px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:inherit;line-height:inherit}
`;

export function createContentCanvas(className = ""): HTMLElement {
  const canvas = element("section", `mem-content-canvas ${className}`.trim());
  canvas.dataset.memContentCanvas = "";
  return canvas;
}

export function createContentList(): HTMLUListElement {
  const list = element("ul", "text-list");
  list.dataset.memContentList = "";
  return list;
}

export function renderContentListDisclosure(title: string, values: readonly Node[], className = "", ui?: ViewUi): HTMLDetailsElement {
  const { block, body } = createContentListDisclosure(title, values.length, className, ui);
  const list = createContentList();
  for (const value of values) {
    const item = document.createElement("li");
    item.append(value);
    list.append(item);
  }
  body.append(list);
  return block;
}

export function createContentListDisclosure(title: string, count: number, className = "", ui?: ViewUi): { block: HTMLDetailsElement; body: HTMLDivElement } {
  const block = document.createElement("details");
  block.className = `memory-collapsible-list mem-content-disclosure memory-list-block ${className}`.trim();
  const summary = element("summary", "memory-collapsible-summary mem-content-disclosure-summary");
  summary.append(
    element("span", "memory-list-chevron mem-content-disclosure-chevron", "›"),
    element("div", "memory-block-title mem-content-disclosure-title", title),
    element("span", "memory-list-count mem-content-disclosure-count", String(count))
  );
  const body = element("div", "memory-collapsible-body mem-content-disclosure-body");
  block.append(summary, body);
  const rendered = ui?.contentComponent({ kind: "disclosure", title, count, content: body, defaultRender: () => { block.append(body); return block; } }) ?? block;
  // Native disclosure semantics keep keyboard access and expand-all interoperable.
  rendered.classList.add("memory-collapsible-list", "mem-content-disclosure");
  if (className.includes("run-collapsible")) rendered.classList.add("run-collapsible");
  return { block: rendered as HTMLDetailsElement, body };
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}
