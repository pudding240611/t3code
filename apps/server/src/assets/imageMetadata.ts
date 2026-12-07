// @effect-diagnostics nodeBuiltinImport:off -- PNG checksums use Node's native CRC32.
import * as NodeZlib from "node:zlib";

import * as Effect from "effect/Effect";

import { SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXIF_SIGNATURE = Buffer.from("Exif\0\0");
const EXIF_ORIENTATION_TAG = 0x0112;
const PNG_METADATA = new Set(["tEXt", "iTXt", "zTXt", "tIME"]);
const HEIF_BRANDS = new Set(["avif", "avis", "heic", "heix", "hevc", "hevx", "mif1", "msf1"]);
export const IMAGE_METADATA_SIGNATURE_BYTES = 12;

function startsWith(bytes: Buffer, prefix: Buffer, offset = 0) {
  return bytes.subarray(offset, offset + prefix.length).equals(prefix);
}

function imageFormat(bytes: Buffer) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpeg";
  if (startsWith(bytes, PNG_SIGNATURE)) return "png";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP")
    return "webp";
  const gif = bytes.toString("latin1", 0, 6);
  if (gif === "GIF87a" || gif === "GIF89a") return "gif";
  return null;
}

export function mayHaveImageMetadata(header: Uint8Array, mimeType: string, extension: string) {
  const bytes = Buffer.from(header.buffer, header.byteOffset, header.byteLength);
  return (
    mimeType.toLowerCase().startsWith("image/") ||
    SAFE_IMAGE_FILE_EXTENSIONS.has(extension) ||
    imageFormat(bytes) !== null ||
    (bytes.toString("latin1", 4, 8) === "ftyp" && HEIF_BRANDS.has(bytes.toString("latin1", 8, 12)))
  );
}

class ImageEdits {
  private readonly input: Buffer;
  private output: Buffer | undefined;
  private copiedThrough = 0;
  private written = 0;

  constructor(input: Buffer) {
    this.input = input;
  }

  replace(start: number, end: number, replacement?: Buffer) {
    if (replacement?.equals(this.input.subarray(start, end))) return;
    this.output ??= Buffer.allocUnsafe(this.input.length);
    this.written += this.input.copy(this.output, this.written, this.copiedThrough, start);
    if (replacement) this.written += replacement.copy(this.output, this.written);
    this.copiedThrough = end;
  }

  finish(end = this.input.length) {
    if (!this.output) return this.input.subarray(0, end);
    this.written += this.input.copy(this.output, this.written, this.copiedThrough, end);
    return this.output.subarray(0, this.written);
  }
}

function readOrientation(tiff: Buffer): number | undefined {
  if (tiff.length < 14) return;
  const order = tiff.readUInt16BE(0);
  if (order !== 0x4949 && order !== 0x4d4d) return;
  const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const littleEndian = order === 0x4949;
  if (view.getUint16(2, littleEndian) !== 42) return;
  const ifd = view.getUint32(4, littleEndian);
  if (ifd < 8 || ifd + 6 > tiff.length) return;
  const count = view.getUint16(ifd, littleEndian);
  if (ifd + 6 + count * 12 > tiff.length) return;
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12;
    if (
      view.getUint16(entry, littleEndian) === EXIF_ORIENTATION_TAG &&
      view.getUint16(entry + 2, littleEndian) === 3 &&
      view.getUint32(entry + 4, littleEndian) === 1
    ) {
      const orientation = view.getUint16(entry + 8, littleEndian);
      if (orientation >= 1 && orientation <= 8) return orientation;
    }
  }
}

function orientationTiff(orientation: number) {
  const tiff = Buffer.alloc(26);
  tiff.write("II");
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(EXIF_ORIENTATION_TAG, 10);
  tiff.writeUInt16LE(3, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientation, 18);
  return tiff;
}

