// Identificación de archivos (ffprobe) y conversión a sticker (ffmpeg).
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { addStickerExif, webpInfo } from './webp.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

const STATIC_MAX_BYTES = 100 * 1024; // límite de WhatsApp para stickers estáticos
// Peso máximo de un sticker animado (se puede cambiar con "pesoMaximoKB" en config.json).
// 1 MB es lo que aceptan los stickers que se envían por chat.
export const DEFAULT_ANIMATED_MAX_KB = 1000;
const AUDIO_MAX_BYTES = 256 * 1024;

// Códecs que ffprobe reporta para archivos de imagen.
const IMAGE_CODECS = new Set([
  'mjpeg', 'png', 'apng', 'webp', 'gif', 'bmp', 'tiff', 'jpeg2000', 'jpegls', 'jpegxl', 'qoi',
  'pam', 'ppm', 'pgm', 'pgmyuv', 'pbm', 'targa', 'sgi', 'xbm', 'xwd', 'dpx', 'exr', 'hdr', 'pcx', 'psd', 'avif'
]);
const ANIMATABLE_IMAGE_CODECS = new Set(['gif', 'apng', 'webp', 'webp_anim']);

function run(cmd, args, { timeoutMs = 240_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} tardó demasiado y se canceló`));
    }, timeoutMs);
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.on('error', err => {
      clearTimeout(timer);
      if (err.code === 'ENOENT') {
        reject(new Error(`No encontré "${cmd}". Instala FFmpeg y asegúrate de que esté en el PATH.`));
      } else {
        reject(err);
      }
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        const tail = stderr.trim().split('\n').slice(-4).join(' | ');
        reject(new Error(`${cmd} falló (código ${code}): ${tail}`));
      }
    });
  });
}

export async function checkFfmpeg() {
  const { stdout } = await run(FFMPEG, ['-hide_banner', '-encoders']);
  const missing = ['libwebp', 'libwebp_anim', 'libopus'].filter(e => !new RegExp(`\\s${e}\\s`).test(stdout));
  if (missing.length) {
    throw new Error(`Tu FFmpeg no tiene estos codificadores: ${missing.join(', ')}. Instala una versión "full" (por ejemplo: winget install Gyan.FFmpeg).`);
  }
  await run(FFPROBE, ['-version']);
}

const num = v => {
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Identifica qué es un archivo.
 * kind: 'image' | 'gif' | 'video' | 'audio'
 */
export async function probe(file, { gifHint = false } = {}) {
  let info;
  try {
    const { stdout } = await run(FFPROBE, [
      '-v', 'error', '-count_packets',
      '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,width,height,nb_read_packets,duration,start_time:stream_disposition=attached_pic',
      '-of', 'json', file
    ], { timeoutMs: 60_000 });
    info = JSON.parse(stdout);
  } catch {
    return null;
  }
  const streams = info.streams || [];
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find(s => s.codec_type === 'audio');
  const duration = num(info.format?.duration) || num(video?.duration) || num(audio?.duration);

  if (video) {
    const packets = Number.parseInt(video.nb_read_packets, 10) || 0;
    const codec = video.codec_name;
    let kind;
    if (ANIMATABLE_IMAGE_CODECS.has(codec)) {
      kind = packets > 1 ? 'gif' : 'image';
    } else if (packets <= 1 && !audio) {
      // Un solo cuadro es una imagen, sea JPG, PNG, HEIC (iPhone/TikTok) u otra.
      kind = 'image';
    } else {
      kind = gifHint && !audio ? 'gif' : 'video';
    }
    const hasAudio = kind !== 'image' && Boolean(audio);
    let videoDuration = num(video.duration) || duration;
    if (!videoDuration && codec === 'webp_anim') {
      // ffprobe no informa la duración de los WebP animados: la sumamos de sus cuadros.
      try {
        videoDuration = webpInfo(await fs.readFile(file)).durationMs / 1000;
      } catch {
        videoDuration = 0;
      }
    }
    return {
      // Cuadros por segundo del original: nunca generamos más que esto.
      fps: kind !== 'image' && packets > 1 && videoDuration > 0 ? packets / videoDuration : 0,
      kind,
      codec,
      width: video.width || 0,
      height: video.height || 0,
      duration: kind === 'image' ? 0 : duration || videoDuration,
      hasAudio,
      videoDuration: kind === 'image' ? 0 : videoDuration,
      audioDuration: hasAudio ? num(audio.duration) || duration : 0,
      // Desfase del audio respecto del primer cuadro (algunos videos de celular lo traen).
      audioOffset: hasAudio ? num(audio.start_time) - num(video.start_time) : 0
    };
  }
  if (audio) {
    return {
      kind: 'audio', codec: audio.codec_name, width: 0, height: 0, duration, hasAudio: true,
      videoDuration: 0, audioDuration: num(audio.duration) || duration, audioOffset: 0
    };
  }
  return null;
}

function fitFilter(size, mode) {
  if (mode === 'recortar') {
    return `scale=${size}:${size}:force_original_aspect_ratio=increase:flags=lanczos,crop=${size}:${size},setsar=1,format=rgba`;
  }
  // "ajustar": la imagen entera, con bordes transparentes.
  return `scale=${size}:${size}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${size}:${size}:(ow-iw)/2:(oh-ih)/2:color=black@0,setsar=1`;
}

async function sizeOf(file) {
  return (await fs.stat(file)).size;
}

async function finish(file, meta) {
  const raw = await fs.readFile(file);
  return addStickerExif(raw, meta);
}

/** Imagen → sticker estático (WebP ≤ 100 KB). */
export async function imageToStaticSticker(input, out, { mode, meta }) {
  const ladder = [[512, 80], [512, 65], [512, 50], [512, 38], [512, 28], [448, 25], [384, 22]];
  let best = null;
  for (const [size, quality] of ladder) {
    await run(FFMPEG, [
      '-y', '-v', 'error', '-i', input, '-frames:v', '1', '-an',
      '-vf', fitFilter(size, mode),
      '-c:v', 'libwebp', '-lossless', '0', '-quality', String(quality), '-compression_level', '6',
      '-f', 'webp', out
    ]);
    const bytes = await sizeOf(out);
    if (!best || bytes < best.bytes) {
      best = { bytes, buffer: await fs.readFile(out) };
    }
    if (bytes <= STATIC_MAX_BYTES - 2048) break;
  }
  await fs.writeFile(out, best.buffer);
  return { buffer: await finish(out, meta), animated: false };
}

// Un píxel casi invisible que alterna entre cuadros. Solo para imágenes fijas:
// evita que el codificador fusione todos los cuadros (idénticos) en uno solo.
const BLINK = "drawbox=x=0:y=0:w=1:h=1:color=white@0.02:t=fill:replace=1:enable='mod(n,2)'";

// Opciones en orden de preferencia: [fps, tamaño, calidad].
// Para que se vea fluido, primero se sacrifica calidad y tamaño; los fps, al final.
// Siempre son fps enteros: con duraciones en segundos enteros, la animación
// dura exactamente lo mismo que el audio.
const VIDEO_LADDER = [
  [24, 512, 65], [20, 512, 55], [20, 512, 42], [20, 448, 42], [20, 384, 42],
  [20, 384, 30], [15, 384, 32], [12, 384, 30], [10, 384, 30], [10, 320, 25],
  [8, 320, 22], [5, 320, 20]
];
const STILL_LADDER = [[4, 512, 75], [4, 512, 60], [4, 512, 45], [4, 448, 35], [4, 384, 25]];

// Cuánto cambia el peso al pasar de una opción a otra (medido con videos de prueba).
function estimateRatio(from, to) {
  return (to.fps / from.fps) ** 0.9 * (to.size / from.size) ** 1.6 * Math.exp(0.0163 * (to.quality - from.quality));
}

function candidatesFor(ladder, maxFps) {
  const cap = maxFps > 0 ? Math.max(1, Math.round(maxFps)) : Infinity;
  const seen = new Set();
  const list = [];
  for (const [fps, size, quality] of ladder) {
    const c = { fps: Math.min(fps, cap), size, quality };
    const key = `${c.fps}-${c.size}-${c.quality}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push(c);
    }
  }
  return list;
}

