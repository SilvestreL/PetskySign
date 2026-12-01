import { type DbExecutor, getDb, queryOne } from "../db/connection.ts";
import { getBranding } from "../settings.ts";
import { recordEmailSent } from "../services/audit.ts";
import { createEmailService, type EmailService } from "../services/email.ts";
import { withUserEmailLegalFooter } from "../services/email-legal-footer.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  checkEmailCode,
  CODE_SEND_LIMIT_MESSAGE,
  CODE_SEND_REFUND_SQL,
  codeSendCountSql,
  codeSendLimitReached,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_SECONDS,
  EMAIL_CODE_TTL_SECONDS,
  issueEmailCode,
  maskEmailAddress,
  type SignerCheckMethod,
} from "../signer-checks.ts";
import { escapeHtml } from "../utils/html.ts";
import {
  afterWrongCpf,
  clearCpfTriesSql,
  countCpfTrySql,
  type CpfTryOutcome,
  cpfMatches,
  normalizeCpf,
  refusedCpfTry,
} from "./cpf.ts";
import { displayTimeZone, intlLocale, tr } from "./locale.ts";
import {
  createWhatsappSender,
  maskPhone,
  type WhatsappSender,
} from "./whatsapp.ts";

/**
 * PetskySign: what the page a signer lands on after signing can show them,
 * found from the signing link they used. Signing clears the link's hash from
 * signing_token_hash, so it cannot sign again, and keeps it in
 * signed_link_token_hash for this page only.
 *
 * Once everyone has signed, that page offers the signed PDF and its
 * certificate, so a signer reached only by a link (no email address, see
 * placeholder-email.ts) still gets their copy. The link is in their chat
 * history for good, so the downloads stop DOWNLOAD_WINDOW_SECONDS after the
 * document was finished; after that the business sends the copy.
 *
 * When the sender asked for the CPF, the copy asks for it again
 * (`unlockSignerCopy`). Without a CPF, it asks for a new code by the channel
 * the signer confirmed before signing: WhatsApp, else email
 * (`sendSignerCopyCode`). Either way the browser that passed that check for
 * this link within the verification cookie's lifetime (the signer who just
 * signed) is let through. A forwarded link alone gets no file. A link the
 * sender sent with no check at all still opens the copy as it is.
 */

export const DOWNLOAD_WINDOW_SECONDS = 30 * 24 * 60 * 60;

/** What the copy asks for before it downloads. */
export type CopyCheck = Extract<
  SignerCheckMethod,
  "email_code" | "identity" | "whatsapp_code"
>;

export type SignerCompletion = {
  /** Signers, other than this one, who still have to sign. */
  awaitingCount: number;
  completedAt: number | null;
  /** What downloading needs first; null when the sender asked for nothing. */
  copyCheck: CopyCheck | null;
  /** Where the code goes, masked, when `copyCheck` is a code. */
  copyCodeDestination: string | null;
  /** Whether the signed PDF and certificate can be downloaded from here. */
  downloadAvailable: boolean;
  /** When the downloads stop, if they are available. */
  downloadUntil: number | null;
  envelopeId: string;
  envelopeStatus: string;
  signedAt: number | null;
  signedPdfSha256: string | null;
  signerId: string;
  signerName: string;
  signerStatus: string;
  title: string;
};

type CompletionRow = {
  awaitingCount: string | number;
  completedAt: string | number | null;
  email: string;
  envelopeId: string;
  envelopeStatus: string;
  hasCpf: boolean;
  requireEmailCode: boolean;
  requireWhatsappCode: boolean;
  signedAt: string | number | null;
  signedPdfSha256: string | null;
  signerId: string;
  signerName: string;
  signerStatus: string;
  title: string;
  whatsappPhone: string | null;
};

/** The CPF first; without it, the code the signer confirmed to sign. */
function copyCheckFor(row: CompletionRow): CopyCheck | null {
  if (row.hasCpf) {
    return "identity";
  }

  if (row.requireWhatsappCode && row.whatsappPhone) {
    return "whatsapp_code";
  }

  return row.requireEmailCode ? "email_code" : null;
}

