import {
  EMOTE_MAX_DECODED_PIXELS, EMOTE_MAX_DIMENSION, EMOTE_MAX_FILE_BYTES, EMOTE_MAX_FRAMES,
  type EmoteMimeType,
} from '@impartation/shared';

export const EMOTE_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif'] as const;

export interface EmoteInspectionLimits {
  maxFileBytes: number;
  maxDimension: number;
  maxFrames: number;
  maxDecodedPixels: number;
}

type Dimensions = { width: number; height: number };
type ImageInfo = Dimensions & { frameCount: number };
export type EmoteInspectionResult =
  | ({ ok: true; mimeType: EmoteMimeType; animated: boolean } & ImageInfo)
  | { ok: false; reason: string };

const defaultLimits: EmoteInspectionLimits = {
  maxFileBytes: EMOTE_MAX_FILE_BYTES,
  maxDimension: EMOTE_MAX_DIMENSION,
  maxFrames: EMOTE_MAX_FRAMES,
  maxDecodedPixels: EMOTE_MAX_DECODED_PIXELS,
};

const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function invalid(reason: string): never {
  throw new Error(reason);
}

function inspectPng(buffer: Buffer): ImageInfo {
  if (!buffer.subarray(0, 8).equals(pngSignature)) invalid('PNG signature mismatch');
  let dimensions: Dimensions | undefined;
  let hasData = false;
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const kind = buffer.toString('latin1', offset + 4, offset + 8);
    const data = offset + 8;
    const next = data + length + 4; // Includes the CRC.
    if (next > buffer.length) invalid('Truncated PNG chunk');
    if (!dimensions) {
      if (kind !== 'IHDR' || length !== 13) invalid('Invalid PNG IHDR');
      dimensions = { width: buffer.readUInt32BE(data), height: buffer.readUInt32BE(data + 4) };
    } else if (kind === 'IHDR') {
      invalid('Duplicate PNG IHDR');
    }
    if (kind === 'acTL') invalid('Animated PNG (APNG) is unsupported');
    if (kind === 'IDAT' && length > 0) hasData = true;
    if (kind === 'IEND') {
      if (length !== 0 || !hasData || next !== buffer.length) invalid('Invalid PNG ending');
      return { ...dimensions, frameCount: 1 };
    }
    offset = next;
  }
  return invalid('Missing PNG IEND');
}

function isJpegSof(marker: number): boolean {
  return (marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker);
}

function inspectJpeg(buffer: Buffer): ImageInfo {
  if (buffer[0] !== 0xff || buffer[1] !== 0xd8) invalid('JPEG signature mismatch');
  let dimensions: Dimensions | undefined;
  let inScan = false;
  let hasScan = false;
  let offset = 2;
  while (offset < buffer.length) {
    if (inScan) {
      offset = buffer.indexOf(0xff, offset);
      if (offset === -1) break;
    } else if (buffer[offset] !== 0xff) {
      invalid('Invalid JPEG marker');
    }
    while (buffer[offset] === 0xff) offset++;
    if (offset === buffer.length) break;
    const marker = buffer[offset++]!;
    if (marker === 0x00) {
      if (!inScan) invalid('Invalid JPEG byte stuffing');
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) {
      if (!dimensions || !hasScan) invalid('Incomplete JPEG image');
      return { ...dimensions, frameCount: 1 };
    }
    if (marker === 0xd8) invalid('Unexpected JPEG SOI');

    inScan = false;
    if (offset + 2 > buffer.length) invalid('Truncated JPEG segment length');
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) invalid('Invalid JPEG segment length');
    if (isJpegSof(marker)) {
      if (length < 8 || dimensions) invalid('Invalid JPEG frame header');
      dimensions = { width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
    }
    if (marker === 0xda) {
      if (!dimensions) invalid('JPEG scan precedes frame header');
      hasScan = inScan = true;
    }
    offset += length;
  }
  return invalid('Missing JPEG EOI');
}

