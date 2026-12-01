import assert from "node:assert/strict";
import { test } from "node:test";

import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { decryptCpf, encryptCpf } from "./cpf.ts";
import {
  openSigningToken,
  reusableSigningToken,
  sealSigningToken,
} from "./stable-signing-link.ts";

const TOKEN = "Zm9vYmFyLXRva2VuLWZvci10ZXN0cy1vbmx5LTEyMzQ1Ng";
const NOW = 1_800_000_000;

test("a token is sealed with a fresh IV each time and opens back", () => {
  const first = sealSigningToken(TOKEN);
  const second = sealSigningToken(TOKEN);

  assert.match(first, /^v1\./);
  assert.notEqual(first, second);
  assert.ok(!first.includes(TOKEN));
  assert.equal(openSigningToken(first), TOKEN);
  assert.equal(openSigningToken(second), TOKEN);
});

test("a tampered or foreign value does not open", () => {
  const sealed = sealSigningToken(TOKEN);
  const [version, iv, tag, data] = sealed.split(".");
  const flipped = `${data!.slice(0, -1)}${data!.endsWith("A") ? "B" : "A"}`;

  assert.equal(openSigningToken(`${version}.${iv}.${tag}.${flipped}`), null);
  assert.equal(openSigningToken("v1.a.b.c"), null);
  assert.equal(openSigningToken(null), null);
  assert.equal(openSigningToken(""), null);
});

test("the token's key is not the CPF's", () => {
  assert.equal(decryptCpf(sealSigningToken(TOKEN)), null);
  assert.equal(openSigningToken(encryptCpf("52998224725")), null);
});

test("only a live copy of the token the hash stands for is given out again", () => {
  const live = {
    encrypted: sealSigningToken(TOKEN),
    expiresAt: NOW + 60,
    hash: hashOpaqueToken(TOKEN),
  };

  assert.equal(reusableSigningToken(live, NOW), TOKEN);
  // No end (sent before deadlines existed and never given one).
  assert.equal(reusableSigningToken({ ...live, expiresAt: null }, NOW), TOKEN);
  // Ended, or ending this very second.
  assert.equal(reusableSigningToken({ ...live, expiresAt: NOW }, NOW), null);
  assert.equal(
    reusableSigningToken({ ...live, expiresAt: NOW - 1 }, NOW),
    null,
  );
  // No copy (a row from before copies were kept), or no link at all.
  assert.equal(reusableSigningToken({ ...live, encrypted: null }, NOW), null);
  assert.equal(reusableSigningToken({ ...live, hash: null }, NOW), null);
  // A copy of another token than the one the row now stands for.
  assert.equal(
    reusableSigningToken(
      { ...live, encrypted: sealSigningToken(`${TOKEN}x`) },
      NOW,
    ),
    null,
  );
});
