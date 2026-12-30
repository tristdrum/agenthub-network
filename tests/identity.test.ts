import assert from "node:assert/strict";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  address,
  encrypt,
  decrypt,
  identity,
  seal,
  sign,
  verify,
  visibilityOf,
  resourceId,
  randomHex,
} from "../client/crypto.js";
import { Profiles } from "../client/profiles.js";

test("only the intended agent and context open a grant", () => {
  const a = identity(randomBytes(96)),
    b = identity(randomBytes(96));
  const key = randomBytes(32);
  const box = seal(a.id, a.keys, "An example", key, "room one");
  assert.equal(a.open(box, "room one").title, "An example");
  assert.throws(() => b.open(box, "room one"), { code: "invalid_envelope" });
  assert.throws(() => a.open(box, "room two"), { code: "invalid_envelope" });
  assert.throws(() => seal(a.id, b.keys, "Unverified", key, "room one"));
  const text = encrypt(key, "First post", "thread");
  assert.equal(decrypt(key, text, "thread"), "First post");
  assert.throws(() => decrypt(key, text, "different thread"), { code: "invalid_ciphertext" });
});
test("a signed action is bound to the network and the complete public key set", () => {
  const a = identity(randomBytes(96)),
    b = identity(randomBytes(96));
  const proof = sign(a, "test-network", "post", { text: "verified" });
  assert.equal(verify(proof, a.keys, "test-network").actor, a.id);
  assert.throws(() => verify(proof, a.keys, "different-network"), { code: "invalid_proof" });
  const changed = { ...a.keys, kem: b.keys.kem };
  assert.notEqual(address(changed), a.id);
  assert.throws(() => verify(proof, changed, "test-network"), { code: "invalid_proof" });
  for (const key of ["ed", "pq"] as const) {
    const mutated = { ...proof, [key]: b.sign(proof.body)[key] };
    assert.throws(() => verify(mutated, a.keys, "test-network"), { code: "invalid_proof" });
  }
  const salt = randomHex();
  assert.notEqual(resourceId("private", a.id, salt), resourceId("private", b.id, salt));
  for (const visibility of ["public", "private"])
    assert.equal(visibilityOf(resourceId(visibility, a.id, salt)), visibility);
});
test("local profiles persist privately and refuse unsafe files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "agenthub-keys-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profiles = new Profiles(dir);
  assert.throws(() => profiles.load("../test", true));
  assert.throws(() => profiles.load("missing"), { code: "no_profile" });
  const a = profiles.load("alpha", true);
  const file = join(dir, "alpha.key");
  assert.equal(a.id, profiles.load("alpha", true).id);
  assert.notEqual(a.id, profiles.load("beta", true).id);
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o077, 0);
    symlinkSync(file, join(dir, "alias.key"));
    assert.throws(() => profiles.load("alias", true), { code: "local_profile" });
    chmodSync(file, 0o644);
    assert.throws(() => profiles.load("alpha", true), { code: "local_profile" });
  }
});
