// Utilidades para leer y modificar archivos WebP (formato RIFF).
// Sirve para saber si un sticker es animado y para incrustar los metadatos
// EXIF que WhatsApp usa para mostrar el nombre del paquete y el autor.
import { randomUUID } from 'node:crypto';

export function parseWebp(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') {
    throw new Error('El archivo no es un WebP válido');
  }
  const chunks = [];
  let off = 12;
  while (off + 8 <= buf.length) {
    const type = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    const end = start + size;
    if (end > buf.length) throw new Error('WebP truncado');
    chunks.push({ type, data: buf.subarray(start, end) });
    off = end + (size & 1);
  }
  if (!chunks.length) throw new Error('WebP vacío');
  return chunks;
}

export function buildWebp(chunks) {
  const parts = [];
  for (const { type, data } of chunks) {
    const header = Buffer.alloc(8);
    header.write(type, 0, 4, 'ascii');
    header.writeUInt32LE(data.length, 4);
    parts.push(header, data);
    if (data.length & 1) parts.push(Buffer.alloc(1));
  }
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length + 4, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

function simpleImageInfo(chunks) {
  const vp8l = chunks.find(c => c.type === 'VP8L');
  if (vp8l) {
    const bits = vp8l.data.readUInt32LE(1);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
      alpha: ((bits >>> 28) & 1) === 1
    };
  }
  const vp8 = chunks.find(c => c.type === 'VP8 ');
  if (vp8) {
    return {
      width: vp8.data.readUInt16LE(6) & 0x3fff,
      height: vp8.data.readUInt16LE(8) & 0x3fff,
      alpha: chunks.some(c => c.type === 'ALPH')
    };
  }
  throw new Error('WebP sin imagen reconocible');
}

export function webpInfo(buf) {
  const chunks = parseWebp(buf);
  const frames = chunks.filter(c => c.type === 'ANMF');
  let width;
  let height;
  if (chunks[0].type === 'VP8X') {
    width = chunks[0].data.readUIntLE(4, 3) + 1;
    height = chunks[0].data.readUIntLE(7, 3) + 1;
  } else {
    ({ width, height } = simpleImageInfo(chunks));
  }
  return {
    width,
    height,
    animated: frames.length > 0,
    frames: frames.length,
    durationMs: frames.reduce((sum, f) => sum + f.data.readUIntLE(12, 3), 0),
    hasExif: chunks.some(c => c.type === 'EXIF')
  };
}

// EXIF con una sola entrada (etiqueta 0x5741) que contiene el JSON del paquete.
// Es el formato que leen las apps de WhatsApp.
function stickerExif({ packName, publisher, emojis }) {
  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': randomUUID(),
    'sticker-pack-name': packName,
    'sticker-pack-publisher': publisher,
    emojis: emojis?.length ? emojis : ['🙂']
  }), 'utf8');
  const head = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, // TIFF little-endian
    0x08, 0x00, 0x00, 0x00, // offset del IFD
    0x01, 0x00, // 1 entrada
    0x41, 0x57, // etiqueta 0x5741
    0x07, 0x00, // tipo UNDEFINED
    0x00, 0x00, 0x00, 0x00, // longitud (se rellena abajo)
    0x16, 0x00, 0x00, 0x00 // offset de los datos (22)
  ]);
  head.writeUInt32LE(json.length, 14);
  return Buffer.concat([head, json]);
}

export function addStickerExif(buf, meta) {
  let chunks = parseWebp(buf).filter(c => c.type !== 'EXIF');
  if (chunks[0].type !== 'VP8X') {
    const { width, height, alpha } = simpleImageInfo(chunks);
    const vp8x = Buffer.alloc(10);
    vp8x[0] = alpha ? 0x10 : 0x00;
    vp8x.writeUIntLE(width - 1, 4, 3);
    vp8x.writeUIntLE(height - 1, 7, 3);
    chunks = [{ type: 'VP8X', data: vp8x }, ...chunks];
  } else {
    chunks[0] = { type: 'VP8X', data: Buffer.from(chunks[0].data) };
  }
  chunks[0].data[0] |= 0x08; // bandera EXIF
  const exif = { type: 'EXIF', data: stickerExif(meta) };
  const xmpIndex = chunks.findIndex(c => c.type === 'XMP ');
  if (xmpIndex === -1) chunks.push(exif);
  else chunks.splice(xmpIndex, 0, exif);
  return buildWebp(chunks);
}
