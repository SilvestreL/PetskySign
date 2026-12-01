import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import { correctSentEnvelopeSigner } from "../envelopes.ts";
import { sendAutomaticEnvelopeReminder } from "../reminders.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { getSigningPayloadForToken } from "../signing.ts";
import {
  cancelApiDocument,
  createApiDocument,
  createApiDocumentSchema,
  getDocumentSigningLink,
  remindApiDocument,
} from "./api-documents.ts";
import {
  authenticateApiKey,
  createApiKey,
  type ApiKeyPrincipal,
} from "./api-keys.ts";

// The signing link stays the same until it ends (stable-signing-link.ts):
// copying it, reminding by hand or by the daily job give out the link the
// signer already holds. Against a real Postgres, with files on a temporary
// disk and email captured to a temporary folder. Run with `npm run test:db`.

let database: pg.Pool;
let workDir: string;
const createdUsers: string[] = [];
const context = { ipAddress: "203.0.113.11", userAgent: "petsky-test" };
const HOUR = 60 * 60;
const DAY = 24 * HOUR;

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "petskysign-stable-link-"));
  process.env.APP_URL = "https://assinar.example.test";
  process.env.STORAGE_DRIVER = "local";
  process.env.STORAGE_LOCAL_DIR = path.join(workDir, "storage");
  process.env.EMAIL_DRIVER = "capture";
  process.env.EMAIL_CAPTURE_DIR = path.join(workDir, "outbox");
  database = await openTestDatabase();
  globalThis.__signudocPgPool = database;
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(workDir, { force: true, recursive: true });
});

async function principalForNewAccount(): Promise<ApiKeyPrincipal> {
  const userId = randomUUID();

  createdUsers.push(userId);
  await database.query(
    `
      insert into public."user" (id, name, email, "emailVerified", role)
      values ($1, 'Petsky Integração', $2, true, 'user')
    `,
    [userId, `${userId}@example.test`],
  );

  const created = await createApiKey({ name: "test", userId }, database);
  const principal = await authenticateApiKey(created.key, database);

  assert.ok(principal);
  return principal;
}

async function makePdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();

  pdf.addPage([595, 842]).drawText("Contrato de hotel", { x: 50, y: 780 });

  return pdf.save();
}

async function sendDocument(
  principal: ApiKeyPrincipal,
  signer: Record<string, unknown> = { channel: "link", name: "Tutor Teste" },
  overrides: Record<string, unknown> = {},
) {
  return createApiDocument(
    principal,
    createApiDocumentSchema.parse({
      companyRef: "casa-link-estavel",
      permittedUseConfirmed: true,
      signer,
      title: "Contrato de hotel",
      ...overrides,
    }),
    {
      body: await makePdf(),
      contentType: "application/pdf",
      filename: "c.pdf",
    },
    context,
    database,
  );
}

function sendEmailDocument(
  principal: ApiKeyPrincipal,
  overrides: Record<string, unknown> = {},
) {
  return sendDocument(
    principal,
    {
      channel: "email",
      email: `${randomUUID()}@example.test`,
      name: "Tutor Email",
    },
    overrides,
  );
}

function tokenFromLink(link: string): string {
  return new URL(link).pathname.split("/").pop()!;
}

async function opens(link: string): Promise<boolean> {
  return getSigningPayloadForToken(tokenFromLink(link), { database }).then(
    () => true,
    () => false,
  );
}

async function storedToken(signerId: string) {
  const result = await database.query<{
    encrypted: string | null;
    hash: string | null;
  }>(
    `
      select signing_token_hash as hash, signing_token_encrypted as encrypted
      from signers where id = $1
    `,
    [signerId],
  );

  return result.rows[0]!;
}

/** Every captured email to `to`, as the JSON written to the outbox. */
async function emailsTo(to: string): Promise<string[]> {
  const outbox = process.env.EMAIL_CAPTURE_DIR!;
  const files = await readdir(outbox).catch(() => [] as string[]);
  const messages: string[] = [];

  for (const file of files.filter((name) => name.endsWith(".json")).sort()) {
    const message = await readFile(path.join(outbox, file), "utf8");
    const parsed = JSON.parse(message) as { to: string | string[] };

    if ([parsed.to].flat().includes(to)) {
      messages.push(message);
    }
  }

  return messages;
}

