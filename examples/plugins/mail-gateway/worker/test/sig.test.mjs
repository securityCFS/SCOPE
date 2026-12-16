import assert from "node:assert/strict";
import test from "node:test";
import { sign, verify } from "../src/sig.js";

const enc = new TextEncoder();
// Same vector as daemon/tests/test_xmail.py::SignatureTests.test_known_vector
const VECTOR = "v1=dd81efb24c9b17dcadaf9e90cd37fa0df27f85a9c947e09574a4cc91f3192c6e";

test("matches the Python implementation", async () => {
  const sig = await sign("test-secret-0123456789abcdef0123", "1700000000", enc.encode("hello\r\n"), "A@Example.com", "agent@example.com");
  assert.equal(sig, VECTOR);
});

test("verify accepts fresh and rejects tampered/expired", async () => {
  const ts = String(Math.floor(Date.now() / 1000));
  const body = enc.encode("raw");
  const sig = await sign("k".repeat(32), ts, body, "a@x.com", "b@y.com");
  assert.equal(await verify("k".repeat(32), sig, ts, body, "A@x.com", "b@y.com"), true);
  assert.equal(await verify("k".repeat(32), sig, ts, enc.encode("raw2"), "a@x.com", "b@y.com"), false);
  assert.equal(await verify("k".repeat(32), sig, ts, body, "a@x.com", "c@y.com"), false);
  assert.equal(await verify("k".repeat(32), "v1=zz", ts, body, "a@x.com", "b@y.com"), false);
  const old = String(Number(ts) - 1000);
  const oldSig = await sign("k".repeat(32), old, body, "a@x.com", "b@y.com");
  assert.equal(await verify("k".repeat(32), oldSig, old, body, "a@x.com", "b@y.com"), false);
});

import { isInboundAllowed } from "../src/policy.js";

test("inbound allowlist accepts owner and rejects agent@ or unknown", () => {
  assert.equal(isInboundAllowed("owner@example.com", "owner"), true);
  assert.equal(isInboundAllowed("Owner+tag@example.com", "owner"), true);
  assert.equal(isInboundAllowed("agent@example.com", "owner"), false);
  assert.equal(isInboundAllowed("random@example.com", "owner"), false);
  assert.equal(isInboundAllowed("anything@example.com", ""), true);
});