function stripJpeg(bytes: Buffer) {
  const edits = new ImageEdits(bytes);
  let offset = 2;
  let inScan = false;
  let sawScan = false;
  let orientation: number | undefined;
  while (offset < bytes.length) {
    const start = inScan ? bytes.indexOf(0xff, offset) : offset;
    if (start < 0 || bytes[start] !== 0xff) return null;
    offset = start + 1;
    while (bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++];
    if (inScan && (marker === 0 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd7)))
      continue;
    if (marker === 0xd9) return sawScan ? edits.finish(offset) : null;
    if (marker === 0x01) continue;
    if (marker === undefined || marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) return null;
    if (offset + 2 > bytes.length) return null;
    const length = bytes.readUInt16BE(offset);
    const end = offset + length;
    if (length < 2 || end > bytes.length) return null;
    const payload = bytes.subarray(offset + 2, end);
    if (marker === 0xe1 && startsWith(payload, EXIF_SIGNATURE)) {
      const found = readOrientation(payload.subarray(EXIF_SIGNATURE.length));
      const keepOrientation = orientation === undefined && found !== undefined && found > 1;
      orientation ??= found;
      edits.replace(
        start,
        end,
        keepOrientation
          ? Buffer.concat([
              Buffer.from([0xff, 0xe1, 0, 34]),
              EXIF_SIGNATURE,
              orientationTiff(found),
            ])
          : undefined,
      );
    } else if (marker === 0xe0 && payload.toString("latin1", 0, 5) === "JFIF\0") {
      if (payload.length < 14) return null;
      if (payload.length > 14 || payload[12] !== 0 || payload[13] !== 0) {
        const jfif = Buffer.from([0xff, 0xe0, 0, 16, ...payload.subarray(0, 12), 0, 0]);
        edits.replace(start, end, jfif);
      }
    } else if (
      marker === 0xfe ||
      (marker >= 0xe0 &&
        marker <= 0xef &&
        !(marker === 0xe2 && payload.toString("latin1", 0, 12) === "ICC_PROFILE\0") &&
        !(marker === 0xee && payload.length === 12 && payload.toString("latin1", 0, 5) === "Adobe"))
    ) {
      edits.replace(start, end);
    }
    inScan = marker === 0xda || (inScan && marker === 0xdc);
    sawScan ||= inScan;
    offset = end;
  }
  return null;
}

function pngOrientationChunk(orientation: number) {
  const tiff = orientationTiff(orientation);
  const chunk = Buffer.alloc(tiff.length + 12);
  chunk.writeUInt32BE(tiff.length);
  chunk.write("eXIf", 4);
  tiff.copy(chunk, 8);
  chunk.writeUInt32BE(NodeZlib.crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

function stripPng(bytes: Buffer) {
  const edits = new ImageEdits(bytes);
  let sawData = false;
  let orientation: number | undefined;
  for (let offset = PNG_SIGNATURE.length; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > bytes.length) return null;
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (offset === PNG_SIGNATURE.length && (type !== "IHDR" || length !== 13)) return null;
    if (NodeZlib.crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4))
      return null;
    if (type === "IEND") return sawData && length === 0 ? edits.finish(end) : null;
    if (type === "IDAT") sawData = true;
    if (type === "eXIf") {
      const found = readOrientation(bytes.subarray(offset + 8, end - 4));
      edits.replace(
        offset,
        end,
        orientation === undefined && found !== undefined && found > 1
          ? pngOrientationChunk(found)
          : undefined,
      );
      orientation ??= found;
    } else if (PNG_METADATA.has(type)) {
      edits.replace(offset, end);
    }
    offset = end;
  }
  return null;
}

const WEBP_EXIF_FLAG = 0x08;
const WEBP_XMP_FLAG = 0x04;