function recordingEmailService() {
  const sent: TransactionalEmailMessage[] = [];
  const service: EmailService = {
    async send(message) {
      sent.push(message);

      return { accepted: [message.to], messageId: "m-1", rejected: [] };
    },
    async sendBatch() {
      throw new Error("not used");
    },
  };

  return { sent, service };
}

test("asking for the link twice gives the same link, and the first one still opens", async () => {
  const principal = await principalForNewAccount();
  const sent = await sendDocument(principal);

  assert.ok(sent.signLink);

  const first = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );
  const second = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );

  assert.equal(first.signLink, sent.signLink);
  assert.equal(second.signLink, sent.signLink);
  assert.equal(await opens(sent.signLink), true);

  // Kept as the hash that finds the signer and an encrypted copy, never as
  // the token itself.
  const token = tokenFromLink(sent.signLink);
  const stored = await storedToken(sent.signerId);

  assert.equal(stored.hash, hashOpaqueToken(token));
  assert.match(stored.encrypted ?? "", /^v1\./);
  assert.ok(!stored.encrypted?.includes(token));

  // Each ask is in the audit trail as a manual reminder, without the link.
  const audit = await database.query<{ metadata: string; newLink: unknown }>(
    `
      select metadata::text as metadata, metadata->'newLink' as "newLink"
      from audit_events
      where envelope_id = $1 and event = 'reminded_manual'
    `,
    [sent.documentId],
  );

  assert.equal(audit.rows.length, 2);
  assert.ok(audit.rows.every((row) => row.newLink === false));

  const everything = await database.query<{ row: string }>(
    `select to_jsonb(a)::text as row from audit_events a where envelope_id = $1`,
    [sent.documentId],
  );

  assert.ok(everything.rows.every((row) => !row.row.includes(token)));
});

test("an email document returns its link, the one its invitation carries", async () => {
  const principal = await principalForNewAccount();
  const sent = await sendEmailDocument(principal);

  assert.ok(sent.signLink?.startsWith("https://assinar.example.test/sign/"));
  assert.ok(sent.signLink);

  const signer = await database.query<{ email: string }>(
    `select email from signers where id = $1`,
    [sent.signerId],
  );
  const invitations = await emailsTo(signer.rows[0]!.email);

  assert.equal(invitations.length, 1);
  assert.ok(invitations[0]!.includes(sent.signLink));
  assert.equal(await opens(sent.signLink), true);

  // Copying it later (to send by WhatsApp) gives the same link.
  const copied = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );

  assert.equal(copied.signLink, sent.signLink);
});

test("reminders keep the link: by email, on the link channel and the daily job's", async () => {
  const principal = await principalForNewAccount();

  // A reminder by email carries the invitation's link, and returns it.
  const byEmail = await sendEmailDocument(principal);
  const signer = await database.query<{ email: string }>(
    `select email from signers where id = $1`,
    [byEmail.signerId],
  );
  const reminded = await remindApiDocument(
    principal,
    byEmail.documentId,
    context,
    database,
  );
  const emails = await emailsTo(signer.rows[0]!.email);

  assert.deepEqual(reminded, { channel: "email", signLink: byEmail.signLink });
  assert.equal(emails.length, 2);
  assert.ok(emails.every((email) => email.includes(byEmail.signLink!)));
  assert.equal(await opens(byEmail.signLink!), true);

  // On the link channel, the link the signer holds is given back.
  const byLink = await sendDocument(principal);

  assert.deepEqual(
    await remindApiDocument(principal, byLink.documentId, context, database),
    { channel: "link", signLink: byLink.signLink },
  );
  assert.equal(await opens(byLink.signLink!), true);

  // The daily job's reminder carries the same link too.
  const automatic = await sendEmailDocument(principal, {
    reminderIntervalDays: 1,
  });
  const { sent, service } = recordingEmailService();

  assert.equal(
    await sendAutomaticEnvelopeReminder(automatic.documentId, {
      database,
      emailService: service,
      nowUnixTimestamp: Math.floor(Date.now() / 1000) + DAY + HOUR,
    }),
    true,
  );
  assert.equal(sent.length, 1);
  assert.ok(sent[0]!.textBody.includes(automatic.signLink!));
  assert.equal(
    (await storedToken(automatic.signerId)).hash,
    hashOpaqueToken(tokenFromLink(automatic.signLink!)),
  );
  assert.equal(await opens(automatic.signLink!), true);
});

