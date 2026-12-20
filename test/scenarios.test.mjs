// Runs test-scenarios/rounds-v2.json against RepoSync and the fake GitHub. The scenarios are the shared,
// language-independent checks of the round rules (SPEC.md §9, R1-R14); a Go or Kotlin implementation runs
// the same file with its own runner (see test-scenarios/README.md). Each scenario is named by the rules it
// covers, so test/spec-coverage.test.mjs also counts it.
//
// The toy app: a device's state is a set of strings (a Yjs map here). Merging is union.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import * as format from "../src/format.js";
import { FakeGitHub, TOKEN } from "../src/testing/fake-github.js";
import { StateFromNewerAppError } from "../src/errors.js";
import { yjsState } from "../src/yjs-state.js";
import { device, keysOfState, linkFor } from "./helpers.js";

const spec = JSON.parse(readFileSync(new URL("../test-scenarios/rounds-v2.json", import.meta.url)));
const { appId, project, repo } = spec;

/**
 * The toy app's state over a Yjs doc, with its one rule about versions: a state that contains the item "@newer"
 * is one this version of the app cannot read, so merge declines it before writing anything.
 */
function toyState(doc) {
  const state = yjsState({ Y, doc });
  return {
    ...state,
    merge: (bytes) => {
      const probe = new Y.Doc();
      Y.applyUpdate(probe, bytes);
      if (probe.getMap("items").has("@newer")) throw new StateFromNewerAppError();
      return state.merge(bytes);
    },
  };
}

/** Seal a scenario file with this package's own format code, under a fixed IV. */
async function sealFile(file, github) {
  const dir = file.dir ?? `${project}/devices`;
  const fileProject = dir.slice(0, -"/devices".length);
  const doc = new Y.Doc();
  for (const item of file.items) doc.getMap("items").set(item, true);
  let bytes = await format.seal({
    secret: spec.secrets[file.secret],
    appId: file.dir ? fileProject : appId,
    project: fileProject,
    deviceId: spec.devices[file.device],
    counter: file.counter,
    plaintext: Y.encodeStateAsUpdate(doc),
    iv: new Uint8Array(12).fill(file.counter & 0xff),
  });
  if (file.tamper === "flip-ciphertext-bit") bytes[20] ^= 1;
  if (file.tamper === "version-1") bytes[0] = 1;
  if (file.tamper === "version-3") bytes[0] = 3;
  github.folder(dir).set(`${spec.devices[file.device]}.bin`, { bytes, date: github.now().toISOString() });
  github.version++;
  github.commit();
}

// Every file except this device's own, as hex, so a change to anyone else's file shows. Empty directories are
// left out: the fake creates one when it is first looked at, and an empty one holds nothing to change.
const snapshot = (github, exceptName) =>
  JSON.stringify(
    [...github.dirs]
      .map(([dir, files]) => [dir, [...files].filter(([n]) => !(dir === `${project}/devices` && n === exceptName)).map(([n, f]) => [n, Buffer.from(f.bytes).toString("hex")])])
      .filter(([, files]) => files.length),
  );