function toNumber(value: string | number | null): number | null {
  return value === null ? null : Number(value);
}

export async function getSignerCompletionForToken(
  token: string,
  {
    database = getDb(),
    now = Math.floor(Date.now() / 1000),
  }: { database?: DbExecutor; now?: number } = {},
): Promise<SignerCompletion | null> {
  if (!token || token.length > 512) {
    return null;
  }

  const row = await queryOne<CompletionRow>(
    database,
    `
      SELECT
        s.id AS "signerId",
        s.name AS "signerName",
        s.status AS "signerStatus",
        s.signed_at AS "signedAt",
        s.email,
        (s.identity_cpf_hash IS NOT NULL) AS "hasCpf",
        s.require_email_code AS "requireEmailCode",
        s.require_whatsapp_code AS "requireWhatsappCode",
        s.whatsapp_phone AS "whatsappPhone",
        e.id AS "envelopeId",
        e.title,
        e.status AS "envelopeStatus",
        e.completed_at AS "completedAt",
        e.signed_pdf_sha256 AS "signedPdfSha256",
        (
          SELECT count(*)
          FROM signers other
          WHERE other.envelope_id = e.id
            AND other.id <> s.id
            AND other.status <> 'signed'
        ) AS "awaitingCount"
      FROM signers s
      JOIN envelopes e ON e.id = s.envelope_id
      WHERE s.signing_token_hash = $1 OR s.signed_link_token_hash = $1
      LIMIT 1
    `,
    [hashOpaqueToken(token)],
  );

  if (!row) {
    return null;
  }

  const completedAt = toNumber(row.completedAt);
  const downloadUntil =
    completedAt === null ? null : completedAt + DOWNLOAD_WINDOW_SECONDS;
  const downloadAvailable =
    row.envelopeStatus === "completed" &&
    row.signerStatus === "signed" &&
    downloadUntil !== null &&
    now < downloadUntil;
  const copyCheck = copyCheckFor(row);

  return {
    awaitingCount: Number(row.awaitingCount),
    completedAt,
    copyCheck,
    copyCodeDestination:
      copyCheck === "whatsapp_code" && row.whatsappPhone
        ? maskPhone(row.whatsappPhone)
        : copyCheck === "email_code"
          ? maskEmailAddress(row.email)
          : null,
    downloadAvailable,
    downloadUntil: downloadAvailable ? downloadUntil : null,
    envelopeId: row.envelopeId,
    envelopeStatus: row.envelopeStatus,
    signedAt: toNumber(row.signedAt),
    signedPdfSha256: row.signedPdfSha256,
    signerId: row.signerId,
    signerName: row.signerName,
    signerStatus: row.signerStatus,
    title: row.title,
  };
}

/**
 * Whether this browser must pass the copy's check first. The page and the
 * download route both ask here, so a direct download link is held back too.
 */
export function isCopyLocked(
  completion: Pick<SignerCompletion, "copyCheck">,
  verifiedMethods: readonly SignerCheckMethod[],
): boolean {
  return (
    completion.copyCheck !== null &&
    !verifiedMethods.includes(completion.copyCheck)
  );
}

/** "23 de novembro de 2026, 13:27", in the app's language and time zone. */
export function formatCompletionDate(unixSeconds: number): string {
  return new Intl.DateTimeFormat(intlLocale(), {
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    month: "long",
    timeZone: displayTimeZone(),
    year: "numeric",
  }).format(new Date(unixSeconds * 1000));
}

export class CopyUnlockError extends Error {
  readonly statusCode: number;
  readonly params: Record<string, number>;

  constructor(
    message: string,
    statusCode: number,
    params: Record<string, number> = {},
  ) {
    super(message);
    this.statusCode = statusCode;
    this.params = params;
  }
}

const UNAVAILABLE =
  "This download is no longer available. Ask the business that sent the document for a copy.";

