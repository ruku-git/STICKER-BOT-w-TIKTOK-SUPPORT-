// Envío de stickers con sonido.
//
// WhatsApp los manda con un campo nuevo que Baileys todavía no conoce:
//
//   Message.134 (FutureProofMessage)
//     └─ .1 message (Message)
//          └─ .26 stickerMessage (StickerMessage)
//               └─ .26 audioMessage (AudioMessage, Ogg/Opus)
//
// Como Baileys no sabe codificar ese campo, armamos sus bytes a mano y
// parcheamos proto.Message.encode: cuando un mensaje lleva la marca SOUND,
// se codifica sin el stickerMessage normal y se le añade el campo 134.
// El stickerMessage se queda en el objeto para que Baileys siga enviando
// la cabecera mediatype="sticker".
import crypto from 'node:crypto';
import {
  generateWAMessageFromContent,
  getMediaKeys,
  prepareWAMessageMedia,
  proto
} from '@whiskeysockets/baileys';
import { webpInfo } from './webp.js';

export const SOUND = Symbol.for('bot-stickers-audio.wrapper');
export const AUDIO_MIMETYPE = 'audio/ogg; codecs=opus';

const FIELD_FUTURE_PROOF = 134;
const FIELD_STICKER = 26; // Message.stickerMessage
const FIELD_STICKER_AUDIO = 26; // StickerMessage.audioMessage
const FIELD_FP_MESSAGE = 1; // FutureProofMessage.message

function varint(value) {
  const out = [];
  let n = value >>> 0;
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return Buffer.from(out);
}

function lengthDelimited(field, bytes) {
  return Buffer.concat([varint((field << 3) | 2), varint(bytes.length), bytes]);
}

export function buildSoundStickerBytes(stickerMessage, audioMessage) {
  const audioBytes = proto.Message.AudioMessage.encode(audioMessage).finish();
  const stickerBytes = Buffer.concat([
    proto.Message.StickerMessage.encode(stickerMessage).finish(),
    lengthDelimited(FIELD_STICKER_AUDIO, audioBytes)
  ]);
  const innerMessage = lengthDelimited(FIELD_STICKER, stickerBytes);
  return lengthDelimited(FIELD_FP_MESSAGE, innerMessage);
}

let installed = false;

export function installEncoderPatch() {
  if (installed) return;
  installed = true;
  const original = proto.Message.encode;
  proto.Message.encode = function encodeWithSoundSticker(message, writer) {
    const wrapper = message?.[SOUND];
    if (!wrapper) return original.call(this, message, writer);
    // eslint-disable-next-line no-unused-vars
    const { stickerMessage, ...rest } = message;
    const w = original.call(this, rest, writer);
    w.uint32((FIELD_FUTURE_PROOF << 3) | 2).bytes(wrapper);
    return w;
  };
}

/**
 * "streamingSidecar": un HMAC de 10 bytes por cada bloque de 64 KiB del audio
 * cifrado. Los stickers con sonido que manda la app oficial lo incluyen.
 * Ciframos de nuevo con las mismas claves y comprobamos que el resultado
 * coincida con lo que se subió; si no coincide, no se añade.
 */
export async function createStreamingSidecar(plain, mediaKey, fileEncSha256) {
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const check = crypto.createHash('sha256').update(encrypted).update(mac).digest();
  const expected = Buffer.from(fileEncSha256);
  if (check.length !== expected.length || !crypto.timingSafeEqual(check, expected)) {
    return null;
  }
  const CHUNK = 64 * 1024;
  const parts = [];
  for (let start = 0; start < encrypted.length; start += CHUNK) {
    const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
    const chunk = encrypted.subarray(start, start + CHUNK);
    parts.push(crypto.createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10));
  }
  return Buffer.concat(parts);
}

function uploadOptions(sock, logger) {
  return { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 120_000, logger };
}

/** Envía un sticker normal (estático o animado, sin audio). */
export async function sendPlainSticker(sock, jid, webp, { animated }) {
  const { width, height } = webpInfo(webp);
  return sock.sendMessage(jid, { sticker: webp, isAnimated: Boolean(animated), width, height });
}

/** Envía un sticker animado con audio. Devuelve el mensaje enviado. */
export async function sendSoundSticker(sock, jid, webp, ogg, { seconds, logger }) {
  installEncoderPatch();
  const opts = uploadOptions(sock, logger);
  const { width, height } = webpInfo(webp);
  const [visual, sound] = await Promise.all([
    prepareWAMessageMedia({ sticker: webp, isAnimated: true, width, height }, opts),
    prepareWAMessageMedia({ audio: ogg, mimetype: AUDIO_MIMETYPE, seconds }, opts)
  ]);
  const stickerMessage = visual.stickerMessage;
  const audioMessage = sound.audioMessage;
  if (!stickerMessage || !audioMessage?.mediaKey) {
    throw new Error('No se pudo subir el sticker o su audio');
  }
  stickerMessage.isAnimated = true;
  audioMessage.mimetype = AUDIO_MIMETYPE;
  audioMessage.seconds = seconds;
  try {
    const sidecar = await createStreamingSidecar(ogg, audioMessage.mediaKey, audioMessage.fileEncSha256);
    if (sidecar) audioMessage.streamingSidecar = sidecar;
  } catch (err) {
    logger?.debug({ err }, 'no se pudo calcular el sidecar del audio');
  }

  const waMsg = generateWAMessageFromContent(jid, { stickerMessage }, { userJid: sock.user?.id });
  waMsg.message.stickerMessage.isAnimated = true;
  waMsg.message[SOUND] = buildSoundStickerBytes(waMsg.message.stickerMessage, audioMessage);
  await sock.relayMessage(jid, waMsg.message, { messageId: waMsg.key.id });
  return waMsg;
}
