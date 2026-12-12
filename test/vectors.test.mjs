// Checks the reference implementation against the committed vectors (and so catches an
// accidental format change). Run: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as f from "../reference/format.mjs";

const load = (name) => JSON.parse(readFileSync(new URL(`../test-vectors/${name}`, import.meta.url)));
const unhex = (s) => new Uint8Array(Buffer.from(s, "hex"));
const hex = (b) => Buffer.from(b).toString("hex");
const v2 = load("v2.json");

for (const p of v2.positive) {
  test(`v2 positive: ${p.name}`, async () => {
    const ctx = { appId: p.appId, project: p.project, deviceId: p.deviceId };
    assert.equal(hex(f.keyInfo(ctx)), p.keyInfoHex);
    assert.equal(hex(f.additionalData(ctx)), p.additionalDataHex);
    assert.equal(hex(await f.deriveKey(v2.secret, ctx)), p.keyHex);
    const file = await f.seal({ secret: v2.secret, ...ctx, plaintext: unhex(p.plaintextHex), iv: unhex(p.ivHex) });
    assert.equal(hex(file), p.fileHex);
    const opened = await f.open({ secret: v2.secret, ...ctx, file: unhex(p.fileHex) });
    assert.equal(opened.outcome, "ok");
    assert.equal(hex(opened.plaintext), p.plaintextHex);
    assert.equal(p.path, `${p.project ? p.project + "/" : ""}devices/${p.deviceId}.bin`);
  });
}

for (const n of v2.negative) {
  test(`v2 negative: ${n.name}`, async () => {
    const result = await f.open({ secret: n.secret, appId: n.appId, project: n.project, deviceId: n.deviceId, file: unhex(n.fileHex) });
    assert.equal(result.outcome, n.expect);
    assert.equal(result.plaintext, undefined);
  });
}

test("context encoding is unambiguous", () => {
  assert.notEqual(v2.ambiguity.a.additionalDataHex, v2.ambiguity.b.additionalDataHex);
});

test("a context outside the allowed forms is refused", async () => {
  const ok = { secret: v2.secret, appId: "triplog", project: "triplog", deviceId: "0123456789abcdef" };
  for (const bad of [{ appId: "Triplog" }, { appId: "" }, { project: "../x" }, { project: "a//b" }, { project: "/a" }, { deviceId: "XYZ" }, { secret: "short" }])
    await assert.rejects(f.deriveKey(bad.secret ?? ok.secret, { ...ok, ...bad }).then(() => f.checkContext({ ...ok, ...bad })));
});

test("legacy v1 vector reads with the legacy rules", async () => {
  const v1 = load("v1-legacy.json");
  const r = await f.openLegacyV1({ secret: v1.secret, saltLabel: v1.saltLabel, file: unhex(v1.fileHex) });
  assert.equal(r.outcome, "ok");
  assert.equal(hex(r.plaintext), v1.plaintextHex);
  assert.equal((await f.openLegacyV1({ secret: v1.secret, saltLabel: "other", file: unhex(v1.fileHex) })).outcome, "undecryptable");
});