/**
 * Sends a new code for the copy, by the channel the signer confirmed before
 * signing. Same rules as that code: one at a time, a new one at most every
 * EMAIL_CODE_RESEND_SECONDS, valid EMAIL_CODE_TTL_SECONDS. Only once the
 * copy can be downloaded, so the link alone cannot message the signer for
 * nothing.
 */
export async function sendSignerCopyCode(
  token: string,
  {
    database = getDb(),
    emailService,
    now = Math.floor(Date.now() / 1000),
    sendWhatsapp = createWhatsappSender(),
  }: {
    database?: DbExecutor;
    emailService?: EmailService;
    now?: number;
    sendWhatsapp?: WhatsappSender | null;
  } = {},
): Promise<{ codeSentAt: number; destination: string }> {
  const completion = await getSignerCompletionForToken(token, {
    database,
    now,
  });

  if (!completion?.downloadAvailable) {
    throw new CopyUnlockError(UNAVAILABLE, 410);
  }

  const method = completion.copyCheck;

  if (method !== "email_code" && method !== "whatsapp_code") {
    throw new CopyUnlockError("No code is needed for this link.", 400);
  }

  if (method === "whatsapp_code" && !sendWhatsapp) {
    throw new CopyUnlockError(
      "Codes by WhatsApp are not available right now. Ask whoever sent the document.",
      503,
    );
  }

  // The method names its columns (email_code_hash, whatsapp_code_hash...):
  // the same ones the check before signing uses, free again once signed.
  const column = method;
  const destination = completion.copyCodeDestination ?? "";
  const issued = issueEmailCode();
  // Claim the resend window and save the code in one statement, as before
  // signing, so two tabs cannot both send. The copy's codes count against
  // the same cap as the ones before signing (CODE_SEND_LIMIT).
  const sendCount = codeSendCountSql("$3");
  const claimed = await queryOne<{ email: string; phone: string | null }>(
    database,
    `
      UPDATE signers
      SET
        ${column}_hash = $1,
        ${column}_expires_at = $2,
        ${column}_attempts = 0,
        ${column}_sent_at = $3,
        ${sendCount.set}
      WHERE signed_link_token_hash = $4
        AND status = 'signed'
        AND (
          ${column}_hash IS NULL
          OR ${column}_sent_at IS NULL
          OR ${column}_sent_at <= $5
        )
        AND ${sendCount.where}
      RETURNING email, whatsapp_phone AS phone
    `,
    [
      issued.hash,
      now + EMAIL_CODE_TTL_SECONDS,
      now,
      hashOpaqueToken(token),
      now - EMAIL_CODE_RESEND_SECONDS,
    ],
  );

  if (!claimed) {
    // A code went out less than a minute ago, and that one still works; or
    // the signer got all the codes they may have today.
    const current = await queryOne<{
      codesSent: number;
      codesSentSince: number | null;
      hash: string | null;
      sentAt: string | number | null;
    }>(
      database,
      `
        SELECT
          ${column}_sent_at AS "sentAt",
          ${column}_hash AS hash,
          codes_sent AS "codesSent",
          codes_sent_since AS "codesSentSince"
        FROM signers
        WHERE id = $1
      `,
      [completion.signerId],
    );

    if (
      current &&
      codeSendLimitReached(
        current,
        { hash: current.hash, sentAt: toNumber(current.sentAt) },
        now,
      )
    ) {
      throw new CopyUnlockError(CODE_SEND_LIMIT_MESSAGE, 429);
    }

    return {
      codeSentAt: toNumber(current?.sentAt ?? null) ?? now,
      destination,
    };
  }

  const minutes = Math.round(EMAIL_CODE_TTL_SECONDS / 60);

  try {
    if (method === "whatsapp_code") {
      // The explanation first, then the code alone, easy to copy.
      await sendWhatsapp!(
        claimed.phone!,
        tr(
          'Your code to download your signed copy of "{title}" is in the next message. It works for {minutes} minutes. Do not share it with anyone.',
          { minutes, title: completion.title },
        ),
      );
      await sendWhatsapp!(claimed.phone!, issued.code);
    } else {
      await emailCopyCode({
        code: issued.code,
        database,
        emailService: emailService ?? createEmailService(),
        envelopeId: completion.envelopeId,
        minutes,
        signerId: completion.signerId,
        signerName: completion.signerName,
        title: completion.title,
        to: claimed.email,
      });
    }
  } catch {
    // Not sent, so the signer may ask again at once.
    await database.query(
      `
        UPDATE signers
        SET
          ${column}_hash = NULL,
          ${column}_expires_at = NULL,
          ${column}_sent_at = NULL,
          ${column}_attempts = 0,
          ${CODE_SEND_REFUND_SQL}
        WHERE id = $1 AND ${column}_hash = $2
      `,
      [completion.signerId, issued.hash],
    );
    throw new CopyUnlockError(
      "The code could not be sent right now. Try again in a minute.",
      502,
    );
  }

  return { codeSentAt: now, destination };
}

