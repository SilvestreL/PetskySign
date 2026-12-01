import { readLimitedBody } from "../utils/limited-body.ts";

/**
 * PetskySign: reads the body of POST /api/v1/documents, the PDF and the
 * details, as multipart/form-data or JSON with the PDF in base64.
 *
 * The body is read as it arrives and dropped as soon as it is larger than
 * API_MAX_BODY_BYTES, so a request sent in chunks, with no Content-Length,
 * cannot make the server hold more than that in memory.
 */

/** The PDF itself. */
export const API_MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The whole request: the PDF in base64 is a third larger, plus a logo. */
export const API_MAX_BODY_BYTES = Math.ceil(API_MAX_FILE_BYTES * 1.4);

export type ApiSourceFile = {
  body: Uint8Array;
  contentType: string | null;
  filename: string;
};

export type ApiDocumentRequest =
  { data: unknown; file: ApiSourceFile } | { error: string; status: number };

const TOO_LARGE = { error: "The file is too large.", status: 413 };

export async function readApiDocumentRequest(
  request: Request,
): Promise<ApiDocumentRequest> {
  const declaredLength = Number(request.headers.get("content-length"));

  if (Number.isFinite(declaredLength) && declaredLength > API_MAX_BODY_BYTES) {
    return TOO_LARGE;
  }

  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  const isMultipart = contentType.includes("multipart/form-data");

  if (!isMultipart && !contentType.includes("application/json")) {
    return {
      error: "Send multipart/form-data (file + data) or application/json.",
      status: 415,
    };
  }

  let raw: Uint8Array | null;

  try {
    raw = await readLimitedBody(request, API_MAX_BODY_BYTES);
  } catch {
    return { error: "The request could not be read.", status: 400 };
  }

  if (!raw) {
    return TOO_LARGE;
  }

  return isMultipart
    ? readMultipart(raw, request.headers.get("content-type") ?? "")
    : readJson(raw);
}

async function readMultipart(
  raw: Uint8Array,
  contentType: string,
): Promise<ApiDocumentRequest> {
  const form = await new Response(new Blob([raw as Uint8Array<ArrayBuffer>]), {
    headers: { "content-type": contentType },
  })
    .formData()
    .catch(() => null);
  const file = form?.get("file");
  const data = form?.get("data");

  if (!(file instanceof File)) {
    return { error: "Send the PDF in a part named file.", status: 400 };
  }

  if (typeof data !== "string") {
    return {
      error: "Send the details as JSON in a part named data.",
      status: 400,
    };
  }

  if (file.size > API_MAX_FILE_BYTES) {
    return TOO_LARGE;
  }

  const parsed = parseJson(data);

  if (parsed === undefined) {
    return { error: "The data part is not valid JSON.", status: 400 };
  }

  return {
    data: parsed,
    file: {
      body: new Uint8Array(await file.arrayBuffer()),
      contentType: file.type || "application/pdf",
      filename: file.name || "documento.pdf",
    },
  };
}

function readJson(raw: Uint8Array): ApiDocumentRequest {
  const body = parseJson(new TextDecoder().decode(raw)) as
    | { file?: { contentBase64?: unknown; filename?: unknown } }
    | null
    | undefined;
  const encoded = body?.file?.contentBase64;
  const filename = body?.file?.filename;

  if (!body || typeof encoded !== "string" || typeof filename !== "string") {
    return {
      error: "Send file: { filename, contentBase64 } with the details.",
      status: 400,
    };
  }

  const bytes = Buffer.from(encoded, "base64");

  if (bytes.byteLength > API_MAX_FILE_BYTES) {
    return TOO_LARGE;
  }

  const data: Record<string, unknown> = { ...body };

  delete data.file;

  return {
    data,
    file: {
      body: new Uint8Array(bytes),
      contentType: "application/pdf",
      filename: filename.trim() || "documento.pdf",
    },
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