async function encodeAnimated({ input, out, mode, ladder, filterSuffix = '', output = [], maxFps = 0, maxKB = DEFAULT_ANIMATED_MAX_KB }) {
  const maxBytes = maxKB * 1000;
  const target = maxBytes * 0.95;
  const candidates = candidatesFor(ladder, maxFps);
  let smallest = null;
  let last = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i];
    // Si por lo medido esta opción seguro no entra, la saltamos sin codificar.
    const isLastChance = i === candidates.length - 1;
    if (last && !isLastChance && last.bytes * estimateRatio(last, c) > target * 1.15) continue;
    const filter = [`fps=${c.fps}`, fitFilter(c.size, mode), filterSuffix].filter(Boolean).join(',');
    await run(FFMPEG, [
      '-y', '-v', 'error', ...input,
      '-an', '-sn', '-dn', '-vf', filter, ...output,
      '-c:v', 'libwebp_anim', '-lossless', '0', '-quality', String(c.quality), '-compression_level', '4',
      '-loop', '0', '-f', 'webp', out
    ]);
    const bytes = await sizeOf(out);
    last = { ...c, bytes };
    if (bytes <= target) return { buffer: await fs.readFile(out), ...last };
    if (!smallest || bytes < smallest.bytes) smallest = { ...last, buffer: await fs.readFile(out) };
  }
  if (smallest.bytes > maxBytes) {
    throw new Error('El sticker quedó demasiado pesado incluso con la calidad mínima');
  }
  await fs.writeFile(out, smallest.buffer);
  return smallest;
}

