import { type Branding } from "./branding.ts";
import { formatDeadline, isEnvelopeExpired } from "./envelope-deadline.ts";
import {
  type DbExecutor,
  type DbPool,
  getDb,
  queryOne,
  withTransaction,
} from "./db/connection.ts";
import {
  manualNudgeResponseSchema,
  type EnvelopeRecord,
} from "./schemas/envelope.ts";
import { type SignerRecord } from "./schemas/signer.ts";
import { getBranding } from "./settings.ts";
import { SENDER_RESEND_RESET_SQL } from "./signer-checks.ts";
import {
  lockEnvelopeAuditChain,
  recordAuditEvent,
  recordEmailSent,
} from "./services/audit.ts";
import {
  createEmailService,
  EMAIL_NOT_CONNECTED_MESSAGE,
  isEmailNotConnectedError,
  type EmailService,
} from "./services/email.ts";
import { buildDeadlineLine } from "./services/signing-invitation-email.ts";
import { withUserEmailLegalFooter } from "./services/email-legal-footer.ts";
import {
  formatReminderAvailableAt,
  getManualNudgeAvailableAt,
  isAutomaticReminderDue,
} from "./services/reminders.ts";
import {
  activeOrNewSigningLink,
  type ActiveSigningLink,
} from "./petsky/stable-signing-link.ts";
import { escapeHtml } from "./utils/html.ts";

type ReminderEnvelopeRow = {
  expiresAt: number | null;
  id: string;
  ownerEmail: string;
  ownerName: string | null;
  reminderIntervalDays: number | null;
  status: EnvelopeRecord["status"];
  title: string;
  updatedAt: number;
  userId: string;
};

type ReminderSignerRow = {
  email: string;
  envelopeId: string;
  id: string;
  lastNotifiedAt: number | null;
  lastNudgedAt: number | null;
  name: string;
  signOrder: number;
  status: SignerRecord["status"];
  updatedAt: number;
};

type ManualNudgeInput = {
  ipAddress?: string | null;
  senderEmail: string;
  senderName: string;
  userAgent?: string | null;
};

/**
 * Who is asking for a reminder: the sender, by pressing the button, or the
 * daily job, because the envelope's reminder interval has passed.
 */
type ReminderRequest =
  | ({ kind: "manual"; userId: string } & ManualNudgeInput)
  | { kind: "automatic" };

type PersistedReminder = {
  auditEventId: string;
  envelopeExpiresAt: number | null;
  envelopeId: string;
  envelopeTitle: string;
  /** The signer's link: the one they hold, or a new one if it ended. */
  link: ActiveSigningLink;
  nextAvailableAt: number;
  previousEnvelopeUpdatedAt: number;
  previousSigner: Pick<
    ReminderSignerRow,
    "id" | "lastNotifiedAt" | "lastNudgedAt" | "updatedAt"
  >;
  signerEmail: string;
  signerId: string;
  signerName: string;
  senderName: string;
  userId: string;
};

type SendReminderOptions = {
  database?: DbPool;
  emailService?: EmailService;
  nowUnixTimestamp?: number;
};

type SendManualNudgeOptions = SendReminderOptions & {
  /**
   * PetskySign: also return the link the reminder carried (signingUrl), for
   * the integration API to keep. The app's own reminder does not show it.
   */
  returnSigningUrl?: boolean;
};

export class ReminderMutationError extends Error {
  readonly nextAvailableAt: number | null;
  readonly nextAvailableAtLabel: string | null;
  readonly statusCode: number;

  constructor(
    message: string,
    statusCode: number,
    {
      nextAvailableAt = null,
      nextAvailableAtLabel = null,
    }: {
      nextAvailableAt?: number | null;
      nextAvailableAtLabel?: string | null;
    } = {},
  ) {
    super(message);
    this.name = "ReminderMutationError";
    this.nextAvailableAt = nextAvailableAt;
    this.nextAvailableAtLabel = nextAvailableAtLabel;
    this.statusCode = statusCode;
  }
}

/**
 * The envelope, and only for its owner when a user is given. With a lock,
 * inside a transaction, the envelope's row is held until the transaction
 * ends, so its deadline cannot be moved in between.
 *
 * The lock is the one an UPDATE takes (NO KEY UPDATE), not the stronger
 * FOR UPDATE. Storing an audit event checks its foreign key, which needs a
 * share of this row while it holds the envelope's audit chain. FOR UPDATE
 * would refuse that share, and a reminder waiting for the chain would then
 * deadlock with a signer opening the signing page.
 */
