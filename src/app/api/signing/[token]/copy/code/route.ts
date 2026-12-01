import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/connection";
import { tr } from "@/lib/petsky/locale";
import {
  CopyUnlockError,
  sendSignerCopyCode,
} from "@/lib/petsky/signer-completion";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress } from "@/lib/security/request";

// PetskySign: sends a new code, by WhatsApp or email, to download the signed
// copy from the signing link when the sender asked for no CPF
// (signer-completion.ts). copy/route.ts checks it.

type CopyCodeRouteContext = { params: Promise<{ token: string }> };

const NO_STORE = { "cache-control": "private, no-store" };

export async function POST(request: Request, context: CopyCodeRouteContext) {
  const { token } = await context.params;
  const rateLimitResponse = await applyRateLimit({
    category: "signing_copy_code",
    key: buildRateLimitKey(["signing-copy-code", token]),
    limit: 5,
    message: tr("Too many tries. Wait a few minutes and try again."),
    request,
    windowMs: 60 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  try {
    return NextResponse.json(
      await sendSignerCopyCode(token, { database: getDb() }),
      { headers: NO_STORE },
    );
  } catch (error) {
    if (error instanceof CopyUnlockError) {
      return NextResponse.json(
        { error: tr(error.message, error.params) },
        { headers: NO_STORE, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "public_download_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while sending a signer copy code.",
      path: new URL(request.url).pathname.replace(token, "[token]"),
    });

    return NextResponse.json(
      { error: tr("The code could not be sent right now.") },
      { headers: NO_STORE, status: 500 },
    );
  }
}
