import { hkdfSync } from "node:crypto";

import { type DbExecutor, queryOne } from "../db/connection.ts";
import { signingLinkLifetimeSeconds } from "../envelope-deadline.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import { issueSigningLink, signingLinkUrl } from "../services/signing-links.ts";
import { authSecretKey, openSealedText, sealText } from "./sealed-text.ts";

/**
 * PetskySign: a signer keeps the same signing link until it ends.
 *
 * The business emails the contract and, minutes later, copies the link to
 * send it by WhatsApp too. When each copy (and each reminder) made a new
 * link, the email the tutor opened next no longer worked. So besides the
 * hash that finds the signer (signing_token_hash), the token itself is kept
 * encrypted (signing_token_encrypted), and copying the link or reminding
 * gives that same link out again.
 *
 * A new link is made only when the current one ended, when no readable copy
 * of it was kept (sent before copies were kept, or under another auth
 * secret: that happens once, and the new one is kept), or when the person
 * changed (a correction always makes one, in envelopes.ts). Voiding,
 * signing and declining clear both columns, so the link dies with them.
 *
 * Only a new link lets the signer start over (codes and CPF tries,
 * signer-checks.ts). The same link given out again resets nothing, or
 * whoever holds the API key would get fresh CPF tries with every call.
 *
 * The key comes from the environment: HKDF-SHA256 of the auth secret
 * (BETTER_AUTH_SECRET) with this use's own label, so it is neither the auth
 * secret nor the CPF's key (cpf.ts). A leaked database without the
 * environment gives no link. Whoever holds both can open them, as they could
 * already forge a session. Changing the auth secret leaves the copies
 * unreadable, and each signer gets a new link the next time one is asked
 * for. The token never goes to a log or to the audit trail.
 */

const KEY_LABEL = "petskysign/signing-link-token/v1";

function encryptionKey(): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      authSecretKey("Keeping signing links"),
      Buffer.alloc(0),
      KEY_LABEL,
      32,
    ),
  );
}

/** For signers.signing_token_encrypted, next to the token's hash. */
export function sealSigningToken(token: string): string {
  return sealText(encryptionKey(), token);
}

/** null when it cannot be read (another key, or tampered with). */
export function openSigningToken(
  value: string | null | undefined,
): string | null {
  return openSealedText(encryptionKey(), value);
}

export type StoredSigningToken = {
  encrypted: string | null;
  expiresAt: number | null;
  hash: string | null;
};

/**
 * The token of the link the signer holds, when it can be given out again:
 * it has not ended, a copy of it was kept, and the copy is the token the
 * row's hash stands for. Otherwise null, and a new link is needed.
 */
export function reusableSigningToken(
  stored: StoredSigningToken,
  now: number,
): string | null {
  if (!stored.hash || !stored.encrypted) {
    return null;
  }

  if (stored.expiresAt !== null && stored.expiresAt <= now) {
    return null;
  }

  const token = openSigningToken(stored.encrypted);

  return token && hashOpaqueToken(token) === stored.hash ? token : null;
}

export type ActiveSigningLink = {
  /** True when a new link was made; the one before stopped working. */
  issued: boolean;
  /** What the row held before, to put back if what follows fails. */
  previous: StoredSigningToken;
  tokenExpiresAt: number | null;
  tokenHash: string;
  url: string;
};

/**
 * The link of a signer whose turn it is: the one they already hold, or a
 * new one (stored at once, hash and copy) when that one cannot be given out
 * again. null when the signer is no longer waiting.
 *
 * Call it in the transaction that holds the envelope's row: everything that
 * changes a sent envelope's signers takes the envelope first and the signer
 * after, as this does.
 */
export async function activeOrNewSigningLink(
  tx: DbExecutor,
  {
    envelopeExpiresAt,
    envelopeId,
    now,
    signerId,
  }: {
    envelopeExpiresAt: number | null;
    envelopeId: string;
    now: number;
    signerId: string;
  },
): Promise<ActiveSigningLink | null> {
  const stored = await queryOne<StoredSigningToken>(
    tx,
    `
      SELECT
        signing_token_encrypted AS encrypted,
        signing_token_expires_at AS "expiresAt",
        signing_token_hash AS hash
      FROM signers
      WHERE id = $1
        AND envelope_id = $2
        AND status = 'notified'
      FOR NO KEY UPDATE
    `,
    [signerId, envelopeId],
  );

  if (!stored) {
    return null;
  }

  const previous = {
    encrypted: stored.encrypted,
    expiresAt: stored.expiresAt,
    hash: stored.hash,
  };
  const token = reusableSigningToken(previous, now);

  if (token && previous.hash) {
    return {
      issued: false,
      previous,
      tokenExpiresAt: previous.expiresAt,
      tokenHash: previous.hash,
      url: signingLinkUrl(token),
    };
  }

  // It ends at the envelope's deadline, like every other link.
  const link = await issueSigningLink({
    expiresInSeconds: signingLinkLifetimeSeconds(envelopeExpiresAt, now),
    issuedAt: now,
  });

  await tx.query(
    `
      UPDATE signers
      SET
        signing_token_hash = $1,
        signing_token_expires_at = $2,
        signing_token_encrypted = $3
      WHERE id = $4
        AND envelope_id = $5
    `,
    [
      link.tokenHash,
      link.exp,
      sealSigningToken(link.token),
      signerId,
      envelopeId,
    ],
  );

  return {
    issued: true,
    previous,
    tokenExpiresAt: link.exp,
    tokenHash: link.tokenHash,
    url: link.url,
  };
}
