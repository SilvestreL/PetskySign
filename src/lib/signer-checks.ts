import {
  createHmac,
  randomBytes,
  randomInt,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

import { type DbExecutor, getDb, queryOne } from "./db/connection.ts";
import { hashOpaqueToken } from "./services/opaque-tokens.ts";
import { isProduction, resolveAuthSecret } from "./utils/env.ts";

// Extra checks a sender can ask for before a signer may open and sign:
//
// - access_code: a code the sender tells the signer some other way (by
//   phone, in person). Proves more than holding the email.
// - email_code: a one-time code emailed when the signer opens the link.
//   Proves the person signing controls the mailbox at that moment, not just
//   that they hold a forwarded link.
// - whatsapp_code (PetskySign): as email_code, sent by WhatsApp to the
//   number the sender gave, for signers reached by a link in a chat.
// - identity (PetskySign): the signer types their full name and CPF, which
//   must match the CPF the business sent (see petsky/cpf.ts). Proves more
//   than holding a link forwarded in a chat.
// - account: Part 11 envelopes only. The signer gives the email address and
//   password of their own account on this install, which was bound to them
//   when the envelope was sent.
//
// Passing a check sets a cookie for this link only, valid for a few hours.

export const signerCheckMethods = [
  "access_code",
  "account",
  "email_code",
  "identity",
  "whatsapp_code",
] as const;
export type SignerCheckMethod = (typeof signerCheckMethods)[number];

export const EMAIL_CODE_TTL_SECONDS = 10 * 60;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
export const EMAIL_CODE_RESEND_SECONDS = 60;
const VERIFICATION_COOKIE_TTL_SECONDS = 8 * 60 * 60;
const COOKIE_CONTEXT = "signudoc/signer-verification/v1";

/**
 * PetskySign: one-time codes one signer may get in CODE_SEND_WINDOW_SECONDS,
 * by WhatsApp or email, before signing or for the signed copy, all counted
 * together. Each is a message on the tutor's phone, sent from the business's
 * number: a new code a minute alone would let a link send them without end.
 * The window starts at the first code; the sender correcting the signer or
 * sending the link again starts over.
 */
export const CODE_SEND_LIMIT = 10;
export const CODE_SEND_WINDOW_SECONDS = 24 * 60 * 60;
export const CODE_SEND_LIMIT_MESSAGE =
  "Too many codes were sent for this document. Try again tomorrow, or talk to whoever sent it.";

/**
 * For the statement that claims a new code: `set` counts it in the signer's
 * window (a new window once the last one is over) and `where` refuses it
 * once CODE_SEND_LIMIT went out in the window, in the same statement, so two
 * requests cannot both take the last one. `now` is the placeholder for the
 * current time, such as "$3".
 */
export function codeSendCountSql(now: string): { set: string; where: string } {
  const newWindow = `(codes_sent_since IS NULL OR codes_sent_since <= ${now}::bigint - ${String(CODE_SEND_WINDOW_SECONDS)})`;

  return {
    set: `
        codes_sent = CASE WHEN ${newWindow} THEN 1 ELSE codes_sent + 1 END,
        codes_sent_since = CASE
          WHEN ${newWindow} THEN ${now}::bigint
          ELSE codes_sent_since
        END`,
    where: `(${newWindow} OR codes_sent < ${String(CODE_SEND_LIMIT)})`,
  };
}

/** Gives back the count of a code that could not be sent. */
export const CODE_SEND_REFUND_SQL = "codes_sent = GREATEST(codes_sent - 1, 0)";

/**
 * PetskySign: what the sender sending a new link on purpose (a manual
 * reminder, or the API's /link or /remind, when the signer's link had ended
 * or no copy of it was kept) gives the signer back: the codes of the day and
 * the CPF tries (petsky/cpf.ts). The same link sent again gives nothing
 * back (petsky/stable-signing-link.ts). For the SET of an UPDATE on signers.
 */
export const SENDER_RESEND_RESET_SQL = `
  codes_sent = 0,
  codes_sent_since = NULL,
  identity_attempts = 0,
  identity_attempts_since = NULL,
  identity_paused_until = NULL`;

/**
 * After a claim that changed nothing: whether it was refused for the cap,
 * rather than because a code from the last minute still works (`lastCode`).
 */
export function codeSendLimitReached(
  state: Pick<SignerCheckState, "codesSent" | "codesSentSince">,
  lastCode: { hash: string | null; sentAt: number | null },
  now: number,
): boolean {
  const recentCode =
    lastCode.hash !== null &&
    lastCode.sentAt !== null &&
    now - lastCode.sentAt < EMAIL_CODE_RESEND_SECONDS;

  return (
    !recentCode &&
    state.codesSentSince !== null &&
    state.codesSentSince > now - CODE_SEND_WINDOW_SECONDS &&
    state.codesSent >= CODE_SEND_LIMIT
  );
}

export type SignerCheckState = {
  accessCodeHash: string | null;
  /** The account that must sign, for a Part 11 envelope. */
  accountUserId: string | null;
  /** PetskySign: codes sent in the current window (CODE_SEND_LIMIT). */
  codesSent: number;
  codesSentSince: number | null;
  consentedAt: number | null;
  emailCodeAttempts: number;
  emailCodeExpiresAt: number | null;
  emailCodeHash: string | null;
  emailCodeSentAt: number | null;
  /** PetskySign: tries left at the identity check are counted here. */
  identityAttempts: number;
  /** PetskySign: keyed hash of the CPF the signer must type (petsky/cpf.ts). */
  identityCpfHash: string | null;
  requireEmailCode: boolean;
  /** PetskySign: the WhatsApp code, as the email code (petsky/whatsapp.ts). */
  requireWhatsappCode: boolean;
  whatsappCodeAttempts: number;
  whatsappCodeExpiresAt: number | null;
  whatsappCodeHash: string | null;
  whatsappCodeSentAt: number | null;
  /** "55" + area code + number. */
  whatsappPhone: string | null;
};

export async function getSignerCheckState(
  signerId: string,
  database: DbExecutor = getDb(),
): Promise<SignerCheckState> {
  const row = await queryOne<SignerCheckState>(
    database,
    `
      SELECT
        access_code_hash AS "accessCodeHash",
        user_id AS "accountUserId",
        codes_sent AS "codesSent",
        codes_sent_since AS "codesSentSince",
        consented_at AS "consentedAt",
        email_code_attempts AS "emailCodeAttempts",
        email_code_expires_at AS "emailCodeExpiresAt",
        email_code_hash AS "emailCodeHash",
        email_code_sent_at AS "emailCodeSentAt",
        identity_attempts AS "identityAttempts",
        identity_cpf_hash AS "identityCpfHash",
        require_email_code AS "requireEmailCode",
        require_whatsapp_code AS "requireWhatsappCode",
        whatsapp_code_attempts AS "whatsappCodeAttempts",
        whatsapp_code_expires_at AS "whatsappCodeExpiresAt",
        whatsapp_code_hash AS "whatsappCodeHash",
        whatsapp_code_sent_at AS "whatsappCodeSentAt",
        whatsapp_phone AS "whatsappPhone"
      FROM signers
      WHERE id = $1
    `,
    [signerId],
  );

  return (
    row ?? {
      accessCodeHash: null,
      accountUserId: null,
      codesSent: 0,
      codesSentSince: null,
      consentedAt: null,
      emailCodeAttempts: 0,
      emailCodeExpiresAt: null,
      emailCodeHash: null,
      emailCodeSentAt: null,
      identityAttempts: 0,
      identityCpfHash: null,
      requireEmailCode: false,
      requireWhatsappCode: false,
      whatsappCodeAttempts: 0,
      whatsappCodeExpiresAt: null,
      whatsappCodeHash: null,
      whatsappCodeSentAt: null,
      whatsappPhone: null,
    }
  );
}

export function requiredSignerChecks(
  state: Pick<SignerCheckState, "accessCodeHash" | "requireEmailCode"> &
    Partial<
      Pick<
        SignerCheckState,
        "accountUserId" | "identityCpfHash" | "requireWhatsappCode"
      >
    >,
): SignerCheckMethod[] {
  return [
    ...(state.accessCodeHash ? (["access_code"] as const) : []),
    ...(state.accountUserId ? (["account"] as const) : []),
    ...(state.requireEmailCode ? (["email_code"] as const) : []),
    // After the emailed code, as at D4Sign: name and CPF. Before the WhatsApp
    // code, so a forwarded link cannot make us message the tutor.
    ...(state.identityCpfHash ? (["identity"] as const) : []),
    ...(state.requireWhatsappCode ? (["whatsapp_code"] as const) : []),
  ];
}

/** Access codes are short, so they are stored with a slow, salted hash. */
export function hashAccessCode(code: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(normalizeCode(code), salt, 32);

  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}

function normalizeCode(code: string): string {
  return code.trim().replace(/\s+/g, "").toUpperCase();
}

export function checkAccessCode(code: string, stored: string): boolean {
  const [scheme, salt, hash] = stored.split("$");

  if (scheme !== "scrypt" || !salt || !hash) {
    return false;
  }

  const expected = Buffer.from(hash, "base64");
  const actual = scryptSync(
    normalizeCode(code),
    Buffer.from(salt, "base64"),
    expected.length,
  );

  return timingSafeEqual(actual, expected);
}

export function issueEmailCode(): { code: string; hash: string } {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");

  return { code, hash: hashEmailCode(code) };
}

export function hashEmailCode(code: string): string {
  return createHmac("sha256", cookieSecret())
    .update(`email-code:${normalizeCode(code)}`)
    .digest("hex");
}

export function checkEmailCode(code: string, storedHash: string): boolean {
  const actual = Buffer.from(hashEmailCode(code), "hex");
  const expected = Buffer.from(storedHash, "hex");

  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function cookieSecret(): string {
  const secret = resolveAuthSecret();

  if (secret) {
    return secret;
  }

  // A known key would let anyone forge a passed check.
  if (isProduction(process.env)) {
    throw new Error(
      "Signer checks need an auth secret: set BETTER_AUTH_SECRET or a database password.",
    );
  }

  return "signudoc-development-only";
}

export function verificationCookieName(signingTokenHash: string): string {
  return `sd_v_${signingTokenHash.slice(0, 16)}`;
}

function signCookie(
  signingTokenHash: string,
  expiresAt: number,
  methods: readonly SignerCheckMethod[],
): string {
  return createHmac("sha256", cookieSecret())
    .update(COOKIE_CONTEXT)
    .update(`|${signingTokenHash}|${String(expiresAt)}|${methods.join("+")}`)
    .digest("base64url");
}

export function buildVerificationCookieValue(
  signingTokenHash: string,
  methods: readonly SignerCheckMethod[],
  now = Math.floor(Date.now() / 1000),
): { maxAge: number; value: string } {
  const expiresAt = now + VERIFICATION_COOKIE_TTL_SECONDS;
  const sorted = [...new Set(methods)].sort();

  return {
    maxAge: VERIFICATION_COOKIE_TTL_SECONDS,
    value: `${String(expiresAt)}.${sorted.join("+")}.${signCookie(signingTokenHash, expiresAt, sorted)}`,
  };
}

export function readVerifiedMethods(
  signingTokenHash: string,
  cookieValue: string | null | undefined,
  now = Math.floor(Date.now() / 1000),
): SignerCheckMethod[] {
  if (!cookieValue) {
    return [];
  }

  const [expiresText, methodsText, signature] = cookieValue.split(".");
  const expiresAt = Number(expiresText);

  if (!signature || !Number.isFinite(expiresAt) || expiresAt < now) {
    return [];
  }

  const methods = (methodsText ?? "")
    .split("+")
    .filter((method): method is SignerCheckMethod =>
      (signerCheckMethods as readonly string[]).includes(method),
    );
  const expected = Buffer.from(
    signCookie(signingTokenHash, expiresAt, methods),
  );
  const actual = Buffer.from(signature);

  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return [];
  }

  return methods;
}

/** Reads one cookie from a Cookie header. */
export function readCookie(
  cookieHeader: string | null | undefined,
  name: string,
): string | null {
  for (const part of (cookieHeader ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");

    if (key === name) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        // A malformed value is treated as no cookie.
        return null;
      }
    }
  }

  return null;
}

/** The checks a browser has passed for this signing link, from its cookie. */
export function verifiedMethodsFromCookies(
  token: string,
  readCookieValue: (name: string) => string | null | undefined,
): SignerCheckMethod[] {
  const tokenHash = hashOpaqueToken(token);

  return readVerifiedMethods(
    tokenHash,
    readCookieValue(verificationCookieName(tokenHash)),
  );
}

export function maskEmailAddress(email: string): string {
  const [local = "", domain = ""] = email.split("@");

  return `${local.slice(0, 1)}${"*".repeat(Math.max(1, local.length - 1))}@${domain}`;
}
