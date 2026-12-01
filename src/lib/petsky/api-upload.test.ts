import assert from "node:assert/strict";
import { test } from "node:test";

import { API_MAX_BODY_BYTES, readApiDocumentRequest } from "./api-upload.ts";

// PetskySign: the body of POST /api/v1/documents is limited as it is read,
// whether or not the request says how large it is.

const URL = "https://assinar.example.test/api/v1/documents";

/** A body sent in chunks, as with Transfer-Encoding: chunked. */
function chunkedBody(totalBytes: number) {
  const piece = new Uint8Array(1024 * 1024).fill(65);
  const counter = { pulled: 0 };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (counter.pulled >= totalBytes) {
        controller.close();
        return;
      }

      const size = Math.min(piece.byteLength, totalBytes - counter.pulled);

      controller.enqueue(piece.subarray(0, size));
      counter.pulled += size;
    },
  });

  return { counter, stream };
}

function post(body: BodyInit, headers: Record<string, string>) {
  return new Request(URL, {
    body,
    duplex: "half",
    headers,
    method: "POST",
  } as RequestInit);
}

test("a chunked body larger than the limit is refused without reading it all", async () => {
  const total = API_MAX_BODY_BYTES + 8 * 1024 * 1024;
  const { counter, stream } = chunkedBody(total);
  const request = post(stream, { "content-type": "application/json" });

  assert.equal(request.headers.get("content-length"), null);
  assert.deepEqual(await readApiDocumentRequest(request), {
    error: "The file is too large.",
    status: 413,
  });
  assert.ok(counter.pulled < total, "stopped before the end");
});

test("a declared length over the limit is refused before reading", async () => {
  const request = post("{}", {
    "content-length": String(API_MAX_BODY_BYTES + 1),
    "content-type": "application/json",
  });

  const read = await readApiDocumentRequest(request);

  assert.equal("error" in read && read.status, 413);
});

test("a multipart request within the limit is read", async () => {
  const form = new FormData();

  form.set("data", JSON.stringify({ title: "Contrato" }));
  form.set(
    "file",
    new File([new Uint8Array([37, 80, 68, 70])], "c.pdf", {
      type: "application/pdf",
    }),
  );

  const read = await readApiDocumentRequest(
    new Request(URL, { body: form, method: "POST" }),
  );

  assert.ok(!("error" in read));
  assert.deepEqual(read.data, { title: "Contrato" });
  assert.deepEqual([...read.file.body], [37, 80, 68, 70]);
  assert.equal(read.file.filename, "c.pdf");
});

test("a JSON request with the PDF in base64 is read", async () => {
  const read = await readApiDocumentRequest(
    post(
      JSON.stringify({
        file: {
          contentBase64: Buffer.from("%PDF").toString("base64"),
          filename: "c.pdf",
        },
        title: "Contrato",
      }),
      { "content-type": "application/json" },
    ),
  );

  assert.ok(!("error" in read));
  assert.deepEqual(read.data, { title: "Contrato" });
  assert.equal(Buffer.from(read.file.body).toString(), "%PDF");
});

test("other content types are refused", async () => {
  const read = await readApiDocumentRequest(
    post("x", { "content-type": "text/plain" }),
  );

  assert.equal("error" in read && read.status, 415);
});
