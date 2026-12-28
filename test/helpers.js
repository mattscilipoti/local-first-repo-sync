// Shared test setup. Squirrel Tracks' tests used its own DataStore; here a device's data is a plain
// Yjs map, because an app's data model does not belong in this package (AGENTS.md).
import assert from "node:assert/strict";
import * as Y from "yjs";
import { RepoSync } from "../src/repo-sync.js";
import * as format from "../src/format.js";
import { TOKEN, REPO } from "../src/testing/fake-github.js";

export const APP = "test-app";
export const SECRET_X = "x".repeat(22);
export const SECRET_Y = "y".repeat(22);
export const SECRET_Z = "z".repeat(22);

export function memoryStorage() {
  const map = new Map();
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

/** A device: a Yjs doc whose data is the map "items", synced by RepoSync through the fake. */
export function device(github, { storage = memoryStorage(), appId = APP, project, doc = new Y.Doc(), state, now } = {}) {
  // fetch goes through a handler the test can swap (interceptFetch), since RepoSync's own fetch is private.
  let handler = github.fetch;
  const fetch = (url, init) => handler(url, init);
  // state: (doc) => a state over that doc, for a test that needs the app to decline a file (see scenarios.test.mjs).
  const sync = new RepoSync({ appId, project, ...(state ? { state: state(doc) } : { Y, doc }), storage, fetch, backgroundSync: false, ...(now ? { now } : {}) });
  const items = doc.getMap("items");
  return {
    doc,
    sync,
    storage,
    /** Route this device's requests through fn(url, init, realFetch) until restoreFetch(). */
    interceptFetch: (fn) => (handler = (url, init = {}) => fn(url, init, github.fetch)),
    restoreFetch: () => (handler = github.fetch),
    set: (key, value = true) => items.set(key, value),
    keys: () => [...items.keys()].sort(),
    get: (key) => items.get(key),
  };
}

/**
 * Put a file in d's own name, sealed under secret, as if d had published under that key earlier. Tests
 * use it for "a device that went its own way": since R13 a device whose key is in doubt no longer writes
 * its first file, so such a file can no longer be made by joining with the wrong secret.
 */
export async function seedOwnFile(github, d, secret, { appId = APP, project = APP } = {}) {
  const key = `${appId}:device-id`;
  if (!d.storage.getItem(key))
    d.storage.setItem(key, Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex"));
  const deviceId = d.storage.getItem(key);
  const bytes = await format.seal({
    secret,
    appId,
    project,
    deviceId,
    counter: 1,
    plaintext: Y.encodeStateAsUpdate(new Y.Doc()),
    iv: crypto.getRandomValues(new Uint8Array(format.IV_BYTES)),
  });
  github.folder(project ? `${project}/devices` : "devices").set(`${deviceId}.bin`, { bytes, date: github.now().toISOString() });
  github.version++;
  github.commit();
  return `${deviceId}.bin`;
}

/** The link fragment for a repository, project and secret, as another device would open it. */
export const linkFor = (secret, { repo = REPO, project = APP } = {}) =>
  `#${new URLSearchParams(project ? { repo, project, secret } : { repo, secret })}`;

/** guest opens host's link, then enters a token. */
export async function join(host, guest, token = TOKEN, linkOptions) {
  const link = host.sync.syncLink("https://example.org/");
  assert.equal(guest.sync.joinFromLink(link.slice(link.indexOf("#")), linkOptions), true);
  await guest.sync.connect({ repo: REPO, token });
}

export const keysOfState = (state) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return [...doc.getMap("items").keys()].sort();
};