async function getReminderEnvelope(
  envelopeId: string,
  userId: string | null,
  database: DbExecutor,
  { lock = false }: { lock?: boolean } = {},
): Promise<ReminderEnvelopeRow | null> {
  return queryOne<ReminderEnvelopeRow>(
    database,
    `
      SELECT
        e.id,
        e.user_id AS "userId",
        e.title,
        e.status,
        e.expires_at AS "expiresAt",
        e.reminder_interval_days AS "reminderIntervalDays",
        e.updated_at AS "updatedAt",
        u.email AS "ownerEmail",
        u.name AS "ownerName"
      FROM envelopes e
      JOIN "user" u ON u.id = e.user_id
      WHERE e.id = $1
        AND ($2::text IS NULL OR e.user_id = $2)
      ${lock ? "FOR NO KEY UPDATE OF e" : ""}
    `,
    [envelopeId, userId],
  );
}

async function getCurrentSignerForEnvelope(
  envelopeId: string,
  database: DbExecutor,
): Promise<ReminderSignerRow | null> {
  return queryOne<ReminderSignerRow>(
    database,
    `
      SELECT
        id,
        envelope_id AS "envelopeId",
        name,
        email,
        sign_order AS "signOrder",
        status,
        last_notified_at AS "lastNotifiedAt",
        last_nudged_at AS "lastNudgedAt",
        updated_at AS "updatedAt"
      FROM signers
      WHERE envelope_id = $1
        AND status = 'notified'
      ORDER BY sign_order ASC, id ASC
      LIMIT 1
    `,
    [envelopeId],
  );
}

function buildReminderEmail(input: {
  branding: Branding;
  envelopeId: string;
  envelopeTitle: string;
  expiresAt?: number | null;
  kind: ReminderRequest["kind"];
  senderName: string;
  signerEmail: string;
  signerName: string;
  signingUrl: string;
}) {
  const automatic = input.kind === "automatic";
  const subject = automatic
    ? `Lembrete: ${input.senderName} está esperando sua assinatura em "${input.envelopeTitle}"`
    : `${input.senderName} lembrou você de assinar "${input.envelopeTitle}"`;
  const introLine = automatic
    ? `${input.senderName} ainda está esperando sua assinatura em "${input.envelopeTitle}", enviado pelo ${input.branding.productName}.`
    : `${input.senderName} lembrou você de assinar "${input.envelopeTitle}" pelo ${input.branding.productName}.`;
  const deadlineLine = buildDeadlineLine(input.expiresAt);
  const textBody = [
    `Olá, ${input.signerName},`,
    "",
    introLine,
    "",
    "Leia e assine o documento aqui:",
    input.signingUrl,
    ...(deadlineLine ? ["", deadlineLine] : []),
    "",
    `Você não precisa de conta no ${input.branding.productName} para assinar.`,
    "Se receber um link mais novo, de convite ou lembrete, use o mais recente.",
  ].join("\n");
  const htmlBody = [
    `<p>Olá, ${escapeHtml(input.signerName)},</p>`,
    `<p>${escapeHtml(introLine)}</p>`,
    `<p><a href="${escapeHtml(input.signingUrl)}">Ler e assinar o documento</a></p>`,
    deadlineLine ? `<p>${escapeHtml(deadlineLine)}</p>` : "",
    `<p>Você não precisa de conta no ${escapeHtml(input.branding.productName)} para assinar.</p>`,
    "<p>Se receber um link mais novo, de convite ou lembrete, use o mais recente.</p>",
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    {
      htmlBody,
      textBody,
    },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: automatic
      ? ("automatic_reminder" as const)
      : ("manual_nudge" as const),
    textBody: legalFooter.textBody,
    to: input.signerEmail,
  };
}

/** Why the daily job should leave an envelope alone, or null to go ahead. */
function getAutomaticReminderObstacle(
  envelope: ReminderEnvelopeRow,
  signer: ReminderSignerRow,
  now: number,
): string | null {
  if (envelope.reminderIntervalDays === null) {
    return "Automatic reminders are off for this envelope.";
  }

  return isAutomaticReminderDue(
    {
      intervalDays: envelope.reminderIntervalDays,
      lastNotifiedAt: signer.lastNotifiedAt,
      lastNudgedAt: signer.lastNudgedAt,
    },
    now,
  )
    ? null
    : "This envelope's next reminder is not due yet.";
}

