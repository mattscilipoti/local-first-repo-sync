#!/usr/bin/env node
// List, clean up and recover the per-device files in a sync repository.
//
//   export GITHUB_TOKEN=github_pat_...        # fine-grained token, Contents read/write on the repo
//   export REPO_SYNC_LINK='https://.../#repo=owner/name&project=my-app&secret=...'  # optional, enables checks
//   local-first-repo-sync list owner/name --app my-app
//   local-first-repo-sync delete owner/name 0123456789abcdef.bin --app my-app
//   local-first-repo-sync delete owner/name --unreadable --app my-app
//   local-first-repo-sync recover --record recovery.json --out restored.backup [--at <date|commit>]
//
// The token comes from the environment, never from an argument, so it stays out of shell history.
//
// Ported from Squirrel Tracks' scripts/devices.cjs (commit 3301357). Changed for format v2: the key
// depends on the app id, which a link does not carry (SPEC.md §7), so readability checks need --app or
// a recovery record (which names its app). A file from a newer format version is no longer treated as
// unreadable: deleting it would destroy data this tool cannot see, so it needs --force like any other.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { RepoSync } from "../repo-sync.js";
import { DEVICE_FILE, validAppId, validProject, validRepo, validSecret, validToken } from "../names.js";
import { parseRecord, wrapBackup } from "../recovery.js";

const USAGE = `Usage:
  local-first-repo-sync list    [owner/name] [--app <appId>]
  local-first-repo-sync delete  [owner/name] <file.bin>... | --unreadable   [--yes] [--force] [--dry-run]
  local-first-repo-sync recover [owner/name] [--record <file>] --out <file.backup> [--at <date|commit>]

Every command takes --project <folder> for the folder that holds the app's devices/ folder. It
defaults to the one in the sync link or recovery record, otherwise to the app id. --project ""
means the repository root.

--app <appId> names the app that wrote the files. The key depends on it, and a sync link does not
carry it, so checking or recovering files from a link needs --app. A recovery record names its app.

Environment:
  GITHUB_TOKEN    required. A token with Contents read/write on the repository.
  REPO_SYNC_LINK  optional. The sync link from the app. It carries the repository, project and key,
                  so the tool can tell which device files are readable. Without it (or --record),
                  nothing can be identified as unreadable.

recover:
  Reads every device file, decrypts it with the key from --record (a saved recovery record) or
  REPO_SYNC_LINK, merges them and writes a backup file the app can import. Unreadable files are
  reported and skipped. --at restores the repository as it was at a date (e.g.
  2026-11-20T18:00:00Z) or commit, to undo unwanted changes that synced everywhere. Nothing in the
  repository is changed.

delete:
  Files that cannot be decrypted (a different key, damaged, or not a sync file) can be deleted
  freely. A readable file holds a device's data that other devices may not have merged yet, and a
  file from a newer app version may hold data this tool cannot read, so deleting either needs
  --force. --dry-run shows what would happen. --yes skips the typed confirmation.`;

// Outcomes (SPEC.md §5) that mean "this file can never be read with this key": safe to delete.
const UNREADABLE = new Set(["wrong-key", "damaged", "malformed"]);
const OUTCOME_TEXT = {
  ok: "readable",
  "wrong-key": "UNREADABLE (different key)",
  damaged: "UNREADABLE (damaged, or copied from another device)",
  malformed: "UNREADABLE (not a sync file)",
  newer: "newer app version (cannot check)",
};