test("a link that ended is replaced by a new one, which then stays", async () => {
  const principal = await principalForNewAccount();
  const sent = await sendDocument(principal);

  // As a link sent before deadlines, which lasted seven days, after those.
  await database.query(
    `update signers set signing_token_expires_at = $1 where id = $2`,
    [Math.floor(Date.now() / 1000) - 60, sent.signerId],
  );

  const renewed = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );

  assert.notEqual(renewed.signLink, sent.signLink);
  assert.equal(await opens(sent.signLink!), false);
  assert.equal(await opens(renewed.signLink), true);

  const again = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );

  assert.equal(again.signLink, renewed.signLink);

  const audit = await database.query<{ newLink: unknown }>(
    `
      select metadata->'newLink' as "newLink" from audit_events
      where envelope_id = $1 and event = 'reminded_manual'
      order by sequence
    `,
    [sent.documentId],
  );

  assert.deepEqual(
    audit.rows.map((row) => row.newLink),
    [true, false],
  );
});

test("correcting the signer to another person makes a new link, and the old one stops opening", async () => {
  const principal = await principalForNewAccount();
  const sent = await sendDocument(principal);
  const { sent: emailed, service } = recordingEmailService();
  const newEmail = `${randomUUID()}@example.test`;

  await correctSentEnvelopeSigner(
    principal.user.id,
    sent.documentId,
    sent.signerId,
    { email: newEmail, name: "Outra Pessoa" },
    {
      ipAddress: context.ipAddress,
      senderEmail: principal.user.email,
      senderName: principal.user.name,
      userAgent: context.userAgent,
    },
    { database, emailService: service },
  );

  const current = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );

  assert.notEqual(current.signLink, sent.signLink);
  assert.equal(await opens(sent.signLink!), false);
  assert.equal(await opens(current.signLink), true);

  // The new person's link, the one their invitation carries, is kept.
  assert.equal(emailed.length, 1);
  assert.equal(emailed[0]!.to, newEmail);
  assert.ok(emailed[0]!.textBody.includes(current.signLink));
});

test("a row from before links were kept gets a new link once, then keeps it", async () => {
  const principal = await principalForNewAccount();
  const sent = await sendDocument(principal);

  // As sent before this version: only the hash was kept.
  await database.query(
    `update signers set signing_token_encrypted = null where id = $1`,
    [sent.signerId],
  );

  const first = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );
  const second = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );

  assert.notEqual(first.signLink, sent.signLink);
  assert.equal(second.signLink, first.signLink);
  assert.equal(await opens(sent.signLink!), false);
  assert.equal(await opens(first.signLink), true);

  // A copy that cannot be read (another auth secret) is the same case.
  await database.query(
    `update signers set signing_token_encrypted = 'v1.a.b.c' where id = $1`,
    [sent.signerId],
  );

  const third = await getDocumentSigningLink(
    principal,
    sent.documentId,
    context,
    database,
  );

  assert.notEqual(third.signLink, first.signLink);
  assert.equal(await opens(third.signLink), true);
});

test("cancelling kills the link and drops the kept copy", async () => {
  const principal = await principalForNewAccount();
  const sent = await sendDocument(principal);

  await cancelApiDocument(principal, sent.documentId, null, context, database);

  assert.equal(await opens(sent.signLink!), false);
  assert.deepEqual(await storedToken(sent.signerId), {
    encrypted: null,
    hash: null,
  });
});