async function persistReminder(
  envelopeId: string,
  request: ReminderRequest,
  dispatchedAt: number,
  database: DbPool,
): Promise<PersistedReminder> {
  const userId = request.kind === "manual" ? request.userId : null;
  const envelope = await getReminderEnvelope(envelopeId, userId, database);

  if (!envelope) {
    throw new ReminderMutationError("This envelope is unavailable.", 404);
  }

  if (envelope.status !== "sent") {
    throw new ReminderMutationError(
      "Only sent envelopes can receive reminders.",
      409,
    );
  }

  const signer = await getCurrentSignerForEnvelope(envelopeId, database);

  if (!signer) {
    throw new ReminderMutationError(
      "This envelope is no longer waiting on a signer.",
      409,
    );
  }

  if (isEnvelopeExpired(envelope, dispatchedAt)) {
    throw new ReminderMutationError(
      `This request expired on ${formatDeadline(envelope.expiresAt!)}. Set a new deadline before sending a reminder.`,
      409,
    );
  }

  return withTransaction(async (tx) => {
    const persistedEnvelope = await getReminderEnvelope(
      envelopeId,
      userId,
      tx,
      { lock: true },
    );

    if (!persistedEnvelope) {
      throw new ReminderMutationError("This envelope is unavailable.", 404);
    }

    if (persistedEnvelope.status !== "sent") {
      throw new ReminderMutationError(
        "Only sent envelopes can receive reminders.",
        409,
      );
    }

    // The deadline may have been moved since it was read above. From here
    // on it cannot be: the envelope's row is locked.
    if (isEnvelopeExpired(persistedEnvelope, dispatchedAt)) {
      throw new ReminderMutationError(
        `This request expired on ${formatDeadline(persistedEnvelope.expiresAt!)}. Set a new deadline before sending a reminder.`,
        409,
      );
    }

    const persistedSigner = await getCurrentSignerForEnvelope(envelopeId, tx);

    if (!persistedSigner) {
      throw new ReminderMutationError(
        "This envelope is no longer waiting on a signer.",
        409,
      );
    }

    if (request.kind === "automatic") {
      const obstacle = getAutomaticReminderObstacle(
        persistedEnvelope,
        persistedSigner,
        dispatchedAt,
      );

      if (obstacle) {
        throw new ReminderMutationError(obstacle, 409);
      }
    } else if (typeof persistedSigner.lastNudgedAt === "number") {
      const nextAvailableAt = getManualNudgeAvailableAt(
        persistedSigner.lastNudgedAt,
      );

      if (nextAvailableAt > dispatchedAt) {
        throw new ReminderMutationError(
          `You can send another reminder after ${formatReminderAvailableAt(nextAvailableAt)}.`,
          429,
          {
            nextAvailableAt,
            nextAvailableAtLabel: formatReminderAvailableAt(nextAvailableAt),
          },
        );
      }
    }

    await tx.query(
      `
        UPDATE envelopes
        SET updated_at = $1
        WHERE id = $2
          AND status = 'sent'
      `,
      [dispatchedAt, envelopeId],
    );

    // PetskySign: the link the signer already holds, so the invitation (or
    // a link copied by hand) keeps working. A new one only when it ended or
    // no copy of it was kept (petsky/stable-signing-link.ts).
    const link = await activeOrNewSigningLink(tx, {
      envelopeExpiresAt: persistedEnvelope.expiresAt,
      envelopeId,
      now: dispatchedAt,
      signerId: persistedSigner.id,
    });

    if (!link) {
      throw new ReminderMutationError(
        "This envelope is no longer waiting on a signer.",
        409,
      );
    }

    const signerUpdate = await tx.query(
      `
        UPDATE signers
        SET
          last_notified_at = $1,
          last_nudged_at = $2,
          updated_at = $3
        WHERE id = $4
          AND envelope_id = $5
          AND status = 'notified'
      `,
      [
        dispatchedAt,
        dispatchedAt,
        dispatchedAt,
        persistedSigner.id,
        envelopeId,
      ],
    );

    if (signerUpdate.rowCount !== 1) {
      throw new ReminderMutationError(
        "This envelope is no longer waiting on a signer.",
        409,
      );
    }

    // PetskySign: the sender sending a new link on purpose lets the signer
    // start over (signer-checks.ts). The same link sent again does not, nor
    // does an automatic reminder: a reminder by hand would otherwise give
    // the signer fresh CPF tries each time.
    if (request.kind === "manual" && link.issued) {
      await tx.query(
        `UPDATE signers SET ${SENDER_RESEND_RESET_SQL} WHERE id = $1`,
        [persistedSigner.id],
      );
    }

    const signerMetadata = {
      signerEmail: persistedSigner.email,
      signerId: persistedSigner.id,
      signerName: persistedSigner.name,
      signerOrder: persistedSigner.signOrder,
    };
    const auditEvent = await recordAuditEvent(
      request.kind === "manual"
        ? {
            actorEmail: request.senderEmail,
            actorType: "sender",
            createdAt: dispatchedAt,
            envelopeId,
            event: "reminded_manual",
            ipAddress: request.ipAddress ?? null,
            metadata: signerMetadata,
            userAgent: request.userAgent ?? null,
          }
        : {
            actorType: "system",
            createdAt: dispatchedAt,
            envelopeId,
            event: "reminded_auto",
            metadata: {
              ...signerMetadata,
              intervalDays: persistedEnvelope.reminderIntervalDays,
            },
          },
      tx,
    );

    return {
      auditEventId: auditEvent.id,
      envelopeExpiresAt: persistedEnvelope.expiresAt,
      envelopeId,
      envelopeTitle: persistedEnvelope.title,
      link,
      nextAvailableAt: getManualNudgeAvailableAt(dispatchedAt),
      previousEnvelopeUpdatedAt: persistedEnvelope.updatedAt,
      previousSigner: {
        id: persistedSigner.id,
        lastNotifiedAt: persistedSigner.lastNotifiedAt,
        lastNudgedAt: persistedSigner.lastNudgedAt,
        updatedAt: persistedSigner.updatedAt,
      },
      senderName:
        request.kind === "manual"
          ? request.senderName
          : persistedEnvelope.ownerName?.trim() || persistedEnvelope.ownerEmail,
      signerEmail: persistedSigner.email,
      signerId: persistedSigner.id,
      signerName: persistedSigner.name,
      userId: persistedEnvelope.userId,
    };
  }, database);
}

