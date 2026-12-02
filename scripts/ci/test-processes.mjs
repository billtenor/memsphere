import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const commandTimeoutMs = 10000;
async function processCommand(file, args, options = {}) {
  try {
    return await exec(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024,
      timeout: commandTimeoutMs, signal: options.signal });
  } catch (error) {
    const stderr = typeof error.stderr === "string" ? error.stderr.trim() : "";
    const message = `${error.message}${stderr && !error.message.includes(stderr) ? `\nstderr: ${stderr}` : ""}`;
    throw new Error(`Process command ${file} failed (timeoutMs=${commandTimeoutMs}, code=${String(error.code)}, signal=${String(error.signal)}, killed=${String(error.killed)}): ${message}`, { cause: error });
  }
}

// POSIX snapshot, taken only on cancellation. Browsers create their own process
// groups, so killing just the Node test wrapper or its group does not reclaim the tree.
export async function processTable(options = {}) {
  if (process.platform === "win32") throw new Error("processTable is POSIX-only; Windows reclaims owned trees with taskkill");
  const { stdout } = await processCommand("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], options);
  return stdout.trim().split("\n").filter(Boolean).map(line => {
    const [pid, parent, group, state, ...started] = line.trim().split(/\s+/);
    return { pid: Number(pid), parent: Number(parent), group: Number(group), zombie: state.startsWith("Z"), started: started.join(" ") };
  });
}

function ownedTree(table, roots) {
  const owned = new Set(roots);
  for (;;) {
    const children = table.filter(row => (owned.has(row.parent) || owned.has(row.group)) && !owned.has(row.pid));
    if (!children.length) return table.filter(row => owned.has(row.pid) && !row.zombie);
    for (const child of children) owned.add(child.pid);
  }
}

/** A PID that answers a signal probe is still running; an access-denied probe cannot prove exit. */
export function windowsProcessAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

/**
 * Windows has no process groups or cheap process table. taskkill /T walks the
 * live parent links from each owned root, so each root's whole tree (browser
 * included) is terminated while the root is still running. Exit is then
 * observed on the owned handles, or by probing the recorded root PIDs.
 */
async function terminateWindowsTrees(children, options) {
  const owned = [...children].filter(child => child.pid);
  let killFailure;
  for (const child of owned) {
    await processCommand("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], options).catch(error => {
      // 128: the process already exited.
      if (error.cause?.code !== 128) killFailure ??= error;
    });
  }
  const exited = child => typeof child.once === "function"
    ? child.exitCode !== null || child.signalCode !== null
    : !windowsProcessAlive(child.pid);
  const forcedDeadline = performance.now() + 10000;
  let remaining;
  do {
    remaining = owned.filter(child => !exited(child));
    if (!remaining.length) return;
    await delay(50, undefined, options);
  } while (performance.now() < forcedDeadline);
  throw new Error(`Cancelled test processes did not exit: ${remaining.map(child => child.pid).join(", ")}`, { cause: killFailure });
}

export async function terminateTestProcesses(children, signal, options = {}) {
  if (process.platform === "win32") return terminateWindowsTrees(children, options);
  const roots = [...children].map(child => child.pid).filter(Boolean);
  if (!roots.length) return;
  const tree = ownedTree(await processTable(options), roots);
  const owned = new Set([...roots, ...tree.map(row => row.pid)]);
  // A recorded group leader can already have exited while its children live.
  // Only groups led by recorded roots or their descendants are eligible.
  const groups = new Set(tree.filter(row => owned.has(row.group)).map(row => row.group));
  const send = (requested, targets = groups) => {
    for (const group of targets) {
      try { process.kill(-group, requested); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  };
  const identities = new Map(tree.map(row => [row.pid, row.started]));
  const survivors = async () => (await processTable(options)).filter(row => identities.get(row.pid) === row.started && owned.has(row.pid) && !row.zombie);
  send(signal);
  const gracefulDeadline = performance.now() + 2000;
  // Non-child descendants have no ChildProcess exit event in this process.
  // Observe the OS table with a bounded cleanup grace period, never a test's
  // execution deadline. Zombies are exited processes waiting for OS reaping.
  while ((await survivors()).length && performance.now() < gracefulDeadline) await delay(50, undefined, options);
  const stubborn = await survivors();
  if (!stubborn.length) return;
  send("SIGKILL", new Set(stubborn.map(row => row.group).filter(group => groups.has(group))));
  const forcedDeadline = performance.now() + 5000;
  let remaining;
  do {
    remaining = await survivors();
    if (!remaining.length) return;
    await delay(50, undefined, options);
  } while (performance.now() < forcedDeadline);
  throw new Error(`Cancelled test processes did not exit: ${remaining.map(row => row.pid).join(", ")}`);
}
