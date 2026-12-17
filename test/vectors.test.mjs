// Checks both the reference implementation and the shipped package code against the committed
// vectors (and so catches an accidental format change, or the two drifting apart). Run: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as ref from "../reference/format.mjs";
import * as pkg from "../src/format.js";
import { gitBlobSha } from "../src/transports/github.js";

const load = (name) => JSON.parse(readFileSync(new URL(`../test-vectors/${name}`, import.meta.url)));
const unhex = (s) => new Uint8Array(Buffer.from(s, "hex"));
const hex = (b) => Buffer.from(b).toString("hex");
const v2 = load("v2.json");

// Why both: the reference proves the spec is implementable on its own; src/ is what ships.
for (const [name, f] of [["reference", ref], ["package", pkg]]) {

  for (const p of v2.positive) {
    test(`${name} v2 positive (§9.1): ${p.name}`, async () => {
      const ctx = { appId: p.appId, project: p.project, deviceId: p.deviceId };
      assert.equal(hex(f.keyInfo(ctx)), p.keyInfoHex);
      assert.equal(hex(f.keyCheckInfo(ctx)), p.keyCheckInfoHex);
      assert.equal(hex(await f.deriveKeyCheck(v2.secret, ctx)), p.keyCheckHex);
      assert.equal(hex(f.additionalData({ ...ctx, keyCheck: unhex(p.keyCheckHex) })), p.additionalDataHex);
      assert.equal(hex(await f.deriveKey(v2.secret, ctx)), p.keyHex);
      const file = await f.seal({ secret: v2.secret, ...ctx, counter: p.counter, plaintext: unhex(p.plaintextHex), iv: unhex(p.ivHex) });
      assert.equal(hex(file), p.fileHex);
      const opened = await f.open({ secret: v2.secret, ...ctx, file: unhex(p.fileHex) });
      assert.equal(opened.outcome, "ok");
      assert.equal(opened.counter, p.counter);
      assert.equal(hex(opened.plaintext), p.plaintextHex);
      assert.equal(p.payloadHex, hex(Buffer.concat([Buffer.from(new BigUint64Array([BigInt(p.counter)]).buffer).reverse(), unhex(p.plaintextHex)])));
      // §6 Download: GitHub's base64 comes in lines of 60 characters; the blob id is git's SHA-1 of the bytes.
      const wrapped = p.githubContent;
      assert.ok(wrapped.endsWith("\n") && wrapped.split("\n").slice(0, -2).every((line) => line.length === 60));
      assert.equal(hex(Buffer.from(wrapped.replace(/\s/g, ""), "base64")), p.fileHex);
      assert.equal(await gitBlobSha(unhex(p.fileHex)), p.blobSha);
      assert.equal(p.path, `${p.project ? p.project + "/" : ""}devices/${p.deviceId}.bin`);
    });
  }

  for (const n of v2.negative) {
    test(`${name} v2 negative (§9.1): ${n.name}`, async () => {
      const result = await f.open({ secret: n.secret, appId: n.appId, project: n.project, deviceId: n.deviceId, file: unhex(n.fileHex) });
      assert.equal(result.outcome, n.expect);
      assert.equal(result.plaintext, undefined);
    });
  }

  test(`${name} context encoding is unambiguous`, () => {
    assert.notEqual(v2.ambiguity.a.additionalDataHex, v2.ambiguity.b.additionalDataHex);
  });

  test(`${name} a context outside the allowed forms is refused`, async () => {
    const ok = { secret: v2.secret, appId: "triplog", project: "triplog", deviceId: "0123456789abcdef" };
    for (const bad of [{ appId: "Triplog" }, { appId: "" }, { project: "../x" }, { project: "a//b" }, { project: "/a" }, { deviceId: "XYZ" }, { secret: "short" }])
      await assert.rejects(f.deriveKey(bad.secret ?? ok.secret, { ...ok, ...bad }).then(() => f.checkContext({ ...ok, ...bad })));
  });

  test(`${name} a counter outside 0..2^53-1 is refused when sealing`, async () => {
    const ok = { secret: v2.secret, appId: "triplog", project: "triplog", deviceId: "0123456789abcdef", plaintext: new Uint8Array(0), iv: new Uint8Array(12) };
    for (const counter of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) await assert.rejects(f.seal({ ...ok, counter }));
  });

  test(`${name} a file is only as small as the minimum for an empty state`, () => {
    assert.equal(f.MIN_FILE_BYTES, 41);
    assert.equal(unhex(v2.positive.find((p) => p.name === "empty-state").fileHex).length, f.MIN_FILE_BYTES);
  });
}
