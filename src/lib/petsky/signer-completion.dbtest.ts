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
  DownloadAccessError,
  getSignerEnvelopeDownload,
} from "../downloads.ts";
import { ELECTRONIC_RECORDS_DISCLOSURE_VERSION } from "../electronic-records-disclosure.ts";
import type {
  EmailService,
  TransactionalEmailMessage,
} from "../services/email.ts";
import {
  getSigningPayloadForToken,
  recordSignerConsent,
  submitSigningForToken,
} from "../signing.ts";
import { CODE_SEND_LIMIT } from "../signer-checks.ts";
import { createApiDocument, createApiDocumentSchema } from "./api-documents.ts";
import { authenticateApiKey, createApiKey } from "./api-keys.ts";
import {
  hashCpf,
  IDENTITY_DAILY_MAX_ATTEMPTS,
  IDENTITY_MAX_ATTEMPTS,
  IDENTITY_PAUSE_SECONDS,
} from "./cpf.ts";
import {
  CopyUnlockError,
  DOWNLOAD_WINDOW_SECONDS,
  getSignerCompletionForToken,
  isCopyLocked,
  sendSignerCopyCode,
  unlockSignerCopy,
} from "./signer-completion.ts";

// The page a signer lands on after signing, against a real Postgres.
// Run with `npm run test:db`.

let database: pg.Pool;
let workDir: string;
const createdUsers: string[] = [];
const context = { ipAddress: "203.0.113.9", userAgent: "petsky-test" };

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "petskysign-completion-"));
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
});

async function sendDocument() {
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

  const sent = await createApiDocument(
    principal,
    createApiDocumentSchema.parse({
      companyRef: "casa-1",
      externalRef: "contrato-1",
      permittedUseConfirmed: true,
      signer: { name: "Tutor Link" },
      title: "Termo de adesão",
    }),
    {
      body: await pdf.save(),
      contentType: "application/pdf",
      filename: "c.pdf",
    },
    context,
    database,
  );

  return new URL(sent.signLink!).pathname.split("/").pop()!;
}

async function sign(token: string) {
  const payload = await getSigningPayloadForToken(token, { database });
  const field = payload.currentSignerFields.find(
    (item) => item.type === "signature",
  );

  assert.ok(field);
  await recordSignerConsent(
    token,
    { disclosureVersion: ELECTRONIC_RECORDS_DISCLOSURE_VERSION },
    { database },
  );
  return submitSigningForToken(
    token,
    {
      clientTimezoneOffsetMinutes: 180,
      fields: [
        {
          fieldId: field.id,
          inputMethod: "typed",
          type: "signature",
          value: "Tutor Link",
        },
      ],
    },
    { database },
  );
}

test("the page after signing is found from the link alone", async () => {
  const token = await sendDocument();
  const result = await sign(token);

  // No title or document id in the URL: the page reads them from the link,
  // so a made-up URL on this domain cannot put words on it.
  assert.equal(result.redirectPath, `/sign/${token}/done`);
  assert.equal(
    (await getSignerCompletionForToken(token, { database }))?.title,
    "Termo de adesão",
  );
});

test("an unknown or empty link finds nothing", async () => {
  assert.equal(
    await getSignerCompletionForToken("not-a-real-token", { database }),
    null,
  );
  assert.equal(await getSignerCompletionForToken("", { database }), null);
});

test("before signing nothing can be downloaded", async () => {
  const token = await sendDocument();
  const completion = await getSignerCompletionForToken(token, { database });

  assert.ok(completion);
  assert.equal(completion.signerStatus, "notified");
  assert.equal(completion.downloadAvailable, false);
  assert.equal(completion.downloadUntil, null);
  await assert.rejects(
    getSignerEnvelopeDownload(
      completion.signerId,
      completion.envelopeId,
      "signed",
      { database },
    ),
    DownloadAccessError,
  );
});

test("once everyone has signed, the signer gets the PDF, certificate and hash", async () => {
  const token = await sendDocument();

  await sign(token);

  const completion = await getSignerCompletionForToken(token, { database });

  assert.ok(completion);
  assert.equal(completion.title, "Termo de adesão");
  assert.equal(completion.signerName, "Tutor Link");
  assert.equal(completion.signerStatus, "signed");
  assert.equal(completion.envelopeStatus, "completed");
  assert.equal(completion.awaitingCount, 0);
  assert.equal(completion.downloadAvailable, true);
  assert.equal(
    completion.downloadUntil,
    completion.completedAt! + DOWNLOAD_WINDOW_SECONDS,
  );
  assert.match(completion.signedPdfSha256 ?? "", /^[0-9a-f]{64}$/);

  for (const fileType of ["signed", "evidence"]) {
    const download = await getSignerEnvelopeDownload(
      completion.signerId,
      completion.envelopeId,
      fileType,
      { database },
    );

    assert.equal(download.contentType, "application/pdf");
    assert.equal(download.envelopeId, completion.envelopeId);
    assert.equal(download.fileType, fileType);
    assert.ok(download.key.length > 0);
  }
});