/** Video o GIF → sticker animado (WebP animado), sin audio. */
export async function videoToAnimatedSticker(input, out, { mode, maxSeconds, meta, sourceFps = 0, maxKB }) {
  const { buffer, fps, size } = await encodeAnimated({
    input: ['-t', String(maxSeconds), '-i', input],
    out,
    mode,
    ladder: VIDEO_LADDER,
    maxFps: sourceFps,
    maxKB
  });
  const info = webpInfo(buffer);
  if (info.frames < 2) {
    // Un "video" de un solo cuadro: lo tratamos como imagen animada.
    return stillToAnimatedSticker(input, out, { mode, seconds: 1, meta });
  }
  return { buffer: await finish(out, meta), animated: true, durationMs: info.durationMs, fps, size };
}

/** Imagen fija → animación de `length` segundos con cuadros regulares. */
async function stillAnimation(input, out, { mode, length }) {
  const frame = out.replace(/\.webp$/i, '') + '.frame.png';
  try {
    await run(FFMPEG, ['-y', '-v', 'error', '-i', input, '-frames:v', '1', '-an', '-vf', fitFilter(512, mode), frame]);
    const { buffer } = await encodeAnimated({
      input: ['-loop', '1', '-framerate', '4', '-i', frame],
      out,
      mode,
      ladder: STILL_LADDER,
      filterSuffix: BLINK,
      output: ['-t', String(length)]
    });
    return buffer;
  } finally {
    await fs.rm(frame, { force: true });
  }
}

/** Imagen fija → sticker animado sin audio. */
export async function stillToAnimatedSticker(input, out, { mode, seconds, meta }) {
  const buffer = await stillAnimation(input, out, { mode, length: Math.max(1, Math.min(seconds, 60)) });
  return { buffer: await finish(out, meta), animated: true, durationMs: webpInfo(buffer).durationMs };
}

/**
 * Duración común del sticker con audio, en segundos enteros.
 * Animación, audio y el campo "seconds" del mensaje quedan iguales, así al
 * repetirse (WhatsApp los reproduce 3 veces) no se desfasan.
 *  - video con su propio audio: lo que dura el video
 *  - imagen + audio: lo que dura el audio
 *  - GIF/video + audio de otro archivo: lo más largo de los dos
 *    (el visual se repite o el audio se completa con silencio)
 */
