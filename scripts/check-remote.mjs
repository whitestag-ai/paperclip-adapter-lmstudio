#!/usr/bin/env node
// prebuild guard: refuse to build when the current branch is behind its upstream.
//
// Why: dist/ is what Paperclip actually loads. If a commit reached this folder
// only as a built dist/ (e.g. via a synced folder) and never as source, a local
// build silently overwrites the live fix with older code. Checking
// `HEAD..@{u}` before building catches that.
//
// Skip with ADAPTER_SKIP_REMOTE_CHECK=1. Offline (fetch fails) only warns.
import { execFileSync } from "node:child_process";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function main() {
  if (process.env.ADAPTER_SKIP_REMOTE_CHECK === "1") {
    console.warn("[check-remote] skipped (ADAPTER_SKIP_REMOTE_CHECK=1)");
    return 0;
  }
  try {
    git("rev-parse", "--is-inside-work-tree");
  } catch {
    return 0; // not a git checkout (e.g. installed package): nothing to compare
  }
  let upstream;
  try {
    upstream = git("rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}");
  } catch {
    console.warn("[check-remote] branch has no upstream, check skipped");
    return 0;
  }
  const remote = upstream.split("/")[0];
  try {
    git("fetch", "--quiet", remote);
  } catch (err) {
    console.warn(`[check-remote] fetch from ${remote} failed, comparing with last known state: ${String(err.message).split("\n")[0]}`);
  }
  const behind = git("log", "--oneline", `HEAD..${upstream}`);
  if (behind) {
    console.error(`[check-remote] HEAD is behind ${upstream}. Building now would overwrite dist/ with older code.`);
    console.error(behind);
    console.error("Pull/rebase first, or set ADAPTER_SKIP_REMOTE_CHECK=1 if you really mean it.");
    return 1;
  }
  return 0;
}

process.exit(main());
