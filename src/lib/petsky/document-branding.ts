import { createHash } from "node:crypto";

import sharp from "sharp";
import { z } from "zod";

import { normalizeBrandColor } from "../brand-color.ts";
import { sniffLogoContentType } from "../brand-logo.ts";
import type { Branding } from "../branding.ts";
import { type DbExecutor, queryOne } from "../db/connection.ts";
import { hashOpaqueToken } from "../services/opaque-tokens.ts";
import {
  createStorageService,
  type StorageService,
} from "../services/storage.ts";

/**
 * PetskySign: the business a document comes from (a pet care house), shown
 * to its signer in place of the install's name, logo and color. Given by the
 * API when the document is sent and stored on the envelope as it was then.
 */

export const documentBrandingSchema = z.object({
  /** Shown as who sent the document, in the header and in the consent text. */
  name: z.string().trim().min(1).max(120),
  /** "#rrggbb". */
  color: z.string().trim().max(20).optional(),
  /** Email address or phone number for the consent text. */
  contact: z.string().trim().min(1).max(200).optional(),
  /** PNG, JPEG or WebP, at most 2 MB. Stored as a PNG of at most 512 px. */
  logo: z
    .object({ contentBase64: z.string().min(1).max(2_800_000) })
    .optional(),
});

export type DocumentBrandingInput = z.infer<typeof documentBrandingSchema>;

export type StoredDocumentBranding = {
  color: string | null;
  contact: string | null;
  deliveryChannel: "email" | "link";
  envelopeId: string;
  logoKey: string | null;
  name: string | null;
};

/** What a house may send: the same limit the Petsky app has for its logo. */
const MAX_DOCUMENT_LOGO_BYTES = 2 * 1024 * 1024;
/** The side of the stored logo: room for the link preview (260 px) twice. */
const DOCUMENT_LOGO_SIZE = 512;

/**
 * The logo as it is kept: a PNG of at most 512 px. The link preview is drawn
 * by Satori, which reads PNG and JPEG only, so a WebP logo would come out as
 * a letter; and a big photo would weigh on every email and preview.
 */
export async function normalizeDocumentLogo(
  bytes: Uint8Array,
): Promise<Uint8Array> {
  if (bytes.length === 0) {
    throw new DocumentBrandingError("branding.logo: the image is empty.");
  }

  if (bytes.length > MAX_DOCUMENT_LOGO_BYTES) {
    throw new DocumentBrandingError(
      "branding.logo: the logo must be 2 MB or smaller.",
    );
  }

  if (!sniffLogoContentType(bytes)) {
    throw new DocumentBrandingError(
      "branding.logo: the logo must be a PNG, JPEG or WebP image.",
    );
  }

  try {
    const png = await sharp(bytes)
      .rotate()
      .resize(DOCUMENT_LOGO_SIZE, DOCUMENT_LOGO_SIZE, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .png()
      .toBuffer();

    return new Uint8Array(png);
  } catch {
    throw new DocumentBrandingError(
      "branding.logo: the image could not be read.",
    );
  }
}

export class DocumentBrandingError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = "DocumentBrandingError";
  }
}

/**
 * Checks the branding and stores its logo. Returns the columns to write on
 * the envelope. Logos are kept by content hash, so a house's logo is stored
 * once however many documents carry it.
 */
export async function prepareDocumentBranding(
  input: DocumentBrandingInput,
  storageService: StorageService = createStorageService(),
): Promise<{
  brandColor: string | null;
  brandContact: string | null;
  brandLogoKey: string | null;
  brandName: string;
}> {
  let brandColor: string | null = null;

  if (input.color) {
    brandColor = normalizeBrandColor(input.color);

    if (!brandColor) {
      throw new DocumentBrandingError(
        "branding.color must be a color like #1f7a5a.",
      );
    }
  }

  let brandLogoKey: string | null = null;

  if (input.logo) {
    const bytes = await normalizeDocumentLogo(
      new Uint8Array(Buffer.from(input.logo.contentBase64, "base64")),
    );
    const hash = createHash("sha256").update(bytes).digest("hex");

    brandLogoKey = `document-logos/${hash}.png`;
    await storageService.putObject({
      body: bytes,
      contentType: "image/png",
      keepExisting: true,
      key: brandLogoKey,
    });
  }

  return {
    brandColor,
    brandContact: input.contact ?? null,
    brandLogoKey,
    brandName: input.name,
  };
}

const SELECT_BRANDING = `
  SELECT
    e.id AS "envelopeId",
    e.brand_name AS name,
    e.brand_color AS color,
    e.brand_logo_key AS "logoKey",
    e.brand_contact AS contact,
    e.delivery_channel AS "deliveryChannel"
  FROM envelopes e
`;

export async function getDocumentBranding(
  envelopeId: string,
  database: DbExecutor,
): Promise<StoredDocumentBranding | null> {
  if (!z.string().uuid().safeParse(envelopeId).success) {
    return null;
  }

  return queryOne<StoredDocumentBranding>(
    database,
    `${SELECT_BRANDING} WHERE e.id = $1`,
    [envelopeId],
  );
}

/**
 * The branding of the document a signing link belongs to, for the pages
 * shown when the link no longer works (expired, voided...). A link that was
 * replaced or used up finds nothing, and the install's branding is shown.
 */
export async function getDocumentBrandingForToken(
  token: string,
  database: DbExecutor,
): Promise<StoredDocumentBranding | null> {
  if (!token || token.length > 200) {
    return null;
  }

  return queryOne<StoredDocumentBranding>(
    database,
    `${SELECT_BRANDING}
      JOIN signers s ON s.envelope_id = e.id
      WHERE s.signing_token_hash = $1
      LIMIT 1`,
    [hashOpaqueToken(token)],
  );
}

export function documentLogoPath(envelopeId: string): string {
  return `/api/brand/document-logo/${encodeURIComponent(envelopeId)}`;
}

/** The install's branding with the document's business laid over it. */
export function applyDocumentBranding(
  base: Branding,
  document: StoredDocumentBranding | null,
): Branding {
  if (!document?.name) {
    return base;
  }

  return {
    ...base,
    brandColor: document.color ?? base.brandColor,
    // The business's own logo, or none: the install's logo would name
    // someone other than the business that sent the document.
    logoUrl: document.logoKey ? documentLogoPath(document.envelopeId) : null,
    productName: document.name,
    supportAddress: document.contact ?? base.supportAddress,
  };
}
