/**
 * The built-in visual contract shared by Memory and Run content.
 *
 * Selected global View Package styles are mounted after Module surfaces so
 * equal-specificity extension rules can override these defaults.
 */
export const defaultContentStyles = `
/* Reduce nested outlines while preserving spacing, grouping, and semantic color. */
:is(.memory-module, .run-module) [data-mem-content-canvas] {
  border: 0;
  background: var(--surface);
  box-shadow: none;
}

:is(.memory-module, .run-module) [data-mem-content-list] {
  display: grid;
  gap: 8px;
  margin: 0;
  padding-left: 0;
  list-style-position: inside;
  font-size: 13px;
  line-height: 1.65;
}

:is(.memory-module, .run-module) [data-mem-content-list] > li {
  padding: 2px 4px 2px 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: inherit;
  line-height: inherit;
}
.memory-module .memory-toolbar,
.memory-module .memory-panel,
.memory-module .memory-section,
.memory-module .memory-schema-field,
.run-module .run-head,
.run-module .run-panel {
  border: 0;
  box-shadow: none;
}

.memory-module .memory-panel,
.memory-module .memory-section,
.memory-module .memory-schema-field,
.run-module .run-panel {
  background: color-mix(in srgb, var(--soft) 55%, var(--surface));
}

.memory-module .memory-panel {
  background: var(--surface);
}

/* Statement and Schema nodes share the same quiet hierarchy language. */
.memory-module .memory-section.memory-node {
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.memory-module .memory-section.memory-node > .memory-section-header {
  grid-template-columns: 16px minmax(0, 1fr) auto;
  gap: 8px;
  padding: 8px 0;
}

.memory-module .memory-section.memory-node > .memory-section-body {
  padding: 3px 0 12px 24px;
  border-top: 0;
}

.memory-module .memory-section.memory-node.memory-disclosure-root:has(> .memory-section-header .memory-node-title:empty) > .memory-section-header {
  display: none;
}

.memory-module .memory-section.memory-node.memory-disclosure-root:has(> .memory-section-header .memory-node-title:empty) > .memory-section-body {
  padding: 4px 0 16px;
}

.memory-module .node-badges {
  gap: 10px;
}

.memory-module .node-badges > .memory-pill {
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 0;
}

.memory-module .node-badges > .memory-pill:first-child {
  display: none;
}

.memory-module .memory-schema-field {
  min-height: 32px;
  padding: 6px 0;
  border: 0;
  border-radius: 0;
  background: transparent;
}

.memory-module .memory-section.memory-node .memory-child-stack {
  gap: 3px;
}

.memory-module .memory-section.memory-node.memory-statement-document {
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

.memory-module .memory-section.memory-node.memory-statement-document > .memory-section-body {
  padding: 4px 0 16px;
  border-top: 0;
}

/* List headings act as quiet disclosure controls rather than boxed buttons. */
.memory-module .memory-collapsible-list > summary {
  gap: 5px;
  min-height: 24px;
  margin: 12px 0 5px;
  padding: 1px 4px 1px 2px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted);
  font-weight: 600;
}

.memory-module .memory-collapsible-list > summary:hover {
  background: color-mix(in srgb, var(--soft) 70%, transparent);
  color: var(--text);
}

.memory-module .memory-list-chevron {
  font-size: 13px;
  opacity: 0.58;
}

.memory-module .memory-list-count {
  min-width: 18px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--soft) 82%, transparent);
  padding: 1px 6px;
  text-align: center;
  opacity: 0.76;
}

.memory-module .memory-collapsible-list:not([open]) > summary {
  margin-bottom: 0;
}

/* The same disclosure primitive is used by Memory fields and Run-only additions. */
:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure {
  width: max-content;
  max-width: calc(100% - 26px);
  min-width: 0;
  margin: 0 0 7px;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure > .mem-content-disclosure-summary {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  width: max-content;
  max-width: 100%;
  min-height: 28px;
  gap: 5px;
  margin: 0;
  padding: 4px 5px 4px 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: color-mix(in srgb, var(--text) 76%, var(--muted));
  font-size: 12px;
  font-weight: 600;
  line-height: 1.4;
  box-shadow: none;
  cursor: pointer;
  list-style: none;
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure > .mem-content-disclosure-summary::-webkit-details-marker {
  display: none;
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure > .mem-content-disclosure-summary::before {
  content: none;
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure > .mem-content-disclosure-summary:hover {
  background: color-mix(in srgb, var(--soft) 70%, transparent);
  color: var(--text);
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure-chevron {
  order: -1;
  display: inline-flex;
  flex: 0 0 13px;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  color: inherit;
  font-size: 13px;
  line-height: 1;
  opacity: 0.58;
  transform: rotate(0deg);
  transition: transform 120ms ease;
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure[open] > .mem-content-disclosure-summary > .mem-content-disclosure-chevron {
  transform: rotate(90deg);
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure[open] {
  width: auto;
  max-width: none;
  margin-right: 12px;
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure > .mem-content-disclosure-body {
  margin-top: 5px;
  padding: 5px 8px 9px 0;
}

:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure > .mem-content-disclosure-summary > .memory-block-title,
:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure > .mem-content-disclosure-summary > h3,
:is(.memory-module, .run-module) .mem-content-document .mem-content-disclosure-title {
  min-width: 0;
  margin: 0;
  color: inherit;
  font-size: inherit;
  font-weight: inherit;
  line-height: inherit;
}

/* Top-level Memory fields form a quiet editorial index. */
.memory-module .memory-document > .memory-collapsible-list,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list {
  margin: 0;
  border-radius: 7px;
  background: transparent;
}

.memory-module .memory-document > .memory-collapsible-list + .memory-collapsible-list,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list + .memory-collapsible-list {
  margin-top: 3px;
}

.memory-module .memory-document > .memory-collapsible-list > summary,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list > summary {
  width: max-content;
  min-height: 28px;
  margin: 0;
  padding: 4px 5px 4px 0;
  border-radius: 4px;
  background: transparent;
  color: color-mix(in srgb, var(--text) 76%, var(--muted));
  box-shadow: none;
}

.memory-module .memory-document > .memory-collapsible-list > summary:hover,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list > summary:hover {
  background: color-mix(in srgb, var(--soft) 92%, var(--surface));
}

.memory-module .memory-document > .memory-collapsible-list > summary .memory-list-count,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list > summary .memory-list-count {
  order: 0;
  min-width: 18px;
  margin-left: 0;
  background: color-mix(in srgb, var(--soft) 82%, transparent);
  color: var(--muted);
  opacity: 0.76;
}

.memory-module .memory-document > .memory-collapsible-list > summary .memory-list-chevron,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list > summary .memory-list-chevron {
  order: 0;
  margin-left: 0;
}

.memory-module .memory-document > .memory-collapsible-list > .memory-collapsible-body,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list > .memory-collapsible-body {
  padding: 1px 14px 12px 0;
}

.memory-module .memory-collapsible-body > .text-list {
  padding-left: 0;
  list-style-position: inside;
}

.memory-module .memory-collapsible-body > .text-list > li {
  padding-left: 0;
}

/* Field names stay neutral; only execution-node type labels carry color. */
.memory-module .memory-document > .memory-collapsible-list > summary .memory-block-title,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list > summary .memory-block-title {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  min-height: 18px;
  border-radius: 0;
  background: transparent;
  color: inherit;
  padding: 0;
  font-size: 12px;
  font-weight: 600;
  line-height: var(--memory-page-line-compact);
}

.memory-module .memory-document > .memory-collapsible-list > summary .memory-list-count,
.memory-module .memory-statement-document > .memory-section-body > .memory-collapsible-list > summary .memory-list-count {
  min-width: auto;
  background: transparent;
  padding: 0 2px;
  font-size: 11px;
  opacity: 0.72;
}

/* Chapters keep their tree relationship visible without adding boxes. */
.memory-module .memory-sections-block > .memory-collapsible-body {
  margin-left: 8px;
  padding-left: 16px;
  border-left: 1px solid color-mix(in srgb, var(--accent) 20%, var(--line));
}
`;
