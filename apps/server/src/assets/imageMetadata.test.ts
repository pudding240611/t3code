// @effect-diagnostics nodeBuiltinImport:off
import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import sharp from "sharp";

import { stripImageMetadata } from "./imageMetadata.ts";

const sourceImage = () =>
  sharp(Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 0, 0, 0, 255, 255, 0]), {
    raw: { width: 3, height: 2, channels: 3 },
  });

const gps = { GPSLatitudeRef: "N", GPSLatitude: "37/1 25/1 0/1" };

function jpegSegment(marker: number, data: string) {
  const bytes = Buffer.from(data);
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(bytes.length + 2, 2);
  return Buffer.concat([header, bytes]);
}

function pngChunk(type: string, data: Buffer) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length);
  chunk.write(type, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function gifExtension(label: number, ...subBlocks: string[]) {
  return Buffer.concat([
    Buffer.from([0x21, label]),
    ...subBlocks.flatMap((subBlock) => [Buffer.from([subBlock.length]), Buffer.from(subBlock)]),
    Buffer.from([0]),
  ]);
}

const pixels = (bytes: Buffer) =>
  Effect.promise(() => sharp(bytes).autoOrient().raw().toBuffer({ resolveWithObject: true }));

describe("stripImageMetadata", () => {
  it.effect("keeps JPEG orientation and the pixels of a progressive image", () =>
    Effect.gen(function* () {
      const jpeg = yield* Effect.promise(() =>
        sourceImage()
          .jpeg({ progressive: true })
          .withExif({ IFD0: { Orientation: "6", Make: "Private Camera" }, IFD3: gps })
          .withMetadata({ orientation: 6 })
          .toBuffer(),
      );
      const bytes = Buffer.concat([
        jpeg.subarray(0, 2),
        jpegSegment(0xe1, "http://ns.adobe.com/xap/1.0/\0<xmp/>"),
        jpegSegment(0xed, "Photoshop 3.0\0Private IPTC"),
        jpegSegment(0xfe, "Private comment"),
        jpeg.subarray(2, -2),
        jpegSegment(0xfe, "Comment after the final scan"),
        jpeg.subarray(-2),
      ]);
      const original = yield* Effect.promise(() => sharp(bytes).metadata());
      expect(original.exif?.includes("Private Camera")).toBe(true);
      expect(
        original.exif?.includes(Buffer.from([0x25, 0x88])) ||
          original.exif?.includes(Buffer.from([0x88, 0x25])),
      ).toBe(true);
      expect(original.orientation).toBe(6);

      const stripped = yield* stripImageMetadata(bytes);
      const info = yield* Effect.promise(() => sharp(stripped).metadata());
      expect(info.orientation).toBe(6);
      expect(info.exif).toEqual(
        Buffer.concat([
          Buffer.from("Exif\0\0"),
          Buffer.from("49492a0008000000010012010300010000000600000000000000", "hex"),
        ]),
      );
      expect(info.xmp).toBeUndefined();
      for (const metadata of ["Photoshop 3.0", "Private comment", "Comment after the final scan"])
        expect(stripped.includes(metadata)).toBe(false);
      expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
      expect(yield* stripImageMetadata(stripped)).toEqual(stripped);
    }),
  );

  it.effect("removes PNG text, time, and Exif while leaving the original PNG byte-identical", () =>
    Effect.gen(function* () {
      const clean = yield* Effect.promise(() => sourceImage().png().toBuffer());
      const tiff = Buffer.from("49492a000800000001000f010200020000005800000000000000", "hex");
      const bytes = Buffer.concat([
        clean.subarray(0, 33),
        pngChunk("tEXt", Buffer.from("Location\0Private place")),
        pngChunk("iTXt", Buffer.from("Title\0\0\0\0\0Private title")),
        pngChunk(
          "zTXt",
          Buffer.concat([Buffer.from("Comment\0\0"), NodeZlib.deflateSync("Private")]),
        ),
        pngChunk("tIME", Buffer.from([7, 232, 2, 14, 3, 15, 21])),
        pngChunk("eXIf", tiff),
        clean.subarray(33),
      ]);
      const stripped = yield* stripImageMetadata(bytes);
      expect(stripped).toEqual(clean);
      expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
    }),
  );

  it.effect("removes WebP Exif and XMP and clears only their VP8X flags", () =>
    Effect.gen(function* () {
      const bytes = yield* Effect.promise(() =>
        sourceImage()
          .ensureAlpha(0.5)
          .webp({ lossless: true })
          .withExif({ IFD0: { Make: "Private Camera" }, IFD3: gps })
          .withXmp("<x:xmpmeta xmlns:x='adobe:ns:meta/'>Private</x:xmpmeta>")
          .toBuffer(),
      );
      expect(bytes.toString("latin1", 12, 16)).toBe("VP8X");
      expect(bytes[20]! & 0x1c).toBe(0x1c);

      const stripped = yield* stripImageMetadata(bytes);
      const info = yield* Effect.promise(() => sharp(stripped).metadata());
      expect(info.exif).toBeUndefined();
      expect(info.xmp).toBeUndefined();
      expect(stripped.readUInt32LE(4)).toBe(stripped.length - 8);
      expect(stripped[20]).toBe(bytes[20]! & ~0x0c);
      expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
    }),
  );

  it.effect.each(["png", "webp"] as const)(
    "keeps %s orientation without camera metadata",
    (format) =>
      Effect.gen(function* () {
        const image = sourceImage();
        const bytes = yield* Effect.promise(() =>
          image[format]()
            .withExif({ IFD0: { Make: "Private Camera" } })
            .withMetadata({ orientation: 8 })
            .toBuffer(),
        );
        const stripped = yield* stripImageMetadata(bytes);
        expect(stripped.includes("Private Camera")).toBe(false);
        expect((yield* Effect.promise(() => sharp(stripped).metadata())).orientation).toBe(8);
        expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
        expect(yield* stripImageMetadata(stripped)).toEqual(stripped);
      }),
  );

  it.effect("removes GIF comments and application metadata and preserves animation controls", () =>
    Effect.gen(function* () {
      const clean = yield* Effect.promise(() => sourceImage().gif().toBuffer());
      const loop = gifExtension(0xff, "NETSCAPE2.0", "\x01\x00\x00");
      const bytes = Buffer.concat([
        clean.subarray(0, -1),
        loop,
        gifExtension(0xfe, "Private comment"),
        gifExtension(0xff, "XMP DataXMP", "Private metadata"),
        clean.subarray(-1),
      ]);
      const stripped = yield* stripImageMetadata(bytes);
      expect(stripped).toEqual(Buffer.concat([clean.subarray(0, -1), loop, clean.subarray(-1)]));
      expect(yield* pixels(stripped)).toEqual(yield* pixels(bytes));
    }),
  );

  it.effect("returns original bytes for unknown or structurally corrupt images", () =>
    Effect.gen(function* () {
      for (const bytes of [
        Buffer.from("unknown format"),
        (yield* Effect.promise(() => sourceImage().jpeg().toBuffer())).subarray(0, -1),
        (yield* Effect.promise(() => sourceImage().png().toBuffer())).subarray(0, -1),
        (yield* Effect.promise(() => sourceImage().webp().toBuffer())).subarray(0, -1),
        (yield* Effect.promise(() => sourceImage().gif().toBuffer())).subarray(0, -1),
      ]) {
        expect(yield* stripImageMetadata(bytes)).toEqual(bytes);
      }
    }),
  );
});
