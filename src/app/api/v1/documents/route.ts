import { getDb } from "@/lib/db/connection";
import {
  ApiDocumentError,
  COMPANY_DAILY_WINDOW_SECONDS,
  companyDailyLimitMessage,
  createApiDocument,
  createApiDocumentSchema,
} from "@/lib/petsky/api-documents";
import { apiError, apiJson, runApiRoute } from "@/lib/petsky/api-route";
import { readApiDocumentRequest } from "@/lib/petsky/api-upload";
import {
  countRecentCompanyDocuments,
  listApiDocuments,
  listDocumentsQuerySchema,
} from "@/lib/petsky/companies";

/**
 * Documents one business may send per day. PETSKY_COMPANY_DAILY_LIMIT
 * changes it; 0 turns the limit off.
 */
function companyDailyLimit(): number {
  const configured = Number(process.env.PETSKY_COMPANY_DAILY_LIMIT);

  return Number.isInteger(configured) && configured >= 0 ? configured : 200;
}

function dailyLimitReached(limit: number): Response {
  const limited = apiError(companyDailyLimitMessage(limit), 429);

  limited.headers.set("retry-after", "3600");
  return limited;
}

/**
 * GET /api/v1/documents?companyRef=&externalRef=&status=&limit=&cursor=
 * Newest first. Pass `nextCursor` back as `cursor` for the next page.
 */
export async function GET(request: Request) {
  return runApiRoute(
    request,
    { category: "document_list", limit: 300 },
    async ({ principal }) => {
      const url = new URL(request.url);
      const query = listDocumentsQuerySchema.parse(
        Object.fromEntries(url.searchParams.entries()),
      );

      return apiJson(await listApiDocuments(principal, query, getDb()));
    },
  );
}

/**
 * Creates a document with one signer and sends it at once.
 *
 * multipart/form-data with two parts:
 *   file  the PDF
 *   data  JSON: { title, signer: { name, email?, channel }, fields?,
 *         expiresInDays?, externalRef?, companyRef?,
 *         permittedUseConfirmed: true }
 *
 * or application/json with the same object plus
 *   file: { filename, contentBase64 }
 *
 * Returns 201 { documentId, signerId, signLink, status, expiresAt }.
 * signLink is set on both channels: on the email channel it is the link the
 * invitation carries, and it stays the same until it ends.
 */
export async function POST(request: Request) {
  return runApiRoute(
    request,
    { category: "document_create", limit: 60, windowMs: 10 * 60 * 1000 },
    async ({ context, principal }) => {
      const read = await readApiDocumentRequest(request);

      if ("error" in read) {
        return apiError(read.error, read.status);
      }

      const input = createApiDocumentSchema.parse(read.data);
      const dailyLimit = companyDailyLimit();

      // One business cannot use up what the others share. Counted from the
      // documents actually made, so failed sends cost nothing. Checked here
      // first, before the PDF is stored, and again while the document is
      // made, so two sends at once cannot both take the last one.
      if (input.companyRef && dailyLimit > 0) {
        const sentToday = await countRecentCompanyDocuments(
          principal,
          input.companyRef,
          COMPANY_DAILY_WINDOW_SECONDS,
          getDb(),
        );

        if (sentToday >= dailyLimit) {
          return dailyLimitReached(dailyLimit);
        }
      }

      let created: Awaited<ReturnType<typeof createApiDocument>>;

      try {
        created = await createApiDocument(
          principal,
          input,
          read.file,
          context,
          getDb(),
          { companyDailyLimit: dailyLimit },
        );
      } catch (error) {
        if (error instanceof ApiDocumentError && error.statusCode === 429) {
          return dailyLimitReached(dailyLimit);
        }

        throw error;
      }

      return apiJson(
        {
          ...created,
          expiresAt:
            created.expiresAt === null
              ? null
              : new Date(created.expiresAt * 1000).toISOString(),
        },
        201,
      );
    },
  );
}