/**
 * Sends the reminder that was just written to the database. If the email
 * fails, the database is put back as it was and the error is passed on.
 */
async function deliverReminder(
  persisted: PersistedReminder,
  kind: ReminderRequest["kind"],
  database: DbPool,
  emailService: EmailService,
): Promise<void> {
  const template = kind === "automatic" ? "automatic_reminder" : "manual_nudge";
  let reminderMessageId: string | undefined;

  try {
    reminderMessageId = (
      await emailService.send(
        buildReminderEmail({
          branding: await getBranding(),
          envelopeId: persisted.envelopeId,
          envelopeTitle: persisted.envelopeTitle,
          expiresAt: persisted.envelopeExpiresAt,
          kind,
          senderName: persisted.senderName,
          signerEmail: persisted.signerEmail,
          signerName: persisted.signerName,
          signingUrl: persisted.link.url,
        }),
      )
    ).messageId;
  } catch (error) {
    await withTransaction(async (tx) => {
      await tx.query(
        `
          UPDATE envelopes
          SET updated_at = $1
          WHERE id = $2
            AND user_id = $3
            AND status = 'sent'
        `,
        [
          persisted.previousEnvelopeUpdatedAt,
          persisted.envelopeId,
          persisted.userId,
        ],
      );

      await tx.query(
        `
          UPDATE signers
          SET
            signing_token_hash = $1,
            -- PetskySign: and its kept copy, when this reminder made a new
            -- link (a kept link is put back as it was, the same one).
            signing_token_encrypted = $10,
            -- The old link gets its old end back, unless the sender moved
            -- the deadline while the email was failing: then the link
            -- already ends at the new deadline, and keeps it.
            signing_token_expires_at = CASE
              WHEN signing_token_expires_at = $8 THEN $2
              ELSE signing_token_expires_at
            END,
            last_notified_at = $3,
            last_nudged_at = $4,
            updated_at = $5
          WHERE id = $6
            AND envelope_id = $7
            AND status = 'notified'
            -- Only while the link is still this reminder's. If the sender
            -- corrected the signer while the email was failing, the row now
            -- holds the corrected person's link, and the old one must stay
            -- dead.
            AND signing_token_hash = $9
        `,
        [
          persisted.link.previous.hash,
          persisted.link.previous.expiresAt,
          persisted.previousSigner.lastNotifiedAt,
          persisted.previousSigner.lastNudgedAt,
          persisted.previousSigner.updatedAt,
          persisted.previousSigner.id,
          persisted.envelopeId,
          persisted.link.tokenExpiresAt,
          persisted.link.tokenHash,
          persisted.link.previous.encrypted,
        ],
      );

      await lockEnvelopeAuditChain(persisted.envelopeId, tx);
      await tx.query(
        `
          DELETE FROM audit_events
          WHERE envelope_id = $1
            AND id = $2
            -- Only while it is still the newest link of the audit chain: an
            -- event recorded after it (say, the invitation was opened before
            -- the send failed) chains to it, so it stays as history.
            AND sequence = (
              SELECT max(sequence) FROM audit_events WHERE envelope_id = $1
            )
        `,
        [persisted.envelopeId, persisted.auditEventId],
      );
    }, database).catch((rollbackError) => {
      console.error(
        `Failed to roll back a reminder for envelope ${persisted.envelopeId} after email delivery failure:`,
        rollbackError,
      );
    });

    throw error;
  }

  await recordEmailSent(
    {
      envelopeId: persisted.envelopeId,
      messageId: reminderMessageId,
      recipient: persisted.signerEmail,
      signerId: persisted.signerId,
      template,
    },
    database,
  );
}

