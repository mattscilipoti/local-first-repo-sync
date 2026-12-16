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
// The same holds for a format v1 file (version byte 1, what Squirrel Tracks wrote before v2): SPEC.md §5
// calls it malformed, because v2 code cannot read it, but it decrypts with the old app's key. It is
// listed as "format v1" and, like a newer file, never deleted by --unreadable or without --force.

import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import { open } from "../format.js";
import { SNAPSHOT_FILE, devicesDir, snapshotsOf, validAppId, validProject, validRepo, validSecret, validToken } from "../names.js";
import { parseRecoveryRecord, wrapBackup } from "../recovery.js";
import { GitHubTransport } from "../transports/github.js";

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
  v1: "format v1, from the old app (cannot check; may hold data)",
};

/**
 * format.open's outcome, except that a format v1 file is "v1" rather than "malformed". Only this tool makes
 * the distinction: it is the one that deletes files, and a v1 file may be the only copy of old data.
 */
function outcomeOf(result, bytes) {
  return result.outcome === "malformed" && bytes[0] === 1 ? "v1" : result.outcome;
}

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
    else if (validRepo(arg) && !SNAPSHOT_FILE.test(arg) && !parsed.repo) parsed.repo = arg;
    else if (SNAPSHOT_FILE.test(arg) || /^[0-9a-f]{16}$/.test(arg)) parsed.names.push(arg.endsWith(".bin") ? arg : `${arg}.bin`);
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

/** (name, bytes) => format.open's result for a device file, or null without a key (nothing can be checked). */
function makeReader({ appId, project, secret }) {
  if (!secret) return null;
  // The AAD binds each file to the device it is named for, so the name gives the deviceId.
  return (name, bytes) => open({ secret, appId, project, deviceId: name.slice(0, 16), file: bytes });
}

async function listDevices(transport, dir, read) {
  const { files } = await transport.list(dir);
  const devices = [];
  for (const file of snapshotsOf(files)) {
    const device = { name: file.name, sha: file.sha, size: file.size, date: null, outcome: null };
    device.date = await transport.lastChanged(dir, file.name);
    // By the listing entry's sha, never by path (docs/design-notes.md §20), so the outcome is the file's own.
    if (read) {
      const bytes = await transport.read(dir, file);
      device.outcome = outcomeOf(await read(file.name, bytes), bytes);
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
async function recover({ transport, dir, read, args, appId, out }) {
  if (!read) {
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
        ref = await transport.commitAt(until);
        if (!ref) {
          out(`There is no commit at or before ${at}. Nothing was written.`);
          return 1;
        }
      } else {
        ref = at;
      }
      out(`Using the repository as of ${at} (commit ${ref.slice(0, 8)}).`);
    }
    const files = snapshotsOf((await transport.list(dir, { ref: ref || undefined })).files);
    if (!files.length) {
      out(
        ref
          ? `There are no device files at ${at} (or that commit, branch or tag does not exist). Nothing was written.`
          : "There are no device files in the repository. Nothing was written.",
      );
      return 1;
    }
    const doc = new Y.Doc();
    let merged = 0;
    let skippedNewer = 0;
    for (const file of files) {
      // file comes from the listing at ref, and its sha names those exact bytes, so read() needs no ref.
      // Never by path: the contents API serves some files converted to UTF-8 (docs/design-notes.md §20).
      const bytes = await transport.read(dir, file);
      const result = await read(file.name, bytes);
      if (result.outcome === "newer") {
        out(`  skipped ${file.name} (written by a newer app version; update this tool)`);
        skippedNewer++;
      } else if (result.outcome === "ok") {
        Y.applyUpdate(doc, result.plaintext);
        merged++;
        out(`  merged ${file.name}`);
      } else {
        const outcome = outcomeOf(result, bytes);
        out(`  skipped ${file.name} (${OUTCOME_TEXT[outcome].replace("UNREADABLE ", "unreadable: ")})`);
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
      record = parseRecoveryRecord(readFileSync(args.flags.record, "utf8"));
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
  const transport = new GitHubTransport({ repo, token, fetch });
  const dir = devicesDir(project);
  const read = makeReader({ appId, project, secret: link?.secret });

  if (args.command === "recover") return recover({ transport, dir, read, args, appId, out });

  try {
    const devices = await listDevices(transport, dir, read);
    if (args.command === "list") {
      out(`${repo}: ${devices.length} device file${devices.length === 1 ? "" : "s"} in ${dir}`);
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
      await transport.remove(dir, device.name, { sha: device.sha, message: `Remove device file ${device.name.slice(0, 8)}` });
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
