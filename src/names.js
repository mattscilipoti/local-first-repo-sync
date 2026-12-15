// The name rules of SPEC.md §2, in one place so the core, the recovery record and the CLI agree.

export const APP_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const DEVICE_ID = /^[0-9a-f]{16}$/;
export const SECRET = /^[A-Za-z0-9_-]{22}$/;
export const SNAPSHOT_FILE = /^[0-9a-f]{16}\.bin$/;
export const DIR = "devices";

/** The snapshots in a directory listing: only names like 0123456789abcdef.bin count (SPEC.md §3). */
export const snapshotsOf = (files) => files.filter((file) => SNAPSHOT_FILE.test(file.name));

export const validAppId = (appId) => typeof appId === "string" && APP_ID.test(appId);
export const validDeviceId = (id) => typeof id === "string" && DEVICE_ID.test(id);
export const validSecret = (secret) => typeof secret === "string" && SECRET.test(secret);
export const validRepo = (repo) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo || "");
// A token is not part of the wire format; this only catches obvious typos before a network call.
export const validToken = (token) => /^[A-Za-z0-9_]{20,}$/.test(token || "");

/** "" (the repository root) or a folder path such as "triplog". */
export function validProject(project) {
  if (project === "") return true;
  return (
    typeof project === "string" &&
    project.length <= 100 &&
    project.split("/").every((part) => /^[A-Za-z0-9_.-]+$/.test(part) && !/^\.+$/.test(part))
  );
}

/** The folder that holds the snapshots for a project. */
export const devicesDir = (project) => (project ? `${project}/${DIR}` : DIR);

/** The project a devices directory belongs to, or null if the path is not a devices directory. */
export function projectFromDir(dir) {
  if (dir === DIR) return "";
  const suffix = `/${DIR}`;
  if (typeof dir !== "string" || !dir.endsWith(suffix)) return null;
  const project = dir.slice(0, -suffix.length);
  return project && validProject(project) ? project : null;
}