test("the downloads stop after the window, and are refused for another envelope", async () => {
  const token = await sendDocument();

  await sign(token);

  const completion = await getSignerCompletionForToken(token, { database });

  assert.ok(completion?.completedAt);

  const later = await getSignerCompletionForToken(token, {
    database,
    now: completion.completedAt + DOWNLOAD_WINDOW_SECONDS,
  });

  assert.equal(later?.downloadAvailable, false);
  assert.equal(later?.downloadUntil, null);

  // A signer id from one envelope does not open another.
  const otherToken = await sendDocument();

  await sign(otherToken);

  const other = await getSignerCompletionForToken(otherToken, { database });

  assert.ok(other);
  await assert.rejects(
    getSignerEnvelopeDownload(completion.signerId, other.envelopeId, "signed", {
      database,
    }),
    DownloadAccessError,
  );
});

test("with a CPF on file, the copy asks for it again, with its own tries", async () => {
  const token = await sendDocument();

  await sign(token);
  // As if the sender had sent the CPF: the copy now needs it.
  const signer = await getSignerCompletionForToken(token, { database });

  assert.ok(signer);
  assert.equal(signer.copyCheck, null);
  await database.query(
    `update signers set identity_cpf_hash = $1 where id = $2`,
    [hashCpf("52998224725"), signer.signerId],
  );
  assert.equal(
    (await getSignerCompletionForToken(token, { database }))?.copyCheck,
    "identity",
  );

  await assert.rejects(
    unlockSignerCopy(token, { cpf: "111.444.777-35" }, { database }),
    (error) => error instanceof CopyUnlockError && error.statusCode === 400,
  );
  // The right CPF clears the count; wrong ones then pause the copy.
  await unlockSignerCopy(token, { cpf: "529.982.247-25" }, { database });

  const now = Math.floor(Date.now() / 1000);
  const wrong = async (at: number) => {
    for (let index = 0; index < IDENTITY_MAX_ATTEMPTS; index += 1) {
      await assert.rejects(
        unlockSignerCopy(
          token,
          { cpf: "111.444.777-35" },
          { database, now: at },
        ),
        CopyUnlockError,
      );
    }
  };

  await wrong(now);
  await assert.rejects(
    unlockSignerCopy(token, { cpf: "529.982.247-25" }, { database, now }),
    (error) =>
      error instanceof CopyUnlockError &&
      error.statusCode === 429 &&
      error.params.minutes === 30,
  );

  // Half an hour later the signer may try again; after too many wrong CPFs
  // in a day, the copy stays locked.
  const pause = IDENTITY_PAUSE_SECONDS;

  await unlockSignerCopy(
    token,
    { cpf: "529.982.247-25" },
    { database, now: now + pause },
  );

  for (
    let round = 0;
    round < IDENTITY_DAILY_MAX_ATTEMPTS / IDENTITY_MAX_ATTEMPTS;
    round += 1
  ) {
    await wrong(now + pause * (round + 1));
  }

  await assert.rejects(
    unlockSignerCopy(
      token,
      { cpf: "529.982.247-25" },
      { database, now: now + pause * 10 },
    ),
    (error) =>
      error instanceof CopyUnlockError &&
      error.statusCode === 429 &&
      /Ask the business/.test(error.message),
  );
});

function isStatus(statusCode: number) {
  return (error: unknown) =>
    error instanceof CopyUnlockError && error.statusCode === statusCode;
}

test("a link with no check opens the copy as before", async () => {
  const token = await sendDocument();

  await sign(token);

  const completion = await getSignerCompletionForToken(token, { database });

  assert.ok(completion);
  assert.equal(completion.copyCheck, null);
  assert.equal(isCopyLocked(completion, []), false);
});