async function emailCopyCode(input: {
  code: string;
  database: DbExecutor;
  emailService: EmailService;
  envelopeId: string;
  minutes: number;
  signerId: string;
  signerName: string;
  title: string;
  to: string;
}): Promise<void> {
  const branding = await getBranding();
  const textBody = [
    `Olá, ${input.signerName},`,
    "",
    `Seu código para baixar a cópia assinada de "${input.title}" no ${branding.productName} é:`,
    "",
    input.code,
    "",
    `Ele vale por ${String(input.minutes)} minutos. Se você não pediu a cópia agora, ignore este e-mail.`,
  ].join("\n");
  const htmlBody = [
    `<p>Olá, ${escapeHtml(input.signerName)},</p>`,
    `<p>Seu código para baixar a cópia assinada de &ldquo;${escapeHtml(input.title)}&rdquo; no ${escapeHtml(branding.productName)} é:</p>`,
    `<p style="font-size:24px;font-weight:700;letter-spacing:4px">${input.code}</p>`,
    `<p>Ele vale por ${String(input.minutes)} minutos. Se você não pediu a cópia agora, ignore este e-mail.</p>`,
  ].join("");
  const body = withUserEmailLegalFooter({ htmlBody, textBody }, branding);
  const delivery = await input.emailService.send({
    htmlBody: body.htmlBody,
    subject: `Seu código para baixar "${input.title}"`,
    template: "signing_code",
    textBody: body.textBody,
    to: input.to,
  });

  await recordEmailSent(
    {
      envelopeId: input.envelopeId,
      messageId: delivery.messageId,
      recipient: input.to,
      signerId: input.signerId,
      template: "signing_code",
    },
    input.database,
  );
}

/**
 * The copy's check: the CPF again, or the code `sendSignerCopyCode` sent.
 * Returns the check passed, for the verification cookie.
 */
export async function unlockSignerCopy(
  token: string,
  input: unknown,
  {
    database = getDb(),
    now = Math.floor(Date.now() / 1000),
  }: { database?: DbExecutor; now?: number } = {},
): Promise<CopyCheck> {
  const completion = await getSignerCompletionForToken(token, {
    database,
    now,
  });
  const method = completion?.copyCheck ?? null;

  if (method === null) {
    throw new CopyUnlockError("No code is needed for this link.", 400);
  }

  if (method === "identity") {
    await unlockWithCpf(token, input, database, now);
  } else {
    await unlockWithCode(token, method, input, database, now);
  }

  return method;
}

function readInput(input: unknown, key: "code" | "cpf"): unknown {
  return typeof input === "object" && input !== null
    ? (input as Record<string, unknown>)[key]
    : null;
}

/**
 * The CPF again. Same keyed hash and the same rules as before signing
 * (pauses, a cap a day), with its own count of tries, counted in the same
 * statement that reads the hash.
 */
