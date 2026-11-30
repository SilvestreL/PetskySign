import assert from "node:assert/strict";
import test from "node:test";

import sharp from "sharp";

import { normalizeDocumentLogo } from "./document-branding.ts";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47];

async function image(format: "png" | "webp", size: number) {
  const buffer = await sharp({
    create: { background: "#2d6fd1", channels: 3, height: size, width: size },
  })
    [format]()
    .toBuffer();

  return new Uint8Array(buffer);
}

test("um logo WebP vira PNG, que a prévia do link consegue desenhar", async () => {
  const logo = await normalizeDocumentLogo(await image("webp", 300));

  assert.deepEqual([...logo.slice(0, 4)], PNG_SIGNATURE);
});

test("um logo grande é reduzido para 512 px", async () => {
  const logo = await normalizeDocumentLogo(await image("png", 1500));
  const { height, width } = await sharp(logo).metadata();

  assert.equal(width, 512);
  assert.equal(height, 512);
});

test("o que não é imagem é recusado", async () => {
  await assert.rejects(
    normalizeDocumentLogo(new TextEncoder().encode("<svg/>")),
    /PNG, JPEG or WebP/,
  );
});