function* webpChunks(buffer: Buffer, start: number, end: number) {
  for (let offset = start; offset < end;) {
    if (offset + 8 > end) invalid('Truncated WebP chunk header');
    const kind = buffer.toString('latin1', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const data = offset + 8;
    offset = data + size + (size % 2);
    if (offset > end) invalid('WebP chunk exceeds container bounds');
    yield { kind, data, size };
  }
}

function webpPayload(buffer: Buffer, kind: string, data: number, size: number): Dimensions | undefined {
  if (kind === 'VP8 ') {
    if (size < 10 || (buffer[data]! & 1) !== 0 || buffer.readUIntBE(data + 3, 3) !== 0x9d012a) {
      invalid('Invalid WebP VP8 keyframe');
    }
    const width = buffer.readUInt16LE(data + 6) & 0x3fff;
    const height = buffer.readUInt16LE(data + 8) & 0x3fff;
    if (!width || !height) invalid('Invalid WebP VP8 dimensions');
    return { width, height };
  }
  if (kind === 'VP8L') {
    if (size < 5 || buffer[data] !== 0x2f) invalid('Invalid WebP VP8L header');
    const bits = buffer.readUInt32LE(data + 1);
    if (bits >>> 29) invalid('Invalid WebP VP8L version');
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
}

function inspectWebp(buffer: Buffer, maxFrames: number): ImageInfo {
  if (buffer.length < 12 || buffer.toString('latin1', 0, 4) !== 'RIFF'
    || buffer.toString('latin1', 8, 12) !== 'WEBP') invalid('WebP signature mismatch');
  const end = 8 + buffer.readUInt32LE(4);
  if (end < 12 || end > buffer.length) invalid('Invalid WebP RIFF size');
  let canvas: Dimensions | undefined;
  let payload: Dimensions | undefined;
  let hasAnimationFlag = false;
  let hasAnim = false;
  let frameCount = 0;
  for (const { kind, data, size } of webpChunks(buffer, 12, end)) {
    if (kind === 'VP8X') {
      if (data !== 20 || size < 10) invalid('Invalid WebP VP8X header');
      canvas = { width: buffer.readUIntLE(data + 4, 3) + 1, height: buffer.readUIntLE(data + 7, 3) + 1 };
      hasAnimationFlag = (buffer[data]! & 0x02) !== 0;
    } else if (kind === 'ANIM') {
      if (!hasAnimationFlag || hasAnim || size < 6) invalid('Invalid WebP ANIM chunk');
      hasAnim = true;
    } else if (kind === 'ANMF') {
      if (!canvas || !hasAnim || size < 16) invalid('Invalid WebP ANMF chunk');
      if (++frameCount > maxFrames) invalid('WebP exceeds maximum frame count');
      const x = buffer.readUIntLE(data, 3) * 2;
      const y = buffer.readUIntLE(data + 3, 3) * 2;
      const width = buffer.readUIntLE(data + 6, 3) + 1;
      const height = buffer.readUIntLE(data + 9, 3) + 1;
      if (x + width > canvas.width || y + height > canvas.height) invalid('WebP frame exceeds canvas bounds');
      let frame: Dimensions | undefined;
      for (const chunk of webpChunks(buffer, data + 16, data + size)) {
        const image = webpPayload(buffer, chunk.kind, chunk.data, chunk.size);
        if (!image) continue;
        if (frame) invalid('Duplicate WebP frame payload');
        frame = image;
      }
      if (frame?.width !== width || frame.height !== height) invalid('Invalid WebP frame payload');
    } else {
      const image = webpPayload(buffer, kind, data, size);
      if (!image) continue;
      if (payload || hasAnimationFlag) invalid('Unexpected WebP image payload');
      payload = image;
    }
  }
  if (hasAnimationFlag && canvas && hasAnim && frameCount > 0) return { ...canvas, frameCount };
  if (!payload || (canvas && (canvas.width !== payload.width || canvas.height !== payload.height))) {
    invalid('Missing or inconsistent WebP image payload');
  }
  return { ...payload, frameCount: 1 };
}

function skipGifColorTable(offset: number, flags: number): number {
  return (flags & 0x80) ? offset + 3 * (2 << (flags & 0x07)) : offset;
}

function skipGifSubBlocks(buffer: Buffer, offset: number): number {
  while (offset < buffer.length) {
    const length = buffer[offset++]!;
    if (length === 0) return offset;
    offset += length;
  }
  return invalid('Truncated GIF data sub-blocks');
}

function inspectGif(buffer: Buffer, maxFrames: number): ImageInfo {
  const magic = buffer.toString('latin1', 0, 6);
  if (magic !== 'GIF87a' && magic !== 'GIF89a') invalid('GIF signature mismatch');
  if (buffer.length < 13) invalid('Truncated GIF logical screen descriptor');
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  let offset = skipGifColorTable(13, buffer[10]!);
  if (offset > buffer.length) invalid('Truncated GIF global color table');
  let frameCount = 0;
  while (offset < buffer.length) {
    const block = buffer[offset++]!;
    if (block === 0x3b) {
      if (frameCount === 0) invalid('GIF has no image frames');
      return { width, height, frameCount };
    }
    if (block === 0x21) {
      if (offset === buffer.length) invalid('Truncated GIF extension label');
      offset = skipGifSubBlocks(buffer, offset + 1);
      continue;
    }
    if (block !== 0x2c) invalid('Invalid GIF block introducer');
    if (offset + 9 > buffer.length) invalid('Truncated GIF image descriptor');
    if (++frameCount > maxFrames) invalid('GIF exceeds maximum frame count');
    const left = buffer.readUInt16LE(offset);
    const top = buffer.readUInt16LE(offset + 2);
    const frameWidth = buffer.readUInt16LE(offset + 4);
    const frameHeight = buffer.readUInt16LE(offset + 6);
    if (!frameWidth || !frameHeight || left + frameWidth > width || top + frameHeight > height) {
      invalid('Invalid GIF frame bounds');
    }
    offset = skipGifColorTable(offset + 9, buffer[offset + 8]!);
    if (offset >= buffer.length) invalid('Truncated GIF color table or LZW code size');
    const codeSize = buffer[offset++]!;
    if (codeSize < 2 || codeSize > 12) invalid('Invalid GIF LZW code size');
    offset = skipGifSubBlocks(buffer, offset);
  }
  return invalid('Missing GIF trailer');
}

export function inspectEmoteImage(
  buffer: Buffer,
  extension: string,
  limits?: Partial<EmoteInspectionLimits>,
): EmoteInspectionResult {
  const { maxFileBytes, maxDimension, maxFrames, maxDecodedPixels } = { ...defaultLimits, ...limits };
  try {
    if (buffer.length === 0 || buffer.length > maxFileBytes) invalid('Invalid emote file size');
    let mimeType: EmoteMimeType;
    let image: ImageInfo;
    switch (extension.toLowerCase()) {
      case '.png':
        mimeType = 'image/png';
        image = inspectPng(buffer);
        break;
      case '.jpg':
      case '.jpeg':
        mimeType = 'image/jpeg';
        image = inspectJpeg(buffer);
        break;
      case '.webp':
        mimeType = 'image/webp';
        image = inspectWebp(buffer, maxFrames);
        break;
      case '.gif':
        mimeType = 'image/gif';
        image = inspectGif(buffer, maxFrames);
        break;
      default:
        return { ok: false, reason: 'Unsupported emote file extension' };
    }
    const { width, height, frameCount } = image;
    if (width < 1 || height < 1 || width > maxDimension || height > maxDimension) {
      invalid(`Emote dimensions exceed the allowed range of 1–${maxDimension} pixels`);
    }
    if (frameCount < 1 || frameCount > maxFrames) invalid('Emote exceeds maximum frame count');
    if (width * height * frameCount > maxDecodedPixels) invalid('Emote exceeds decoded pixel budget');
    return { ok: true, mimeType, ...image, animated: frameCount > 1 };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