async function unlockWithCpf(
  token: string,
  input: unknown,
  database: DbExecutor,
  now: number,
): Promise<void> {
  const cpf = normalizeCpf(readInput(input, "cpf"));

  if (!cpf) {
    throw new CopyUnlockError("That CPF is not valid.", 400);
  }

  const tokenHash = hashOpaqueToken(token);
  const tryCount = countCpfTrySql("copy_unlock", "$2");
  const row = await queryOne<{ attempts: number; hash: string; id: string }>(
    database,
    `
      UPDATE signers
      SET ${tryCount.set}
      WHERE signed_link_token_hash = $1
        AND status = 'signed'
        AND identity_cpf_hash IS NOT NULL
        AND ${tryCount.where}
      RETURNING id, identity_cpf_hash AS hash, copy_unlock_attempts AS attempts
    `,
    [tokenHash, now],
  );

  if (!row) {
    const refused = await queryOne<{
      attempts: number;
      pausedUntil: number | null;
    }>(
      database,
      `
        SELECT
          copy_unlock_attempts AS attempts,
          copy_unlock_paused_until AS "pausedUntil"
        FROM signers
        WHERE signed_link_token_hash = $1
      `,
      [tokenHash],
    );

    throw copyCpfError(refusedCpfTry(refused, now));
  }

  if (cpfMatches(cpf, row.hash)) {
    await database.query(
      `UPDATE signers SET ${clearCpfTriesSql("copy_unlock")} WHERE id = $1`,
      [row.id],
    );
    return;
  }

  throw copyCpfError(afterWrongCpf(row.attempts));
}

function copyCpfError(outcome: CpfTryOutcome): CopyUnlockError {
  if (outcome.kind === "wrong") {
    return new CopyUnlockError(
      outcome.left === 1
        ? "That CPF does not match the one the sender has. 1 try is left."
        : "That CPF does not match the one the sender has. {count} tries are left.",
      400,
      { count: outcome.left },
    );
  }

  return outcome.kind === "paused"
    ? new CopyUnlockError(
        "Too many wrong tries. Try again in {minutes} min.",
        429,
        { minutes: outcome.minutes },
      )
    : new CopyUnlockError(
        "Too many wrong tries. Ask the business that sent the document for a copy.",
        429,
      );
}

/**
 * The code sent for the copy, checked as the code before signing is: tries
 * counted in the statement that reads it, used once, dropped after
 * EMAIL_CODE_MAX_ATTEMPTS wrong tries.
 */
async function unlockWithCode(
  token: string,
  method: "email_code" | "whatsapp_code",
  input: unknown,
  database: DbExecutor,
  now: number,
): Promise<void> {
  const code = readInput(input, "code");

  if (typeof code !== "string" || code.trim() === "") {
    throw new CopyUnlockError("Enter the code.", 400);
  }

  const column = method;
  const row = await queryOne<{ attempts: number; hash: string; id: string }>(
    database,
    `
      UPDATE signers
      SET ${column}_attempts = ${column}_attempts + 1
      WHERE signed_link_token_hash = $1
        AND status = 'signed'
        AND ${column}_hash IS NOT NULL
        AND ${column}_expires_at >= $2
        AND ${column}_attempts < $3
      RETURNING id, ${column}_hash AS hash, ${column}_attempts AS attempts
    `,
    [hashOpaqueToken(token), now, EMAIL_CODE_MAX_ATTEMPTS],
  );

  if (!row) {
    throw new CopyUnlockError("That code has expired. Send a new one.", 410);
  }

  const right = checkEmailCode(code, row.hash);

  if (right || row.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
    // Used once: only the request that clears it passes.
    const consumed = await database.query(
      `
        UPDATE signers
        SET ${column}_hash = NULL, ${column}_expires_at = NULL
        WHERE id = $1 AND ${column}_hash = $2
      `,
      [row.id, row.hash],
    );

    if (right && consumed.rowCount === 1) {
      return;
    }
  }

  throw new CopyUnlockError("That code is not right.", 400);
}
