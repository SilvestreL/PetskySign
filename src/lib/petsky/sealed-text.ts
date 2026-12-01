import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { isProduction, resolveAuthSecret } from "../utils/env.ts";

/**
 * PetskySign: AES-256-GCM for the few values kept encrypted with a key that
 * lives in the environment, never in the database: the full CPF (cpf.ts) and
 * the token of the signing link (stable-signing-link.ts). Each use derives
 * its own key, so one key never opens the other's values.
 *
 * Stored as "v1.<iv>.<tag>.<data>", each part base64url.
 */

/**
 * The auth secret (BETTER_AUTH_SECRET, or the one derived from the database
 * password when it is not set). In production, `purpose` is named in the
 * error when there is none; elsewhere a fixed development value stands in.
 */
export function authSecretKey(purpose: string): string {
  const secret = resolveAuthSecret();

  if (secret) {
    return secret;
  }

  if (isProduction(process.env)) {
    throw new Error(`${purpose} needs an auth secret: set BETTER_AUTH_SECRET.`);
  }

  return "petskysign-development-only";
}

export function sealText(key: Buffer, text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);

  return `v1.${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
}

/** null when it cannot be read (another key, or tampered with). */
export function openSealedText(
  key: Buffer,
  value: string | null | undefined,
): string | null {
  const [version, iv, tag, data] = (value ?? "").split(".");

  if (version !== "v1" || !iv || !tag || !data) {
    return null;
  }

  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(iv, "base64url"),
    );

    decipher.setAuthTag(Buffer.from(tag, "base64url"));

    return Buffer.concat([
      decipher.update(Buffer.from(data, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  } catch {
    return null;
  }
}
