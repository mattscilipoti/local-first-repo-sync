// Runs first in `npm run test:github`: says which resources the run will use, and checks that they are there
// and that the token can do what the tests need, so a mistake fails in seconds with every problem listed,
// not a minute in with one. It writes nothing to any repository (a write check on the empty repository would
// make its first commit, which is the thing that test needs to see absent).
//
// What it can and cannot know: GitHub reports whether the token may push (`permissions.push`) when the token
// is allowed to see that; a fine-grained token that hides it passes here and would fail at the first write.
// The token is never printed, only whether it is set. A repository meant to be empty that already has commits is a
// warning, not a stop: the no-commits tests skip themselves and everything else still runs.
import { spawnSync } from "node:child_process";
import { GitHubTransport } from "../src/transports/github.js";

const repo = process.env.REPO_SYNC_TEST_REPO;
const token = process.env.REPO_SYNC_TEST_TOKEN;
const emptyRepo = process.env.REPO_SYNC_TEST_EMPTY_REPO;
const problems = [];
const line = (mark, label, detail) => console.log(`  ${mark} ${label.padEnd(30)} ${detail}`);
const ok = (label, detail) => line("ok  ", label, detail);
const bad = (label, detail) => { problems.push(`${label}: ${detail}`); line("FAIL", label, detail); };
const note = (label, detail) => line("note", label, detail);
// A warning does not stop the run, but is repeated in a box at the end so it cannot be missed.
const warnings = [];
const warn = (label, detail) => { warnings.push(`${label}: ${detail}`); line("WARN", label, detail); };

console.log("test:github will use:");

if (repo) ok("REPO_SYNC_TEST_REPO", repo); else bad("REPO_SYNC_TEST_REPO", "not set (owner/name of a private test repository)");
if (token) ok("REPO_SYNC_TEST_TOKEN", "set (not shown)"); else bad("REPO_SYNC_TEST_TOKEN", "not set");
if (emptyRepo) ok("REPO_SYNC_TEST_EMPTY_REPO", emptyRepo);
else note("REPO_SYNC_TEST_EMPTY_REPO", "not set: the no-commits check will be skipped");
if (process.env.GITHUB_TOKEN) note("GITHUB_TOKEN", "is set and deliberately ignored by these tests");

// Go: the Go half of the run needs 1.27 or later (test/go-helper.mjs skips it quietly otherwise, which would
// look like a pass here).
const goOut = spawnSync("go", ["version"], { encoding: "utf8" });
const goMatch = goOut.status === 0 && /go(\d+)\.(\d+)(?:\.(\d+))?/.exec(goOut.stdout);
if (!goMatch) bad("Go", "not found; the Go tests need Go 1.27 or later");
else if (Number(goMatch[1]) === 1 && Number(goMatch[2]) < 27) bad("Go", `${goMatch[0]} is older than 1.27`);
else ok("Go", goMatch[0]);

/** Check one repository: it exists, is private, and the token may write to it. Returns its transport. */
async function checkRepo(label, name) {
  const transport = new GitHubTransport({ repo: name, token });
  try {
    const { private: isPrivate } = await transport.verify();
    if (!isPrivate) return bad(label, `${name} is public; the tests only write to a private repository`);
    ok(label, `${name}: private, token may write`);
    return transport;
  } catch (error) {
    bad(label, `${name}: ${error.code ?? error.name}: ${error.message}`);
  }
}

if (repo && token) {
  const main = await checkRepo("test repository", repo);
  if (main && !/test/i.test(repo.split("/")[1] ?? "")) note("test repository", `name has no "test"; npm run clean:test-repo would refuse it`);
  if (emptyRepo) {
    const empty = await checkRepo("empty repository", emptyRepo);
    if (empty) {
      // 409 is how GitHub answers the commits of a repository with none; the no-commits tests need that.
      const commits = await empty.request("GET", `/repos/${emptyRepo}/commits?per_page=1`);
      if (commits.status === 409) ok("empty repository has no commits", "as the check needs");
      else warn("empty repository has no commits", `${emptyRepo} already has commits (status ${commits.status}); the no-commits checks will be SKIPPED`);
    }
  }
  const limit = await new GitHubTransport({ repo, token }).request("GET", "/rate_limit").catch(() => null);
  if (limit?.ok) {
    const { remaining, limit: total } = (await limit.json()).resources.core;
    if (remaining < 200) bad("API rate limit", `${remaining} of ${total} requests left; a run uses about 150`);
    else ok("API rate limit", `${remaining} of ${total} requests left`);
  }
}

if (warnings.length) {
  const bar = "!".repeat(78);
  console.warn(`\n${bar}\nWARNING: some checks will not run.`);
  for (const w of warnings) console.warn(`  - ${w}`);
  console.warn(`  To run the no-commits checks, delete that repository and create it again as private with no README.\n${bar}`);
}
if (problems.length) {
  console.error(`\n${problems.length} problem${problems.length > 1 ? "s" : ""}; nothing was run.`);
  process.exit(1);
}
console.log(warnings.length ? "\nResources available, with the warning above.\n" : "\nAll resources available.\n");