for (const scenario of spec.scenarios) {
  test(`scenario: ${scenario.name} (${scenario.covers.join(", ")})`, async () => {
    const github = new FakeGitHub({ repo, project, noCommits: Boolean(scenario.repo.noCommits), push: scenario.repo.push !== false });
    for (const file of scenario.repo.files) await sealFile(file, github);
    let clock = Date.now(); // moved by `wait` steps, for the hold-off after a rate limit
    const d = device(github, { appId, project, state: toyState, now: () => new Date(clock) });
    const ownId = spec.devices.A;
    const ownName = `${ownId}.bin`;
    d.storage.setItem(`${appId}:device-id`, ownId);
    for (const item of scenario.device.items) d.set(item);

    // One interceptor sees every request: it counts them and applies the host's scripted misbehaviour.
    let calls = [];
    let failPut = null;
    let failGet = null;
    let onListing = null;
    let listings = 0;
    d.interceptFetch(async (url, init, realFetch) => {
      const method = init.method || "GET";
      calls.push({ method, path: new URL(url).pathname });
      if (method === "PUT" && failPut?.times > 0) {
        failPut.times--;
        return new Response(JSON.stringify({ message: "stale" }), { status: failPut.status });
      }
      if (method === "GET" && /\/git\/blobs\/[0-9a-f]{40}$/.test(new URL(url).pathname) && failGet?.times > 0) {
        failGet.times--;
        return new Response(JSON.stringify({ message: "server error" }), { status: failGet.status });
      }
      const response = await realFetch(url, init);
      if (method === "GET" && /\/contents\/[^?]*\/devices$/.test(new URL(url).pathname) && onListing && ++listings === onListing.nth) {
        await sealFile(onListing.putFile, github);
        onListing = null;
        others = snapshot(github, ownName); // the host did this, not the device
      }
      return response;
    });

    let others = snapshot(github, ownName);
    const outcome = async (promise) => {
      try {
        await promise;
        return "ok";
      } catch (error) {
        return error.code ?? `threw ${error}`;
      }
    };

    for (const [index, step] of scenario.steps.entries()) {
      const where = `step ${index + 1} (${step.op})`;
      calls = [];
      listings = 0;
      const ownBefore = github.files.get(ownName) && Buffer.from(github.files.get(ownName).bytes).toString("hex");
      let result = "ok";
      if (step.op === "connect") {
        if (scenario.device.secret) assert.equal(d.sync.joinFromLink(linkFor(spec.secrets[scenario.device.secret], { repo, project })), true);
        result = await outcome(d.sync.connect({ repo, token: TOKEN }));
      } else if (step.op === "round") await d.sync.sync();
      else if (step.op === "wait") clock += step.seconds * 1000;
      else if (step.op === "edit") for (const item of step.add) d.set(item);
      else if (step.op === "replace-own-file") result = await outcome(d.sync.replaceOwnFile());
      else if (step.op === "host") {
        if (step.putFile) await sealFile(step.putFile, github);
        if (step.failPut) failPut = { ...step.failPut };
        if (step.failGet) failGet = { ...step.failGet };
        if (step.onListing) onListing = step.onListing;
        if ("offline" in step) github.offline = step.offline;
        if ("rateLimited" in step) github.rateLimited = step.rateLimited;
        if ("tokenRejected" in step) github.token = step.tokenRejected ? "rejected" : TOKEN;
        others = snapshot(github, ownName);
      } else assert.fail(`unknown op ${step.op}`);

      // Every step: only this device's own file may change, and nothing is ever deleted (R1).
      assert.equal(calls.filter((c) => c.method === "DELETE").length, 0, `${where}: no deletes`);
      assert.equal(snapshot(github, ownName), others, `${where}: only this device's own file changed (R1)`);

      const expect = step.expect;
      if (!expect) continue;
      if ("result" in expect) assert.equal(result, expect.result, `${where}: result`);
      if ("hasSecret" in expect) assert.equal(Boolean(d.sync.settings?.secret), expect.hasSecret, `${where}: hasSecret`);
      if ("puts" in expect) assert.equal(calls.filter((c) => c.method === "PUT").length, expect.puts, `${where}: PUT requests`);
      if ("requests" in expect) assert.equal(calls.length, expect.requests, `${where}: requests`);
      if ("blobGets" in expect) assert.equal(calls.filter((c) => c.method === "GET" && /\/git\/blobs\//.test(c.path)).length, expect.blobGets, `${where}: blob downloads`);
      if ("requestsOutsideProject" in expect) assert.equal(calls.filter((c) => c.path.includes("/other-app/")).length, expect.requestsOutsideProject, `${where}: requests outside the project`);
      if (expect.items) assert.deepEqual(d.keys(), expect.items, `${where}: items`);
      if (expect.status) {
        const { state, code, names, canReplace } = d.sync.status();
        assert.equal(state, expect.status.state, `${where}: status state (code ${code})`);
        assert.equal(code, expect.status.code, `${where}: status code`);
        if (expect.status.names) assert.deepEqual(names, expect.status.names, `${where}: names`);
        if ("canReplace" in expect.status) assert.equal(canReplace, expect.status.canReplace, `${where}: canReplace`);
      }
      if (expect.ownFile) {
        const stored = github.files.get(ownName);
        if (expect.ownFile === "absent") assert.equal(stored, undefined, `${where}: own file absent`);
        else if (expect.ownFile === "unchanged") assert.equal(stored && Buffer.from(stored.bytes).toString("hex"), ownBefore, `${where}: own file unchanged`);
        else {
          assert.ok(stored, `${where}: own file exists`);
          const opened = await format.open({ secret: d.sync.settings.secret, appId, project, deviceId: ownId, file: new Uint8Array(stored.bytes) });
          assert.equal(opened.outcome, "ok", `${where}: own file opens with the device's secret`);
          if ("counter" in expect.ownFile) assert.equal(opened.counter, expect.ownFile.counter, `${where}: counter`);
          assert.deepEqual(keysOfState(opened.plaintext), expect.ownFile.items, `${where}: own file items`);
        }
      }
    }
  });
}