export function parseArgs(argv) {
  const parsed = { command: null, repo: null, names: [], flags: {} };
  const flagNames = {
    "--yes": "yes",
    "--force": "force",
    "--unreadable": "unreadable",
    "--dry-run": "dryRun",
    "--record": "record",
    "--out": "out",
    "--at": "at",
    "--project": "project",
    "--app": "app",
    "--help": "help",
    "-h": "help",
  };
  const valueFlags = new Set(["record", "out", "at", "project", "app"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (valueFlags.has(flagNames[arg])) {
      if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`);
      parsed.flags[flagNames[arg]] = argv[++i];
    } else if (flagNames[arg]) parsed.flags[flagNames[arg]] = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown option ${arg}`);
    else if (!parsed.command) parsed.command = arg;
    else if (validRepo(arg) && !DEVICE_FILE.test(arg) && !parsed.repo) parsed.repo = arg;
    else if (DEVICE_FILE.test(arg) || /^[0-9a-f]{16}$/.test(arg)) parsed.names.push(arg.endsWith(".bin") ? arg : `${arg}.bin`);
    else throw new Error(`Do not understand "${arg}".`);
  }
  return parsed;
}

/** { repo, project, secret } from a sync link (SPEC.md §7), or null. */
export function parseLink(text) {
  if (!text) return null;
  const hash = text.includes("#") ? text.slice(text.indexOf("#")) : text;
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const repo = params.get("repo");
  const secret = params.get("secret");
  const project = params.get("project") ?? "";
  const host = params.get("host") ?? "github";
  if (host !== "github" || !validRepo(repo) || !validSecret(secret) || !validProject(project)) return null;
  return { repo, secret, project };
}

/**
 * A RepoSync used only for its API calls and decryption; it never syncs a document. Without a key the
 * app id and secret are placeholders: the client then only lists and deletes, and never decrypts.
 */
function makeClient({ appId, repo, project, token, secret, fetch }) {
  const items = new Map();
  const storage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: (key) => items.delete(key),
  };
  const client = new RepoSync({
    appId: appId || "unknown-app",
    project,
    Y: null,
    doc: null,
    storage,
    fetch,
    subtle: webcrypto.subtle,
    randomBytes: (count) => webcrypto.getRandomValues(new Uint8Array(count)),
    autoSchedule: false,
  });
  client.save({ repo, project, token, secret: secret || "x".repeat(22) });
  return client;
}

async function listDevices(client, repo, canCheck) {
  const dir = `/repos/${repo}/contents/${client.dir}`;
  const response = await client.request("GET", dir);
  if (response.status === 404) return [];
  if (!response.ok) throw client.errorFor(response, "list the device files");
  const files = (await response.json()).filter((file) => file.type === "file" && DEVICE_FILE.test(file.name));
  const devices = [];
  for (const file of files) {
    const device = { name: file.name, sha: file.sha, size: file.size, date: null, outcome: null };
    const commits = await client.request(
      "GET",
      `/repos/${repo}/commits?path=${encodeURIComponent(`${client.dir}/${file.name}`)}&per_page=1`,
    );
    if (commits.ok) device.date = (await commits.json())[0]?.commit?.committer?.date || null;
    if (canCheck) {
      const content = await client.request("GET", `${dir}/${file.name}`, { raw: true });
      if (!content.ok) throw client.errorFor(content, "download a device file");
      device.outcome = (await client.readFile(file.name, new Uint8Array(await content.arrayBuffer()))).outcome;
    }
    devices.push(device);
  }
  return devices;
}

function describe(device) {
  const kb = `${(device.size / 1024).toFixed(1)} KB`.padStart(9);
  const when = (device.date || "unknown").replace("T", " ").slice(0, 16).padEnd(16);
  const status = device.outcome ? OUTCOME_TEXT[device.outcome] : "not checked";
  return `  ${device.name}  ${kb}  ${when}  ${status}`;
}

