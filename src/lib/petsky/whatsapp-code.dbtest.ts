import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import {
  getSigningPayloadForToken,
  sendSignerEmailCode,
  sendSignerWhatsappCode,
  SigningMutationError,
  SigningVerificationRequiredError,
  verifySignerCheck,
} from "../signing.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { CODE_SEND_LIMIT, CODE_SEND_WINDOW_SECONDS } from "../signer-checks.ts";
import {
  ApiDocumentError,
  createApiDocument,
  createApiDocumentSchema,
  getDocumentSigningLink,
} from "./api-documents.ts";
import { authenticateApiKey, createApiKey } from "./api-keys.ts";
import { maskPhone, normalizeBrazilMobile } from "./whatsapp.ts";

// The one-time code by WhatsApp, sent through the API, against a real
// Postgres. Nothing is sent: a fake sender keeps the message.
// Run with `npm run test:db`.

let database: pg.Pool;
let workDir: string;
const createdUsers: string[] = [];
const context = { ipAddress: "203.0.113.9", userAgent: "petsky-test" };
const sent: Array<{ text: string; to: string }> = [];
const fakeSender = async (to: string, text: string) => {
  sent.push({ text, to });
};

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "petskysign-whatsapp-"));
  process.env.APP_URL = "https://assinar.example.test";
  process.env.STORAGE_DRIVER = "local";
  process.env.STORAGE_LOCAL_DIR = path.join(workDir, "storage");
  process.env.EMAIL_DRIVER = "capture";
  process.env.EMAIL_CAPTURE_DIR = path.join(workDir, "outbox");
  process.env.WEBHOOK_DELIVERY_ON_COMMIT = "0";
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(workDir, { force: true, recursive: true });
  delete process.env.EVOLUTION_API_URL;
  delete process.env.EVOLUTION_API_KEY;
  delete process.env.EVOLUTION_INSTANCE;
});

function configureEvolution(on: boolean) {
  if (on) {
    process.env.EVOLUTION_API_URL = "https://evolution.example.test";
    process.env.EVOLUTION_API_KEY = "test-key";
    process.env.EVOLUTION_INSTANCE = "PETSKY";
  } else {
    delete process.env.EVOLUTION_API_URL;
    delete process.env.EVOLUTION_API_KEY;
    delete process.env.EVOLUTION_INSTANCE;
  }
}

async function send(signer: Record<string, unknown>) {
  return (await sendWithKey(signer)).token;
}

async function sendWithKey(signer: Record<string, unknown>) {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `
      insert into public."user" (id, name, email, "emailVerified", role)
      values ($1, 'Petsky', $2, true, 'user')
    `,
    [userId, `${userId}@example.test`],
  );

  const created = await createApiKey({ name: "test", userId }, database);
  const principal = await authenticateApiKey(created.key, database);
  const pdf = await PDFDocument.create();

  assert.ok(principal);
  pdf.addPage([595, 842]);

  const result = await createApiDocument(
    principal,
    createApiDocumentSchema.parse({
      permittedUseConfirmed: true,
      signer: { name: "Tutora WhatsApp", ...signer },
      title: "Contrato por WhatsApp",
    }),
    {
      body: await pdf.save(),
      contentType: "application/pdf",
      filename: "c.pdf",
    },
    context,
    database,
  );

  return {
    documentId: result.documentId,
    principal,
    token: new URL(result.signLink!).pathname.split("/").pop()!,
  };
}

async function pending(token: string, verifiedMethods: string[] = []) {
  try {
    await getSigningPayloadForToken(token, {
      database,
      verifiedMethods: verifiedMethods as never,
    });
    return [];
  } catch (error) {
    assert.ok(error instanceof SigningVerificationRequiredError);
    return error.details;
  }
}

