type Json = Record<string, any>;

export function renderArtifactValue(artifact: Json): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "artifact-review-artifact-content";
  if (typeof artifact?.renderedContent === "string") wrap.innerHTML = artifact.renderedContent;
  else {
    const pre = document.createElement("pre");
    pre.className = "run-pre pre";
    const value = artifact?.storage === "file" ? (artifact.content ?? artifact.contentError ?? artifact.path) : (artifact?.value ?? artifact?.content ?? artifact?.contentError ?? artifact);
    pre.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    wrap.append(pre);
  }
  return wrap;
}