/** Merge every readable device file (as of --at, if given) into one backup file. */
async function recover({ client, repo, args, canCheck, appId, out }) {
  if (!canCheck) {
    out("recover needs the key: use --record <recovery record>, or set REPO_SYNC_LINK and --app.");
    return 2;
  }
  if (!args.flags.out) {
    out("recover needs --out <file.backup>.");
    return 2;
  }
  try {
    let ref = "";
    const at = args.flags.at;
    if (at) {
      if (/^\d{4}-\d{2}-\d{2}/.test(at)) {
        const until = new Date(at);
        if (Number.isNaN(until.getTime())) {
          out(`Do not understand the date "${at}".`);
          return 2;
        }
        const response = await client.request(
          "GET",
          `/repos/${repo}/commits?until=${encodeURIComponent(until.toISOString())}&per_page=1`,
        );
        if (!response.ok) throw client.errorFor(response, "look up that date");
        const commit = (await response.json())[0];
        if (!commit) {
          out(`There is no commit at or before ${at}. Nothing was written.`);
          return 1;
        }
        ref = commit.sha;
      } else {
        ref = at;
      }
      out(`Using the repository as of ${at} (commit ${ref.slice(0, 8)}).`);
    }
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const dir = `/repos/${repo}/contents/${client.dir}`;
    const listing = await client.request("GET", `${dir}${query}`);
    if (listing.status === 404) {
      out(
        ref
          ? `There are no device files at ${at} (or that commit, branch or tag does not exist). Nothing was written.`
          : "There are no device files in the repository. Nothing was written.",
      );
      return 1;
    }
    if (!listing.ok) throw client.errorFor(listing, "list the device files");
    const files = (await listing.json()).filter((file) => file.type === "file" && DEVICE_FILE.test(file.name));
    const doc = new Y.Doc();
    let merged = 0;
    let skippedNewer = 0;
    for (const file of files) {
      const content = await client.request("GET", `${dir}/${file.name}${query}`, { raw: true });
      if (!content.ok) throw client.errorFor(content, "download a device file");
      const result = await client.readFile(file.name, new Uint8Array(await content.arrayBuffer()));
      if (result.outcome === "newer") {
        out(`  skipped ${file.name} (written by a newer app version; update this tool)`);
        skippedNewer++;
      } else if (result.outcome === "ok") {
        Y.applyUpdate(doc, result.plaintext);
        merged++;
        out(`  merged ${file.name}`);
      } else {
        out(`  skipped ${file.name} (${OUTCOME_TEXT[result.outcome].replace("UNREADABLE ", "unreadable: ")})`);
      }
    }
    if (!merged) {
      out("No file could be read with this key. Nothing was written.");
      return 1;
    }
    if (skippedNewer)
      out(
        `Warning: ${skippedNewer} file${skippedNewer === 1 ? " was" : "s were"} written by a newer app version and left out of this backup.`,
      );
    writeFileSync(args.flags.out, wrapBackup(Y.encodeStateAsUpdate(doc), { app: appId }));
    out(`Wrote ${args.flags.out} from ${merged} device file${merged === 1 ? "" : "s"}.`);
    out("Import it in the app. Importing merges; it does not replace.");
    return 0;
  } catch (error) {
    out(`Error: ${error.message}`);
    return 1;
  }
}