test("Brazilian mobile numbers are normalized and masked", () => {
  assert.equal(normalizeBrazilMobile("+55 (82) 99605-7758"), "5582996057758");
  assert.equal(normalizeBrazilMobile("82996057758"), "5582996057758");
  assert.equal(normalizeBrazilMobile("(82) 3333-4444"), null);
  assert.equal(normalizeBrazilMobile("123"), null);
  assert.equal(maskPhone("5582996057758"), "(82) •••••-7758");
});

test("the API needs a mobile number, and this site able to send by WhatsApp", async () => {
  assert.throws(() =>
    createApiDocumentSchema.parse({
      permittedUseConfirmed: true,
      signer: { name: "Tutora", requireWhatsappCode: true },
      title: "x",
    }),
  );
  assert.throws(() =>
    createApiDocumentSchema.parse({
      permittedUseConfirmed: true,
      signer: { name: "Tutora", phone: "(82) 3333-4444" },
      title: "x",
    }),
  );

  configureEvolution(false);
  await assert.rejects(
    send({ phone: "82996057758", requireWhatsappCode: true }),
    ApiDocumentError,
  );
});

test("the document opens only with the code sent by WhatsApp", async () => {
  configureEvolution(true);
  const token = await send({
    phone: "+55 82 99605-7758",
    requireWhatsappCode: true,
  });
  const details = await pending(token);

  assert.ok(!Array.isArray(details));
  assert.deepEqual(details.pending, ["whatsapp_code"]);
  assert.equal(details.maskedPhone, "(82) •••••-7758");

  const delivered = await sendSignerWhatsappCode(token, {
    database,
    sendWhatsapp: fakeSender,
  });
  const message = sent.at(-1);

  assert.equal(delivered.maskedPhone, "(82) •••••-7758");
  assert.equal(message?.to, "5582996057758");

  // The code comes alone in its own message, easy to copy.
  assert.match(message?.text ?? "", /^\d{6}$/);
  const code = message?.text;

  assert.ok(code, message?.text);

  // Asking again at once does not send another code.
  await sendSignerWhatsappCode(token, { database, sendWhatsapp: fakeSender });
  assert.equal(sent.at(-1), message);

  const wrong = code === "000000" ? "111111" : "000000";

  await assert.rejects(
    verifySignerCheck(
      token,
      { code: wrong, method: "whatsapp_code" },
      { database, requestMeta: context },
    ),
    SigningMutationError,
  );

  const passed = await verifySignerCheck(
    token,
    { code, method: "whatsapp_code" },
    { database, requestMeta: context },
  );

  assert.deepEqual(passed, ["whatsapp_code"]);
  assert.deepEqual(await pending(token, passed), []);

  // Used once.
  await assert.rejects(
    verifySignerCheck(
      token,
      { code, method: "whatsapp_code" },
      { database, requestMeta: context },
    ),
    /expired/,
  );
});

test("a send that fails can be tried again at once", async () => {
  configureEvolution(true);
  const token = await send({ phone: "82996057758", requireWhatsappCode: true });

  await assert.rejects(
    sendSignerWhatsappCode(token, {
      database,
      sendWhatsapp: async () => {
        throw new Error("down");
      },
    }),
    SigningMutationError,
  );

  const before = sent.length;

  await sendSignerWhatsappCode(token, { database, sendWhatsapp: fakeSender });
  // The explanation, then the code alone.
  assert.equal(sent.length, before + 2);
});

test("with a CPF too, name and CPF come first, then the WhatsApp code", async () => {
  configureEvolution(true);
  const token = await send({
    cpf: "529.982.247-25",
    phone: "82996057758",
    requireWhatsappCode: true,
  });
  const details = await pending(token);

  assert.ok(!Array.isArray(details));
  assert.deepEqual(details.pending, ["identity", "whatsapp_code"]);
});

test("a phone without requireWhatsappCode asks for nothing", async () => {
  configureEvolution(false);
  const token = await send({ phone: "82996057758" });

  assert.deepEqual(await pending(token), []);
});