export async function sendManualEnvelopeNudge(
  userId: string,
  envelopeId: string,
  input: ManualNudgeInput,
  {
    database = getDb(),
    emailService,
    nowUnixTimestamp = Math.floor(Date.now() / 1000),
    returnSigningUrl = false,
  }: SendManualNudgeOptions = {},
) {
  // Before the reminder is saved: when the signer's link has ended, saving
  // makes a new one, and with no email to carry it the signer would be left
  // with none.
  let service: EmailService;

  try {
    service = emailService ?? createEmailService();
  } catch (error) {
    if (isEmailNotConnectedError(error)) {
      throw new ReminderMutationError(EMAIL_NOT_CONNECTED_MESSAGE, 503);
    }

    throw error;
  }

  const persisted = await persistReminder(
    envelopeId,
    { ...input, kind: "manual", userId },
    nowUnixTimestamp,
    database,
  );

  await deliverReminder(persisted, "manual", database, service);

  const response = manualNudgeResponseSchema.parse({
    envelopeId: persisted.envelopeId,
    nextAvailableAt: persisted.nextAvailableAt,
    nextAvailableAtLabel: formatReminderAvailableAt(persisted.nextAvailableAt),
    sentAt: nowUnixTimestamp,
    signerId: persisted.signerId,
    signerName: persisted.signerName,
  });

  return returnSigningUrl
    ? { ...response, signingUrl: persisted.link.url }
    : response;
}

/**
 * The daily job's reminder to the signer whose turn it is. Like the
 * sender's own reminder, it carries the link the signer already holds, or a
 * new one when that one ended (petsky/stable-signing-link.ts).
 *
 * Returns false, having sent nothing, when the envelope no longer needs
 * one: it was signed, voided or expired, reminders were turned off, or a
 * reminder went out since the job listed it.
 */
export async function sendAutomaticEnvelopeReminder(
  envelopeId: string,
  {
    database = getDb(),
    emailService,
    nowUnixTimestamp = Math.floor(Date.now() / 1000),
  }: SendReminderOptions = {},
): Promise<boolean> {
  let persisted: PersistedReminder;

  try {
    persisted = await persistReminder(
      envelopeId,
      { kind: "automatic" },
      nowUnixTimestamp,
      database,
    );
  } catch (error) {
    if (error instanceof ReminderMutationError) {
      return false;
    }

    throw error;
  }

  await deliverReminder(
    persisted,
    "automatic",
    database,
    emailService ?? createEmailService(),
  );

  return true;
}