export async function run({ argv, env = process.env, fetch = globalThis.fetch, stdout = process.stdout, confirm = async () => "" }) {
  const out = (line = "") => stdout.write(`${line}\n`);
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    out(`${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (args.flags.help || !args.command) {
    out(USAGE);
    return args.flags.help ? 0 : 2;
  }
  if (!["list", "delete", "recover"].includes(args.command)) {
    out(`Unknown command "${args.command}".\n\n${USAGE}`);
    return 2;
  }
  const token = env.GITHUB_TOKEN;
  if (!validToken(token)) {
    out("Set GITHUB_TOKEN to an access token with Contents read/write on the repository.");
    return 2;
  }
  if (args.flags.app !== undefined && !validAppId(args.flags.app)) {
    out(`"${args.flags.app}" is not a valid app id (lowercase letters, digits and dashes).`);
    return 2;
  }
  let record = null;
  if (args.flags.record) {
    try {
      record = parseRecord(readFileSync(args.flags.record, "utf8"));
    } catch (error) {
      out(`Recovery record: ${error.message}`);
      return 2;
    }
    if (args.flags.app && args.flags.app !== record.app) {
      out(`The recovery record is for the app "${record.app}", not "${args.flags.app}".`);
      return 2;
    }
  }
  const appId = record ? record.app : args.flags.app;
  const link = record ? { repo: record.repo, secret: record.secret, project: record.project } : parseLink(env.REPO_SYNC_LINK);
  if (!record && env.REPO_SYNC_LINK && !link) {
    out("REPO_SYNC_LINK is not a valid sync link (expected ...#repo=owner/name&secret=...).");
    return 2;
  }
  if (link && !appId) {
    out("The sync link does not say which app wrote the files, and the key depends on it. Add --app <appId>.");
    return 2;
  }
  const repo = args.repo || link?.repo;
  if (!repo) {
    out("Say which repository: add owner/name, or set REPO_SYNC_LINK.");
    return 2;
  }
  if (link && link.repo !== repo) {
    out(
      `${record ? "The recovery record" : "REPO_SYNC_LINK"} is for ${link.repo}, not ${repo}. Its key would not match this repository.`,
    );
    return 2;
  }
  const canCheck = Boolean(link);
  // A link or record names its project; otherwise the app's default (its own id), or --project.
  const project = args.flags.project ?? (link ? link.project : appId);
  if (project === undefined) {
    out('Say which project folder: add --app <appId> or --project <folder> (--project "" for the repository root).');
    return 2;
  }
  if (!validProject(project)) {
    out(`"${project}" is not a valid project folder.`);
    return 2;
  }
  const client = makeClient({ appId, repo, project, token, secret: link?.secret, fetch });

  if (args.command === "recover") return recover({ client, repo, args, canCheck, appId, out });

  try {
    const devices = await listDevices(client, repo, canCheck);
    if (args.command === "list") {
      out(`${repo}: ${devices.length} device file${devices.length === 1 ? "" : "s"} in ${client.dir}`);
      devices.forEach((device) => out(describe(device)));
      if (!canCheck && devices.length) out("\nSet REPO_SYNC_LINK (and --app) to see which files are readable.");
      return 0;
    }

    // delete
    if (args.flags.unreadable && !canCheck) {
      out("--unreadable needs REPO_SYNC_LINK (and --app) or --record, to know which files cannot be read.");
      return 2;
    }
    const targets = new Map();
    for (const name of args.names) {
      const device = devices.find((entry) => entry.name === name);
      if (!device) {
        out(`${name} is not in ${repo}. Nothing was deleted.`);
        return 1;
      }
      targets.set(name, device);
    }
    if (args.flags.unreadable)
      devices.filter((device) => UNREADABLE.has(device.outcome)).forEach((d) => targets.set(d.name, d));
    if (!targets.size) {
      out("Nothing to delete. Name a file, or use --unreadable.");
      return args.names.length || args.flags.unreadable ? 0 : 2;
    }
    const risky = [...targets.values()].filter((device) => !UNREADABLE.has(device.outcome));
    if (risky.length && !args.flags.force) {
      out("Refusing to delete files that may hold data no other device has merged yet:");
      risky.forEach((device) => out(describe(device)));
      out("\nMake sure every device has synced, then add --force.");
      return 1;
    }
    out(`Will delete from ${repo}:`);
    targets.forEach((device) => out(describe(device)));
    if (args.flags.dryRun) {
      out("\nDry run: nothing was deleted.");
      return 0;
    }
    if (!args.flags.yes) {
      const typed = await confirm(`\nType the repository name (${repo}) to confirm: `);
      if (String(typed).trim() !== repo) {
        out("Not confirmed. Nothing was deleted.");
        return 1;
      }
    }
    for (const device of targets.values()) {
      const response = await client.request("DELETE", `/repos/${repo}/contents/${client.dir}/${device.name}`, {
        body: { message: `Remove device file ${device.name.slice(0, 8)}`, sha: device.sha },
      });
      if (!response.ok) throw client.errorFor(response, `delete ${device.name}`);
      out(`  deleted ${device.name}`);
    }
    return 0;
  } catch (error) {
    out(`Error: ${error.message}`);
    return 1;
  }
}

// Run only when started as a command (npm links the bin, hence realpath), not when imported by tests.
const startedDirectly = process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (startedDirectly) {
  const { createInterface } = await import("node:readline");
  const confirm = (question) =>
    process.stdin.isTTY
      ? new Promise((resolve) => {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          rl.question(question, (answer) => {
            rl.close();
            resolve(answer);
          });
        })
      : Promise.resolve("");
  run({ argv: process.argv.slice(2), confirm }).then((code) => process.exit(code));
}