test("without a CPF, the copy asks for a new code by WhatsApp", async () => {
  const token = await sendDocument();

  await sign(token);

  const signer = await getSignerCompletionForToken(token, { database });

  assert.ok(signer);
  // As if the sender had asked for a WhatsApp code: the copy now needs one.
  await database.query(
    `
      update signers
      set require_whatsapp_code = true, whatsapp_phone = '5582996057758'
      where id = $1
    `,
    [signer.signerId],
  );

  const completion = await getSignerCompletionForToken(token, { database });

  assert.ok(completion);
  assert.equal(completion.copyCheck, "whatsapp_code");
  assert.equal(completion.copyCodeDestination, "(82) •••••-7758");
  // A forwarded link alone gets nothing, at the page or the download; the
  // browser that just passed the code to sign does.
  assert.equal(isCopyLocked(completion, []), true);
  assert.equal(isCopyLocked(completion, ["identity"]), true);
  assert.equal(isCopyLocked(completion, ["whatsapp_code"]), false);

  await assert.rejects(
    unlockSignerCopy(token, { code: "123456" }, { database }),
    isStatus(410),
  );

  const sent: Array<{ text: string; to: string }> = [];
  const sendWhatsapp = async (to: string, text: string) => {
    sent.push({ text, to });
  };

  // After the download window, no code goes out.
  await assert.rejects(
    sendSignerCopyCode(token, {
      database,
      now: completion.completedAt! + DOWNLOAD_WINDOW_SECONDS,
      sendWhatsapp,
    }),
    isStatus(410),
  );
  assert.equal(sent.length, 0);

  const delivered = await sendSignerCopyCode(token, {
    database,
    sendWhatsapp,
  });

  assert.equal(delivered.destination, "(82) •••••-7758");
  // The explanation, then the code alone.
  assert.equal(sent.length, 2);
  assert.equal(sent[1]?.to, "5582996057758");

  const code = sent[1]?.text ?? "";

  assert.match(code, /^\d{6}$/);

  // Asking again at once does not send another code.
  await sendSignerCopyCode(token, { database, sendWhatsapp });
  assert.equal(sent.length, 2);

  await assert.rejects(
    unlockSignerCopy(
      token,
      { code: code === "000000" ? "111111" : "000000" },
      { database },
    ),
    isStatus(400),
  );
  assert.equal(
    await unlockSignerCopy(token, { code }, { database }),
    "whatsapp_code",
  );
  // Used once.
  await assert.rejects(
    unlockSignerCopy(token, { code }, { database }),
    isStatus(410),
  );
});

test("without a CPF or WhatsApp, the copy asks for a new code by email", async () => {
  const token = await sendDocument();

  await sign(token);

  const signer = await getSignerCompletionForToken(token, { database });

  assert.ok(signer);
  await database.query(
    `
      update signers
      set require_email_code = true, email = 'tutora@example.test'
      where id = $1
    `,
    [signer.signerId],
  );

  const completion = await getSignerCompletionForToken(token, { database });

  assert.ok(completion);
  assert.equal(completion.copyCheck, "email_code");
  assert.equal(completion.copyCodeDestination, "t*****@example.test");
  assert.equal(isCopyLocked(completion, []), true);
  assert.equal(isCopyLocked(completion, ["email_code"]), false);

  const sent: TransactionalEmailMessage[] = [];
  const emailService: EmailService = {
    async send(message) {
      sent.push(message);

      return { accepted: [message.to], messageId: "m-1", rejected: [] };
    },
    async sendBatch() {
      throw new Error("not used");
    },
  };

  await sendSignerCopyCode(token, { database, emailService });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.to, "tutora@example.test");

  const code = /\b(\d{6})\b/.exec(sent[0]?.textBody ?? "")?.[1] ?? "";

  assert.match(code, /^\d{6}$/);
  assert.equal(
    await unlockSignerCopy(token, { code }, { database }),
    "email_code",
  );
});

test("the copy's codes count against the signer's cap of codes a day", async () => {
  const token = await sendDocument();

  await sign(token);

  const signer = await getSignerCompletionForToken(token, { database });

  assert.ok(signer);
  // The codes before signing used up the day's codes but one.
  await database.query(
    `
      update signers
      set
        require_whatsapp_code = true,
        whatsapp_phone = '5582996057758',
        codes_sent = $2,
        codes_sent_since = extract(epoch from now())::bigint
      where id = $1
    `,
    [signer.signerId, CODE_SEND_LIMIT - 1],
  );

  const sent: string[] = [];
  const sendWhatsapp = async (_to: string, text: string) => {
    sent.push(text);
  };
  const now = Math.floor(Date.now() / 1000);

  await sendSignerCopyCode(token, { database, now, sendWhatsapp });
  assert.equal(sent.length, 2);
  // A minute later, no more: the last code still works for its 10 minutes.
  await assert.rejects(
    sendSignerCopyCode(token, { database, now: now + 61, sendWhatsapp }),
    isStatus(429),
  );
  assert.equal(sent.length, 2);
});
