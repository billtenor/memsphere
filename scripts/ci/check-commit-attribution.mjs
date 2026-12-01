import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const shaPattern = /^[0-9a-f]{40}$/;
const zeroSha = "0".repeat(40);
// 按本仓库政策，这些工具及其模型服务因未向中国开发者开放而禁用，CI 拦截其提交署名。
const blockedNames = new Set([
  "codex", "openai codex", "chatgpt codex",
  "claude", "claude code",
  "antigravity", "google antigravity"
]);
const blockedAccounts = new Set([
  "codex", "openai-codex", "chatgpt-codex",
  "claude", "claude-code",
  "antigravity", "google-antigravity"
]);
const blockedEmails = new Set(["codex@openai.com", "noreply@anthropic.com"]);

function blockedEmail(email) {
  const normalized = email.trim().toLowerCase();
  if (blockedEmails.has(normalized)) return true;
  const account = /^([^@]+)@[^@]+$/.exec(normalized)?.[1];
  if (!account) return false;
  const alias = account.replace(/^\d+\+/, "").replace(/(?:[-_.]bot|\[bot\])$/, "").replace(/[_.]/g, "-");
  return blockedAccounts.has(alias);
}

function blockedName(name) {
  const alias = name.trim().toLowerCase().replace(/(?:\s+bot|\[bot\])$/, "").trim();
  return blockedNames.has(alias);
}

export function blockedAttribution(identity) {
  const mailbox = /^(.*?)\s*<([^<>]+)>$/.exec(identity.trim());
  if (!mailbox) return blockedName(identity) || blockedEmail(identity);
  const [, name, email] = mailbox;
  return blockedName(name) || blockedEmail(email);
}

export function introducedCommits(eventName, event) {
  const [base, head] = eventName === "pull_request"
    ? [event.pull_request?.base?.sha, event.pull_request?.head?.sha]
    : [event.before, event.after];
  if (!shaPattern.test(base ?? "") || !shaPattern.test(head ?? "") || head === zeroSha) {
    throw new Error("Missing or invalid commit range");
  }
  return base === zeroSha ? head : `${base}..${head}`;
}

export function findBlockedAttributions(range) {
  const output = execFileSync("git", [
    "log", "-z", "--no-notes", "--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%(trailers:key=Co-authored-by,valueonly,unfold)",
    range, "--"
  ], { encoding: "utf8" });
  const fields = output.split("\0");
  const violations = [];
  for (let index = 0; index < fields.length - 1; index += 4) {
    const [sha, author, committer, coAuthors] = fields.slice(index, index + 4);
    if (blockedAttribution(author)) violations.push({ sha, field: "author" });
    if (blockedAttribution(committer)) violations.push({ sha, field: "committer" });
    if (coAuthors.split("\n").some(blockedAttribution)) violations.push({ sha, field: "Co-authored-by" });
  }
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const range = introducedCommits(process.env.GITHUB_EVENT_NAME, event);
  const violations = findBlockedAttributions(range);
  if (violations.length) {
    console.error("提交署名检查未通过。按本仓库政策，未向中国开发者开放的工具及其模型服务禁止使用，CI 会拦截其提交署名。");
    for (const { sha, field } of violations) console.error(`${sha} 的 ${field} 字段命中署名黑名单`);
    process.exitCode = 1;
  }
}
