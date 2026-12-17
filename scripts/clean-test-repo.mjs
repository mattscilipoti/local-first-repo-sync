// Remove what interrupted runs of test/real-github*.test.mjs and the probe scripts left in the test repository.
// Those runs delete their own files at the end; one that is killed, or fails before its cleanup, leaves
// integration/<run>/devices/*.bin behind. Nothing reads them again (every run uses a new folder), so they only
// clutter the repository. The commits stay in history; this removes files, not history.
//
//   npm run clean:test-repo              lists what it would remove and removes nothing
//   npm run clean:test-repo -- --yes     removes it
//   npm run clean:test-repo -- --yes --all   also removes runs from the last hour (default: leave them, since
//                                        a run may still be going)
//
// Uses the same variables as the tests: REPO_SYNC_TEST_REPO (owner/name) and REPO_SYNC_TEST_TOKEN. It touches
// only files under integration/ and repo-sync-it-go-<random>/, and refuses a repository whose name does not contain "test" or that is public,
// so a wrong variable cannot point it at a real repository. Each removal is one commit (GitHub's API has no
// batch delete), so a big backlog takes a while.
import { GitHubTransport } from "../src/transports/github.js";

const repo = process.env.REPO_SYNC_TEST_REPO;
const token = process.env.REPO_SYNC_TEST_TOKEN;
if (!repo || !token) throw new Error("set REPO_SYNC_TEST_REPO and REPO_SYNC_TEST_TOKEN");
const really = process.argv.includes("--yes");
const all = process.argv.includes("--all");
const ROOT = "integration";

if (!/test/i.test(repo.split("/")[1] ?? "")) throw new Error(`${repo}: the repository name must contain "test"; this only cleans a test repository`);
const transport = new GitHubTransport({ repo, token });
const { private: isPrivate } = await transport.verify();
if (!isPrivate) throw new Error(`${repo} is public; refusing`);

/** Every file under a folder, found through the contents API (the transport lists one folder's files only). */
async function filesUnder(path) {
  const response = await transport.request("GET", transport.contents(path));
  if (response.status === 404) return [];
  if (!response.ok) throw transport.errorFor(response, `list ${path}`);
  const found = [];
  for (const entry of await response.json()) {
    if (entry.type === "file") found.push({ path: entry.path, sha: entry.sha });
    else if (entry.type === "dir") found.push(...(await filesUnder(entry.path)));
  }
  return found;
}

/** The start of a run named <YYYYMMDDTHHMMSSZ>-..., or null for a name that is not one of ours. */
function startOf(path) {
  const match = /^integration\/(?:probe-)?(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z?-/.exec(path);
  return match ? Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`) : null;
}

const hourAgo = Date.now() - 3_600_000;
// Runs that start sync work at the app's id (SPEC.md §2), which for them is repo-sync-it-go-<random> at the root.
const rootEntries = await transport.request("GET", transport.contents(""));
const ownApps = rootEntries.ok ? (await rootEntries.json()).filter((e) => e.type === "dir" && /^repo-sync-it-go-[0-9a-f]{8}$/.test(e.name)) : [];
const found = [...(await filesUnder(ROOT))];
for (const dir of ownApps) found.push(...(await filesUnder(dir.path)));
const leftovers = found.filter((f) => all || !(startOf(f.path) > hourAgo));
if (leftovers.length === 0) {
  console.log(`${repo}: nothing to clean under ${ROOT}/`);
} else {
  for (const file of leftovers) console.log(`${really ? "removing" : "would remove"} ${file.path}`);
  if (!really) console.log(`\n${leftovers.length} file(s). Run again with --yes to remove them.`);
  else {
    for (const file of leftovers) {
      const slash = file.path.lastIndexOf("/");
      await transport.remove(file.path.slice(0, slash), file.path.slice(slash + 1), { sha: file.sha, message: "integration test: clean up leftovers" });
    }
    console.log(`\nremoved ${leftovers.length} file(s).`);
  }
}
