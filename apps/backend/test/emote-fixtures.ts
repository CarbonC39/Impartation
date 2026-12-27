import { crc32, deflateSync } from 'node:zlib';

function pngChunk(kind: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length);
  chunk.write(kind, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}

export function png(width = 1, height = 1, apng = false): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // Grayscale, 8 bits per pixel.
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    ...(apng ? [pngChunk('acTL', Buffer.from('0000000100000000', 'hex'))] : []),
    pngChunk('IDAT', deflateSync(Buffer.alloc((1 + width) * height))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function jpegSegment(marker: number, data: Buffer): Buffer {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
}

export function jpeg(): Buffer {
  // A grayscale baseline JPEG with one block and single-symbol DC/AC tables.
  const huffman = (table: number) => Buffer.concat([Buffer.from([table, 1]), Buffer.alloc(16)]);
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    jpegSegment(0xdb, Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 1)])),
    jpegSegment(0xc0, Buffer.from([8, 0, 1, 0, 1, 1, 1, 0x11, 0])),
    jpegSegment(0xc4, Buffer.concat([huffman(0), huffman(0x10)])),
    jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.from([0x3f, 0xff, 0xd9]),
  ]);
}

function webpChunk(kind: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(8 + data.length + (data.length % 2));
  chunk.write(kind, 0, 'ascii');
  chunk.writeUInt32LE(data.length, 4);
  data.copy(chunk, 8);
  return chunk;
}

function webpContainer(...chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from('WEBP'), ...chunks]);
  const riff = Buffer.from('RIFF\0\0\0\0');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function webpLosslessPixel(): Buffer {
  // VP8L bitstream for a single opaque red pixel.
  return webpChunk('VP8L', Buffer.from('2f000000000710fd8ffe0722a2ff01', 'hex'));
}

export function webpLossy(): Buffer {
  return webpContainer(webpChunk('VP8 ', Buffer.from(
    'd001009d012a0100010002003425a00274ba01f80003b000fef0c40bff20b96175c8d7ff203fe407fc80fff8f2000000',
    'hex',
  )));
}

export function webp(frameCount?: number, width = 1, height = 1): Buffer {
  if (frameCount === undefined) return webpContainer(webpLosslessPixel());
  const canvas = Buffer.alloc(10);
  canvas[0] = 0x02;
  canvas.writeUIntLE(width - 1, 4, 3);
  canvas.writeUIntLE(height - 1, 7, 3);
  const frameHeader = Buffer.alloc(16);
  frameHeader[12] = 100; // Frame duration in milliseconds.
  const frame = webpChunk('ANMF', Buffer.concat([frameHeader, webpLosslessPixel()]));
  return webpContainer(webpChunk('VP8X', canvas), webpChunk('ANIM', Buffer.alloc(6)), ...Array<Buffer>(frameCount).fill(frame));
}

export function gif(frameCount = 1, width = 1, height = 1): Buffer {
  const screen = Buffer.from('GIF89a\0\0\0\0\x80\0\0', 'latin1');
  screen.writeUInt16LE(width, 6);
  screen.writeUInt16LE(height, 8);
  const colorTable = Buffer.from('000000ffffff', 'hex');
  const loop = Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex');
  const frame = Buffer.from('21f904000a0000002c0000000001000100000202440100', 'hex');
  return Buffer.concat([screen, colorTable, loop, ...Array<Buffer>(frameCount).fill(frame), Buffer.from([0x3b])]);
}
