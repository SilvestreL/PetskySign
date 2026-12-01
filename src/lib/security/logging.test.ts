import assert from "node:assert/strict";
import { test } from "node:test";

import { logAuditRecord, logSecurityEvent, maskIpAddress } from "./logging.ts";

// PetskySign: the function logs are kept by the host, so they carry no
// email address, name, CPF or full IP address.

function lines(calls: { arguments: unknown[] }[]) {
  return calls.map(
    (call) => JSON.parse(String(call.arguments[0])) as Record<string, unknown>,
  );
}

test("IP addresses lose their last part", () => {
  assert.equal(maskIpAddress("203.0.113.57"), "203.0.113.0");
  assert.equal(maskIpAddress("::ffff:203.0.113.57"), "203.0.113.0");
  assert.equal(
    maskIpAddress("2001:db8:85a3:8d3:1319:8a2e:370:7348"),
    "2001:db8:85a3::",
  );
  assert.equal(maskIpAddress("2001:db8::1"), "2001:db8::");
  assert.equal(maskIpAddress("unknown"), null);
  assert.equal(maskIpAddress(null), null);
});

test("a security line has the IP address masked and the link redacted", (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);

  logSecurityEvent("warn", {
    category: "signing_verify",
    ipAddress: "203.0.113.57",
    message: "Rate limit exceeded.",
    path: "/api/signing/secret-token/verify",
  });

  const [line] = lines(warn.mock.calls);

  assert.equal(line?.ipAddress, "203.0.113.0");
  assert.equal(line?.path, "/api/signing/[redacted]/verify");
});

test("an audit line keeps the ids and leaves out personal data", (t) => {
  const info = t.mock.method(console, "info", () => undefined);

  logAuditRecord({
    actorEmail: "tutora@example.test",
    actorType: "signer",
    createdAt: 1_800_000_000,
    envelopeId: "envelope-1",
    event: "verified",
    id: "event-1",
    ipAddress: "203.0.113.57",
    metadata: {
      cpf: "529.***.***-25",
      declaredName: "Tutora Identidade",
      method: "identity",
      signerEmail: "tutora@example.test",
      signerId: "signer-1",
      signerName: "Tutora Identidade",
    },
    rowHash: "hash",
    sequence: 7,
    trail: "envelope",
    userAgent: "Mozilla/5.0",
  });

  const [line] = lines(info.mock.calls);
  const text = JSON.stringify(line);

  assert.equal(line?.event, "verified");
  assert.equal(line?.envelopeId, "envelope-1");
  assert.equal(line?.sequence, 7);
  assert.deepEqual(line?.metadata, { signerId: "signer-1" });

  for (const personal of [
    "tutora@",
    "Tutora",
    "529.",
    "203.0.113",
    "Mozilla",
  ]) {
    assert.ok(!text.includes(personal), `${personal} is in ${text}`);
  }
});