function webpOrientationChunk(orientation: number, hasExifSignature: boolean) {
  const tiff = orientationTiff(orientation);
  const payload = hasExifSignature ? Buffer.concat([EXIF_SIGNATURE, tiff]) : tiff;
  const header = Buffer.alloc(8);
  header.write("EXIF");
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

function stripWebp(bytes: Buffer) {
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  const edits = new ImageEdits(bytes);
  let hasExtendedHeader = false;
  let sawImage = false;
  let orientation: number | undefined;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) return null;
    const type = bytes.toString("latin1", offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const end = offset + 8 + length + (length % 2);
    if (end > bytes.length) return null;
    if (type === "VP8X") {
      if (offset !== 12 || length !== 10) return null;
      hasExtendedHeader = true;
    }
    if (type === "VP8 " || type === "VP8L" || type === "ANMF") sawImage = true;
    if (type === "EXIF") {
      const payload = bytes.subarray(offset + 8, offset + 8 + length);
      const hasSignature = startsWith(payload, EXIF_SIGNATURE);
      const found = readOrientation(
        hasSignature ? payload.subarray(EXIF_SIGNATURE.length) : payload,
      );
      edits.replace(
        offset,
        end,
        orientation === undefined && found !== undefined && found > 1 && hasExtendedHeader
          ? webpOrientationChunk(found, hasSignature)
          : undefined,
      );
      orientation ??= found;
    } else if (type === "XMP ") {
      edits.replace(offset, end);
    }
    offset = end;
  }
  if (!sawImage) return null;
  const stripped = edits.finish();
  const flags = hasExtendedHeader ? bytes[20]! : 0;
  const keptFlags =
    (flags & ~(WEBP_EXIF_FLAG | WEBP_XMP_FLAG)) |
    (hasExtendedHeader && orientation !== undefined && orientation > 1 ? WEBP_EXIF_FLAG : 0);
  if (stripped.length === bytes.length && keptFlags === flags) return stripped;
  const output = stripped.length === bytes.length ? Buffer.from(stripped) : stripped;
  output.writeUInt32LE(output.length - 8, 4);
  if (hasExtendedHeader) output[20] = keptFlags;
  return output;
}

function gifColorTableBytes(flags: number) {
  return (flags & 0x80) === 0 ? 0 : 3 * (2 << (flags & 7));
}

function skipGifSubBlocks(bytes: Buffer, offset: number) {
  while (offset < bytes.length) {
    const length = bytes[offset++]!;
    if (length === 0) return offset;
    offset += length;
  }
  return -1;
}

function stripGif(bytes: Buffer) {
  if (bytes.length < 13) return null;
  const edits = new ImageEdits(bytes);
  let sawImage = false;
  let offset = 13 + gifColorTableBytes(bytes[10]!);
  while (offset < bytes.length) {
    const start = offset;
    const introducer = bytes[offset++];
    if (introducer === 0x3b) return sawImage ? edits.finish(offset) : null;
    if (introducer === 0x2c) {
      if (offset + 9 >= bytes.length) return null;
      offset += 10 + gifColorTableBytes(bytes[offset + 8]!);
      sawImage = true;
    } else if (introducer === 0x21) {
      offset++;
    } else {
      return null;
    }
    const end = skipGifSubBlocks(bytes, offset);
    if (end < 0) return null;
    if (introducer === 0x21) {
      const label = bytes[start + 1];
      const application = bytes.toString("latin1", offset + 1, offset + 12);
      const isLoopControl =
        (application === "NETSCAPE2.0" || application === "ANIMEXTS1.0") &&
        bytes[offset] === 11 &&
        bytes[offset + 12] === 3 &&
        bytes[offset + 13] === 1 &&
        end === offset + 17;
      if (label === 0xfe || (label === 0xff && !isLoopControl)) edits.replace(start, end);
    }
    offset = end;
  }
  return null;
}

const stripByFormat = { jpeg: stripJpeg, png: stripPng, webp: stripWebp, gif: stripGif };

export const stripImageMetadata = Effect.fnUntraced(function* (input: Uint8Array) {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const format = imageFormat(bytes);
  const stripped =
    format === null
      ? null
      : yield* Effect.try({
          try: () => stripByFormat[format](bytes),
          catch: () => "invalid image structure" as const,
        }).pipe(Effect.orElseSucceed(() => null));
  if (stripped === null) {
    yield* Effect.logWarning("Could not strip image attachment metadata.", {
      reason: format === null ? "unsupported format" : "invalid image structure",
      format,
    });
    return bytes;
  }
  return stripped;
});