export function soundStickerLength(visual, audioSource, maxSeconds) {
  const audioLength = audioSource.audioDuration || audioSource.duration || 1;
  const visualLength = visual.videoDuration || visual.duration || 0;
  let length;
  if (visual.kind === 'image') length = audioLength;
  else if (audioSource === visual) length = visualLength;
  else length = Math.max(visualLength, audioLength);
  const cap = Math.max(1, Math.floor(maxSeconds));
  return Math.min(cap, Math.max(1, Math.floor(length + 0.1)));
}

/**
 * Audio del sticker: Ogg/Opus mono 48 kHz, de exactamente `length` segundos.
 * Se hace en dos pasos (PCM limpio y luego Opus) para que el Ogg final tenga
 * una sola pista sin metadatos.
 */
async function encodeStickerAudio(input, outOgg, { length, offset = 0 }) {
  const wav = outOgg.replace(/\.ogg$/i, '') + '.pcm.wav';
  // Los tiempos del audio empiezan en 0 aunque en el archivo arranque más tarde.
  const filters = ['asetpts=PTS-STARTPTS'];
  if (offset > 0.005) filters.push(`adelay=${Math.round(offset * 1000)}:all=1`);
  else if (offset < -0.005) filters.push(`atrim=start=${(-offset).toFixed(3)}`, 'asetpts=PTS-STARTPTS');
  const fadeOut = Math.min(0.08, length / 4);
  filters.push(
    'aresample=48000',
    'apad',
    `atrim=end=${length}`,
    'afade=t=in:d=0.02',
    `afade=t=out:st=${(length - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`
  );
  try {
    await run(FFMPEG, [
      '-y', '-v', 'error', '-t', (length + Math.abs(offset) + 1).toFixed(3), '-i', input,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-af', filters.join(','), '-ar', '48000',
      '-c:a', 'pcm_s16le', '-f', 'wav', wav
    ]);
    let bitrate = 48;
    for (;;) {
      await run(FFMPEG, [
        '-y', '-v', 'error', '-i', wav,
        '-c:a', 'libopus', '-b:a', `${bitrate}k`, '-vbr', 'on', '-application', 'audio',
        '-map_metadata', '-1', '-f', 'ogg', outOgg
      ]);
      if ((await sizeOf(outOgg)) <= AUDIO_MAX_BYTES || bitrate <= 16) break;
      bitrate = Math.floor(bitrate / 2);
    }
    return await fs.readFile(outOgg);
  } finally {
    await fs.rm(wav, { force: true });
  }
}

/**
 * Sticker con audio sincronizado.
 * visual / audioSource: elementos devueltos por probe() con su `path`.
 * Devuelve { webp, ogg, seconds, durationMs }.
 */
export async function makeSoundSticker({ visual, audioSource, dir, name, mode, maxSeconds, meta, maxKB }) {
  const length = soundStickerLength(visual, audioSource, maxSeconds);
  const out = path.join(dir, `${name}.webp`);
  const ogg = path.join(dir, `${name}.ogg`);

  let buffer;
  let fps = 4;
  let size = 512;
  if (visual.kind === 'image') {
    buffer = await stillAnimation(visual.path, out, { mode, length });
  } else {
    const visualLength = visual.videoDuration || visual.duration || 0;
    const loop = visualLength + 0.05 < length;
    const result = await encodeAnimated({
      input: [...(loop ? ['-stream_loop', '-1'] : []), '-i', visual.path],
      out,
      mode,
      ladder: VIDEO_LADDER,
      maxFps: visual.fps,
      maxKB,
      // tpad repite el último cuadro si al video le faltan milisegundos.
      filterSuffix: `tpad=stop_mode=clone:stop_duration=${length}`,
      output: ['-t', String(length)]
    });
    buffer = result.buffer;
    fps = result.fps;
    size = result.size;
  }
  const offset = audioSource === visual ? visual.audioOffset || 0 : 0;
  const audio = await encodeStickerAudio(audioSource.path, ogg, { length, offset });
  return { webp: await finish(out, meta), ogg: audio, seconds: length, fps, size, durationMs: webpInfo(buffer).durationMs };
}