/** As if the last code had gone out over a minute ago, so a new one may. */
async function letNextCodeGo(token: string) {
  await database.query(
    `
      update signers
      set
        whatsapp_code_sent_at = whatsapp_code_sent_at - 120,
        email_code_sent_at = email_code_sent_at - 120
      where signing_token_hash = $1
    `,
    [hashOpaqueToken(token)],
  );
}

function isTooManyCodes(error: unknown) {
  return (
    error instanceof SigningMutationError &&
    error.statusCode === 429 &&
    /Too many codes/.test(error.message)
  );
}

test("a link sends at most CODE_SEND_LIMIT codes a day, until the sender sends a new one", async () => {
  configureEvolution(true);
  const { documentId, principal, token } = await sendWithKey({
    phone: "82996057758",
    requireWhatsappCode: true,
  });
  const before = sent.length;

  // A send that fails does not count.
  await assert.rejects(
    sendSignerWhatsappCode(token, {
      database,
      sendWhatsapp: async () => {
        throw new Error("down");
      },
    }),
    SigningMutationError,
  );

  for (let index = 0; index < CODE_SEND_LIMIT; index += 1) {
    await sendSignerWhatsappCode(token, { database, sendWhatsapp: fakeSender });
    await letNextCodeGo(token);
  }

  // Two messages per code: the explanation, then the code.
  assert.equal(sent.length, before + 2 * CODE_SEND_LIMIT);
  await assert.rejects(
    sendSignerWhatsappCode(token, { database, sendWhatsapp: fakeSender }),
    isTooManyCodes,
  );
  assert.equal(sent.length, before + 2 * CODE_SEND_LIMIT);

  // A day after the first code, the count starts over.
  await database.query(
    `
      update signers
      set codes_sent_since = codes_sent_since - $2
      where signing_token_hash = $1
    `,
    [hashOpaqueToken(token), CODE_SEND_WINDOW_SECONDS],
  );
  await sendSignerWhatsappCode(token, { database, sendWhatsapp: fakeSender });
  assert.equal(sent.length, before + 2 * CODE_SEND_LIMIT + 2);

  // Used up again. The same link given out again does not let the signer
  // ask again (stable-signing-link.ts); a new link, once it ended, does.
  await database.query(
    `update signers set codes_sent = $2 where signing_token_hash = $1`,
    [hashOpaqueToken(token), CODE_SEND_LIMIT],
  );
  await letNextCodeGo(token);
  await assert.rejects(
    sendSignerWhatsappCode(token, { database, sendWhatsapp: fakeSender }),
    isTooManyCodes,
  );

  const same = await getDocumentSigningLink(
    principal,
    documentId,
    context,
    database,
  );

  assert.equal(new URL(same.signLink).pathname.split("/").pop(), token);
  await assert.rejects(
    sendSignerWhatsappCode(token, { database, sendWhatsapp: fakeSender }),
    isTooManyCodes,
  );

  await database.query(
    `
      update signers
      set signing_token_expires_at = extract(epoch from now())::bigint - 60
      where signing_token_hash = $1
    `,
    [hashOpaqueToken(token)],
  );

  const renewed = await getDocumentSigningLink(
    principal,
    documentId,
    context,
    database,
  );
  const newToken = new URL(renewed.signLink).pathname.split("/").pop()!;

  await sendSignerWhatsappCode(newToken, {
    database,
    sendWhatsapp: fakeSender,
  });
  assert.equal(sent.length, before + 2 * CODE_SEND_LIMIT + 4);
});

test("the emailed code counts against the same cap", async () => {
  configureEvolution(false);
  const token = await send({
    channel: "link",
    email: "tutora@example.test",
    requireEmailCode: true,
  });

  await database.query(
    `
      update signers
      set codes_sent = $2, codes_sent_since = extract(epoch from now())::bigint
      where signing_token_hash = $1
    `,
    [hashOpaqueToken(token), CODE_SEND_LIMIT - 1],
  );
  await sendSignerEmailCode(token, { database });
  await letNextCodeGo(token);
  await assert.rejects(
    sendSignerEmailCode(token, { database }),
    isTooManyCodes,
  );
});
