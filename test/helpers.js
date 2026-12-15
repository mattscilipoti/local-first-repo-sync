// Shared test setup. Squirrel Tracks' tests used its own DataStore; here a device's data is a plain
// Yjs map, because an app's data model does not belong in this package (AGENTS.md).
import assert from "node:assert/strict";
import * as Y from "yjs";
import { RepoSync } from "../src/repo-sync.js";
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
export function device(github, { storage = memoryStorage(), appId = APP, project, doc = new Y.Doc() } = {}) {
  // fetch goes through a handler the test can swap (interceptFetch), since RepoSync's own fetch is private.
  let handler = github.fetch;
  const fetch = (url, init) => handler(url, init);
  const sync = new RepoSync({ appId, project, Y, doc, storage, fetch, backgroundSync: false });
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

/** The link fragment for a repository, project and secret, as another device would open it. */
export const linkFor = (secret, { repo = REPO, project = APP } = {}) =>
  `#${new URLSearchParams(project ? { repo, project, secret } : { repo, secret })}`;

/** guest opens host's link, then enters a token. */
export async function join(host, guest, token = TOKEN) {
  const link = host.sync.syncLink("https://example.org/");
  assert.equal(guest.sync.joinFromLink(link.slice(link.indexOf("#"))), true);
  await guest.sync.connect({ repo: REPO, token });
}

export const keysOfState = (state) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return [...doc.getMap("items").keys()].sort();
};
