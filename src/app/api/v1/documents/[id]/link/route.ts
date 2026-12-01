import { getDb } from "@/lib/db/connection";
import { getDocumentSigningLink } from "@/lib/petsky/api-documents";
import { apiJson, runApiRoute } from "@/lib/petsky/api-route";

type Context = { params: Promise<{ id: string }> };

/**
 * The signing link of the signer whose turn it is: the one they already
 * hold, so a link sent before keeps working. A new one only when it ended or
 * was issued before links were kept; only then does the signer start over
 * and the audit trail record it. Nothing is emailed: pass the link on
 * yourself.
 */
export async function POST(request: Request, context: Context) {
  const { id } = await context.params;

  return runApiRoute(
    request,
    { category: "document_link", limit: 30, windowMs: 10 * 60 * 1000 },
    async ({ context: requestContext, principal }) =>
      apiJson(
        await getDocumentSigningLink(principal, id, requestContext, getDb()),
      ),
  );
}
