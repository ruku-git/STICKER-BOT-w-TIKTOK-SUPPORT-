// Pruebas sin conexión a WhatsApp:
//  1. interpretación de las respuestas ("todos", "1+4", ...)
//  2. identificación y conversión de archivos de ejemplo generados con ffmpeg
//  3. flujo completo del bot con un WhatsApp falso
//  4. codificación del campo 134 (sticker con audio) y del sidecar
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeWAMessage, encryptedStream, proto } from '@whiskeysockets/baileys';
import { StickerBot } from '../src/bot.js';
import { checkFfmpeg, makeSoundSticker, probe } from '../src/media.js';
import { parseSelection } from '../src/selection.js';
import {
  AUDIO_MIMETYPE,
  buildSoundStickerBytes,
  createStreamingSidecar,
  installEncoderPatch,
  SOUND
} from '../src/sound-sticker.js';
import { parseWebp, webpInfo } from '../src/webp.js';
import { Directory, resolveTarget } from '../src/directory.js';
import { createConfigCommand, Salas } from '../src/admin.js';
import { extractMedia, fetchComments, findTikTokLink, resolveVideoId } from '../src/tiktok.js';
import { stickerKey, stickerUrlsIn, TikTokChats } from '../src/tiktok-chats.js';
import { formatForTerminal, mediaFromPath, parseFilePaths, TERMINAL_JID, TERMINAL_KEY } from '../src/terminal.js';

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (err) {
    console.error(`  ✘ ${name}`);
    throw err;
  }
}

// ---------- 1. Selección ----------
console.log('\nSelección de audio');
const items = [
  { n: 1, kind: 'image', hasAudio: false },
  { n: 2, kind: 'video', hasAudio: true },
  { n: 3, kind: 'gif', hasAudio: false },
  { n: 4, kind: 'audio', hasAudio: true },
  { n: 5, kind: 'video', hasAudio: true }
];
const summary = r => (r.ok ? r.plan.map(p => `${p.item.n}${p.audioSource ? `:${p.audioSource.n}` : ''}`).join(' ') : `ERR ${r.error}`);

await test('todos: videos con su audio, imagen y gif con el único audio suelto', () => {
  assert.equal(summary(parseSelection('Todos', items)), '1:4 2:2 3:4 5:5');
});
await test('ninguno / sin audio', () => {
  assert.equal(summary(parseSelection('ninguno', items)), '1 2 3 5');
  assert.equal(summary(parseSelection('todos sin audio', items)), '1 2 3 5');
});
await test('números sueltos', () => {
  assert.equal(summary(parseSelection('2, 5', items)), '1 2:2 3 5:5');
  assert.equal(summary(parseSelection('solo el 2 y el 5', items)), '1 2:2 3 5:5');
});
await test('emparejar sticker con audio de otro archivo', () => {
  assert.equal(summary(parseSelection('3+2', items)), '1 2 3:2 5');
  assert.equal(summary(parseSelection('1 + 5', items)), '1:5 2 3 5');
});
await test('rangos, excluir y "menos"', () => {
  assert.equal(summary(parseSelection('1-3', items)), '1:4 2:2 3:4 5');
  assert.equal(summary(parseSelection('todos -3', items)), '1:4 2:2 5:5');
  assert.equal(summary(parseSelection('todos menos el 2', items)), '1:4 2 3:4 5:5');
  assert.equal(summary(parseSelection('quitar 1 3', items)), '2 5');
});
await test('errores claros', () => {
  assert.match(summary(parseSelection('9', items)), /No hay archivo 9/);
  assert.match(summary(parseSelection('4', items)), /es un audio/);
  assert.match(summary(parseSelection('2+3', items)), /no tiene audio/);
  assert.match(summary(parseSelection('banana', items)), /No entendí/);
  assert.match(summary(parseSelection('-1 -2 -3 -5', items)), /ningún sticker/);
});
await test('imagen sin audio disponible pide un audio', () => {
  const noAudio = [{ n: 1, kind: 'image', hasAudio: false }, { n: 2, kind: 'video', hasAudio: true }];
  assert.match(summary(parseSelection('1', noAudio)), /no tiene audio propio/);
  assert.equal(summary(parseSelection('todos', noAudio)), '1 2:2');
  assert.equal(summary(parseSelection('1+2', noAudio)), '1:2 2');
});

// ---------- 2. Archivos de ejemplo ----------
await checkFfmpeg();
const work = await fs.mkdtemp(path.join(os.tmpdir(), 'stickers-test-'));
const samples = path.join(work, 'samples');
await fs.mkdir(samples);
const ff = (...args) => {
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
};
const S = name => path.join(samples, name);
ff('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=1', '-frames:v', '1', S('foto.jpg'));
ff('-f', 'lavfi', '-i', 'color=c=red@0.4:size=300x600,format=rgba', '-frames:v', '1', S('logo.png'));
ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
  '-t', '12', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', S('clip.mp4'));
ff('-f', 'lavfi', '-i', 'testsrc=size=480x480:rate=25', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', S('mudo.mp4'));
ff('-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=10', '-t', '2', S('anim.gif'));
ff('-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000', '-t', '4', '-c:a', 'libopus', '-ac', '1', S('nota.ogg'));
ff('-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=44100', '-t', '6', '-c:a', 'libmp3lame', S('cancion.mp3'));

console.log('\nIdentificación de archivos');
const expected = {
  'foto.jpg': ['image', false],
  'logo.png': ['image', false],
  'clip.mp4': ['video', true],
  'mudo.mp4': ['video', false],
  'anim.gif': ['gif', false],
  'nota.ogg': ['audio', true],
  'cancion.mp3': ['audio', true]
};
for (const [file, [kind, hasAudio]] of Object.entries(expected)) {
  await test(`${file} → ${kind}${hasAudio ? ' con audio' : ''}`, async () => {
    const info = await probe(S(file));
    assert.ok(info, 'sin información');
    assert.equal(info.kind, kind);
    assert.equal(info.hasAudio, hasAudio);
  });
}
await test('un archivo que no es multimedia → null', async () => {
  await fs.writeFile(S('texto.txt'), 'hola');
  assert.equal(await probe(S('texto.txt')), null);
});

// ---------- 3. Flujo completo con WhatsApp falso ----------
console.log('\nFlujo del bot (WhatsApp simulado)');
const outbox = [];
let waiter = null;
const push = entry => {
  outbox.push(entry);
  if (waiter && waiter.check()) waiter.resolve();
};
const waitFor = (check, ms = 120_000) => new Promise((resolve, reject) => {
  if (check()) return resolve();
  const timer = setTimeout(() => reject(new Error(`timeout; outbox: ${JSON.stringify(outbox.map(o => o.text || o.type))}`)), ms);
  waiter = { check, resolve: () => { clearTimeout(timer); waiter = null; resolve(); } };
});
const fakeIo = {
  sendText: async (jid, text) => push({ type: 'text', jid, text }),
  sendSticker: async (jid, webp, animated) => push({ type: 'sticker', jid, webp, animated }),
  sendSoundSticker: async (jid, webp, ogg, seconds) => push({ type: 'sound', jid, webp, ogg, seconds })
};
const config = {
  modo: 'personal', encuadre: 'ajustar', segundosMaximos: 10, esperaSegundos: 1, minutosParaExpirar: 5,
  maxMBPorArchivo: 64, paquete: 'Prueba', autor: 'Test'
};
const silentLog = { info() {}, warn() {}, error: (...a) => console.error('    [bot]', ...a) };
const bot = new StickerBot({ config, io: fakeIo, tmpDir: path.join(work, 'bot'), log: silentLog });
const JID = '111@s.whatsapp.net';
const KEY = `${JID}|${JID}`;
const sendFile = (file, media) => bot.onMedia(KEY, JID, media, dest => fs.copyFile(S(file), dest));
const texts = () => outbox.filter(o => o.type === 'text').map(o => o.text);

await test('varios archivos → una sola lista con lo identificado', async () => {
  await Promise.all([
    sendFile('foto.jpg', { type: 'image', mimetype: 'image/jpeg' }),
    sendFile('clip.mp4', { type: 'video', mimetype: 'video/mp4' }),
    sendFile('anim.gif', { type: 'gif', mimetype: 'video/mp4', gifPlayback: true }),
    sendFile('mudo.mp4', { type: 'video', mimetype: 'video/mp4' }),
    sendFile('cancion.mp3', { type: 'document', mimetype: 'audio/mpeg', fileName: 'cancion.mp3' }),
    sendFile('texto.txt', { type: 'document', mimetype: 'application/pdf', fileName: 'tarea.pdf' })
  ]);
  await waitFor(() => texts().some(t => t.includes('¿Cuáles quieres con audio?')));
  const list = texts().find(t => t.includes('¿Cuáles'));
  console.log(list.split('\n').map(l => `      │ ${l}`).join('\n'));
  assert.match(list, /1\. 🖼️ Imagen/);
  assert.match(list, /2\. 🎬 Video · 0:12 · 🔊 con audio _\(se usan los primeros 10 s\)_/);
  assert.match(list, /3\. 🎞️ GIF/);
  assert.match(list, /4\. 🎬 Video · 0:03 · 🔇 sin audio/);
  assert.match(list, /5\. 🎵 Audio «cancion\.mp3»/);
  assert.match(list, /tarea\.pdf.*no es imagen, video ni audio/);
});

await test('respuesta inválida → explica el error', async () => {
  outbox.length = 0;
  await bot.onText(KEY, JID, '5');
  assert.match(texts()[0], /El 5 es un audio/);
});

await test('"todos menos 4" → hace los stickers con y sin audio', async () => {
  outbox.length = 0;
  await bot.onText(KEY, JID, 'todos menos 4');
  await waitFor(() => texts().some(t => t.startsWith('✅')));
  const stickers = outbox.filter(o => o.type !== 'text');
  assert.deepEqual(stickers.map(s => s.type), ['sound', 'sound', 'sound', 'sticker']);
  assert.match(texts().at(-1), /4 stickers \(3 con audio/);

  const [img, vid, gif, mute] = stickers;
  for (const s of stickers) {
    const info = webpInfo(s.webp);
    assert.equal(info.width, info.height, 'debe ser cuadrado');
    assert.ok(info.width >= 320 && info.width <= 512, `tamaño ${info.width}`);
    assert.ok(info.hasExif, 'falta EXIF');
    assert.ok(s.webp.length <= 1000 * 1024, `sticker de ${s.webp.length} bytes`);
  }
  const report = (label, s) => {
    const i = webpInfo(s.webp);
    console.log(`      ${label}: ${i.width}px, ${(s.webp.length / 1024).toFixed(0)} KB, ${i.frames} cuadros (${Math.round(i.frames / (i.durationMs / 1000))} fps), ${(i.durationMs / 1000).toFixed(1)} s${s.ogg ? `, audio ${(s.ogg.length / 1024).toFixed(0)} KB (${s.seconds} s)` : ''}`);
  };
  report('imagen + audio del 5', img);
  report('video con su audio  ', vid);
  report('gif + audio del 5   ', gif);
  report('video mudo          ', mute);

  assert.ok(webpInfo(img.webp).frames >= 2, 'la imagen con audio debe ser animada');
  assert.equal(img.seconds, 6);
  assert.equal(vid.seconds, 10, 'el audio del video se corta a 10 s');
  assert.equal(gif.seconds, 6, 'el GIF de 2 s se repite hasta cubrir el audio de 6 s');
  for (const s of [img, vid, gif]) {
    const frames = parseWebp(s.webp).filter(c => c.type === 'ANMF').map(c => c.data.readUIntLE(12, 3));
    assert.ok(Math.max(...frames) - Math.min(...frames) <= 1, `cuadros irregulares: ${[...new Set(frames)]}`);
    assert.ok(Math.abs(webpInfo(s.webp).durationMs - s.seconds * 1000) <= 5, 'la animación debe durar lo mismo que el audio');
  }
  assert.ok(webpInfo(mute.webp).animated);

  const oggPath = path.join(work, 'check.ogg');
  await fs.writeFile(oggPath, vid.ogg);
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,channels,sample_rate', '-of', 'json', oggPath], { encoding: 'utf8' });
  const streams = JSON.parse(r.stdout).streams;
  assert.equal(streams.length, 1, 'el ogg debe tener una sola pista');
  assert.equal(streams[0].codec_name, 'opus');
  assert.equal(streams[0].channels, 1);
});

await test('imagen sola (nada que elegir) → sticker estático directo, sin preguntar', async () => {
  outbox.length = 0;
  await sendFile('logo.png', { type: 'image', mimetype: 'image/png' });
  await waitFor(() => texts().some(t => t.startsWith('✅')));
  assert.ok(!texts().some(t => t.includes('¿Cuáles')));
  const st = outbox.find(o => o.type === 'sticker');
  const info = webpInfo(st.webp);
  assert.equal(info.animated, false);
  assert.ok(info.hasExif);
  assert.ok(st.webp.length <= 100 * 1024, `estático de ${st.webp.length} bytes`);
});

await test('cancelar descarta el lote', async () => {
  outbox.length = 0;
  await sendFile('clip.mp4', { type: 'video', mimetype: 'video/mp4' });
  await waitFor(() => texts().some(t => t.includes('¿Cuáles')));
  await bot.onText(KEY, JID, 'Cancelar');
  assert.match(texts().at(-1), /descarté/);
  assert.equal(bot.batches.size, 0);
});

// ---------- 3a. Elegir a qué chat van los stickers ----------
console.log('\nElegir el chat de destino');
const dir = new Directory({ file: path.join(work, 'contactos.json'), log: silentLog });
dir.upsertContacts([
  { id: '5491111111111@s.whatsapp.net', name: 'Juan Pérez' },
  { id: '5492222222222@s.whatsapp.net', name: 'Juana Gómez' },
  { id: '5493333333333@s.whatsapp.net', name: 'María' }
]);
dir.notePushName('5494444444444@s.whatsapp.net', 'Pedrito');
dir.addressBookSynced = true;
const groups = { '123-456@g.us': { subject: 'Familia 🏠' }, '789@g.us': { subject: 'Fútbol de los jueves' } };
const deps = {
  directory: dir,
  getGroups: async () => groups,
  lookupNumber: async n => (n === '5493815550000' ? `${n}@s.whatsapp.net` : null),
  ownNumber: '5493810000000'
};
const resolveSummary = r => (r.kind === 'chat' ? r.label : r.kind === 'options' ? `opciones: ${r.options.map(o => o.label).join(' | ')}` : r.kind === 'self' ? 'yo' : `error: ${r.message}`);

await test('nombre exacto, parcial y por nombre de perfil', async () => {
  assert.equal(resolveSummary(await resolveTarget('juan pérez', deps)), 'Juan Pérez (+5491111111111)');
  assert.equal(resolveSummary(await resolveTarget('maria', deps)), 'María (+5493333333333)');
  assert.equal(resolveSummary(await resolveTarget('pedrito', deps)), 'Pedrito (+5494444444444)');
});
await test('varios parecidos → lista para elegir', async () => {
  const r = await resolveTarget('juan', deps);
  assert.equal(r.kind, 'options');
  assert.equal(r.options.length, 2);
  assert.equal(resolveSummary(await resolveTarget('2', deps, r.options)), r.options[1].label);
});
await test('grupos por nombre', async () => {
  assert.equal(resolveSummary(await resolveTarget('grupo familia', deps)), '👥 Familia 🏠');
  assert.equal(resolveSummary(await resolveTarget('futbol', deps)), '👥 Fútbol de los jueves');
});
await test('números: completo o sin código de país', async () => {
  assert.equal((await resolveTarget('+54 9 381 555-0000', deps)).jid, '5493815550000@s.whatsapp.net');
  assert.equal((await resolveTarget('3815550000', deps)).jid, '5493815550000@s.whatsapp.net');
  assert.match(resolveSummary(await resolveTarget('5491199999999', deps)), /no tiene WhatsApp/);
});
await test('"mí", "tú", "aquí" → tu propio chat; desconocido → error', async () => {
  for (const w of ['mí', 'mi', 'tú', 'aquí', 'a mí']) assert.equal(resolveSummary(await resolveTarget(w, deps)), 'yo', w);
  assert.match(resolveSummary(await resolveTarget('zzz', deps)), /No encontré/);
});

await test('flujo: "para juan" → elegir → los stickers van a ese chat, los avisos aquí', async () => {
  const outbox2 = [];
  const io2 = {
    sendText: async (jid, text) => outbox2.push({ type: 'text', jid, text }),
    sendSticker: async (jid) => outbox2.push({ type: 'sticker', jid }),
    sendSoundSticker: async (jid) => outbox2.push({ type: 'sound', jid })
  };
  const bot2 = new StickerBot({ config, io: io2, tmpDir: path.join(work, 'bot2'), log: silentLog, targets: { resolve: (t, p) => resolveTarget(t, deps, p) } });
  const ME = '999@s.whatsapp.net';
  const K = `${ME}|${ME}`;
  await bot2.onText(K, ME, 'para juan', { owner: true });
  assert.match(outbox2.at(-1).text, /Encontré varios chats/);
  await bot2.onText(K, ME, 'para 1', { owner: true });
  assert.match(outbox2.at(-1).text, /van a \*Juan Pérez/);

  // Una imagen sola (nada que preguntar) → directo al chat elegido
  await bot2.onMedia(K, ME, { type: 'image', mimetype: 'image/png' }, d => fs.copyFile(S('logo.png'), d), { owner: true });
  const deadline = Date.now() + 60_000;
  while (!outbox2.some(o => o.type === 'text' && o.text.startsWith('✅')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 200));
  const st = outbox2.find(o => o.type === 'sticker');
  assert.equal(st.jid, '5491111111111@s.whatsapp.net', 'el sticker debe ir a Juan');
  const done = outbox2.find(o => o.type === 'text' && o.text.startsWith('✅'));
  assert.equal(done.jid, ME, 'el aviso queda en tu chat');
  assert.match(done.text, /enviados a \*Juan Pérez/);

  // "destino" muestra a dónde van; "para mí" vuelve a tu chat
  await bot2.onText(K, ME, 'destino', { owner: true });
  assert.match(outbox2.at(-1).text, /van a \*Juan Pérez/);
  await bot2.onText(K, ME, 'para mí', { owner: true });
  assert.equal(bot2.destinationFor(K, true), null);

  // Junto con la respuesta: "todos para grupo familia"
  outbox2.length = 0;
  await bot2.onMedia(K, ME, { type: 'video', mimetype: 'video/mp4' }, d => fs.copyFile(S('mudo.mp4'), d), { owner: true });
  await bot2.onMedia(K, ME, { type: 'audio', mimetype: 'audio/ogg' }, d => fs.copyFile(S('nota.ogg'), d), { owner: true });
  const deadline2 = Date.now() + 60_000;
  while (!outbox2.some(o => o.text?.includes('¿Cuáles')) && Date.now() < deadline2) await new Promise(r => setTimeout(r, 200));
  assert.match(outbox2.find(o => o.text?.includes('¿Cuáles')).text, /Se mandan aquí/);
  await bot2.onText(K, ME, 'todos para grupo familia', { owner: true });
  const sound = outbox2.find(o => o.type === 'sound');
  assert.equal(sound.jid, '123-456@g.us', 'el sticker con audio debe ir al grupo');
});

await test('fuera de tu chat "Tú", "para …" es conversación normal: el bot no responde', async () => {
  const outbox3 = [];
  const bot3 = new StickerBot({ config, io: { sendText: async (j, t) => outbox3.push(t) }, tmpDir: path.join(work, 'bot3'), log: silentLog, targets: { resolve: (t, p) => resolveTarget(t, deps, p) } });
  assert.equal(await bot3.onText('x|x', 'x', 'para juan', { owner: false }), false);
  assert.equal(await bot3.onText('g|ana', 'g@g.us', 'para mí está bien', { owner: false, group: true }), false);
  assert.equal(outbox3.length, 0);
});

// ---------- 3a'. !config ----------
console.log('\n!config: que otros usen el bot');
const GROUP = '120-pedidos@g.us';
const configOut = [];
const salasStore = new Salas({ file: path.join(work, 'salas.json'), log: silentLog });
const configCmd = createConfigCommand({
  salas: salasStore,
  targets: { resolve: (t, p) => resolveTarget(t, deps, p) },
  describe: async jid => (jid === GROUP ? '👥 Pedidos' : jid),
  send: async (jid, text) => configOut.push({ jid, text }),
  log: silentLog
});
const lastConfig = () => configOut.at(-1).text;

await test('!config muestra el estado del chat', async () => {
  await configCmd(GROUP, '!config', { group: true });
  assert.match(lastConfig(), /\*Chat:\* 👥 Pedidos/);
  assert.match(lastConfig(), /apagado/);
});
await test('!config activar / quien / destino', async () => {
  await configCmd(GROUP, '!config activar', { group: true });
  assert.equal(salasStore.get(GROUP).activo, true);
  assert.equal(salasStore.get(GROUP).quien, 'todos');
  assert.match(lastConfig(), /activo — cualquiera/);

  await configCmd(GROUP, '!config destino grupo familia', { group: true });
  assert.equal(salasStore.get(GROUP).destino, '123-456@g.us');
  assert.match(lastConfig(), /van a:\* 👥 Familia/);

  await configCmd(GROUP, '!config quien yo', { group: true });
  assert.equal(salasStore.get(GROUP).quien, 'yo');
  await configCmd(GROUP, '!config quien todos', { group: true });
  assert.equal(salasStore.get(GROUP).quien, 'todos');
});
await test('!config destino con varios parecidos → elegir; en grupos no muestra números completos', async () => {
  await configCmd(GROUP, '!config destino juan', { group: true });
  assert.match(lastConfig(), /Encontré varios chats/);
  assert.doesNotMatch(lastConfig(), /\+5491111111111/);
  assert.match(lastConfig(), /…1111/);
  await configCmd(GROUP, '!config destino 1', { group: true });
  assert.equal(salasStore.get(GROUP).destino, '5491111111111@s.whatsapp.net');
  assert.doesNotMatch(lastConfig(), /\+5491111111111/);
  await configCmd(GROUP, '!config destino aquí', { group: true });
  assert.equal(salasStore.get(GROUP).destino, null);
  assert.match(lastConfig(), /van a:\* este mismo chat/);
});
await test('!config ver, desactivar, y "Tú" siempre activo', async () => {
  await configCmd(GROUP, '!config ver', { group: true });
  assert.match(lastConfig(), /👥 Pedidos — todos → el mismo chat/);
  await configCmd('yo@s.whatsapp.net', '!config activar', { self: true });
  assert.match(lastConfig(), /siempre está activo/);
  await configCmd('yo@s.whatsapp.net', '!config destino grupo familia', { self: true });
  assert.equal(salasStore.get('yo').destino, '123-456@g.us');
  await configCmd(GROUP, '!config desactivar', { group: true });
  assert.equal(salasStore.get(GROUP).activo, false);
  // se guarda en disco
  assert.equal(new Salas({ file: path.join(work, 'salas.json') }).get(GROUP).activo, false);
});

await test('en un grupo: lista por persona, charla normal ignorada, stickers al destino', async () => {
  const out = [];
  const ioG = {
    sendText: async (jid, text) => out.push({ type: 'text', jid, text }),
    sendSticker: async jid => out.push({ type: 'sticker', jid }),
    sendSoundSticker: async jid => out.push({ type: 'sound', jid })
  };
  const botG = new StickerBot({ config, io: ioG, tmpDir: path.join(work, 'botG'), log: silentLog, targets: null });
  const ctxAna = { group: true, who: 'Ana', route: { jid: '123-456@g.us', label: '👥 Familia' } };
  const KA = `${GROUP}|ana`;
  await botG.onMedia(KA, GROUP, { type: 'video', mimetype: 'video/mp4' }, d => fs.copyFile(S('clip.mp4'), d), ctxAna);
  const deadline = Date.now() + 60_000;
  while (!out.some(o => o.text?.includes('¿Cuáles')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 200));
  const list = out.find(o => o.text?.includes('¿Cuáles'));
  assert.equal(list.jid, GROUP);
  assert.match(list.text, /\*Ana\*, recibí 1 archivo/);
  assert.match(list.text, /se mandan a \*👥 Familia/);
  // Otra persona charla: no es para el bot
  assert.equal(await botG.onText(`${GROUP}|beto`, GROUP, 'todos', { group: true }), false);
  // Ana charla sin responder la lista: silencio
  assert.equal(await botG.onText(KA, GROUP, 'jaja que bueno', ctxAna), false);
  // Ana responde
  assert.equal(await botG.onText(KA, GROUP, 'todos', ctxAna), true);
  const sound = out.find(o => o.type === 'sound');
  assert.equal(sound.jid, '123-456@g.us');
  assert.ok(out.some(o => o.type === 'text' && o.jid === GROUP && /\*Ana\*, haciendo/.test(o.text)));
});

// ---------- 3c. TikTok ----------
console.log('\nStickers de TikTok');

await test('reconoce links de TikTok y saca el ID del video', async () => {
  assert.equal(findTikTokLink('mirá https://www.tiktok.com/@benimsus/video/7689106707879972118?is_from_webapp=1 jaja'),
    'https://www.tiktok.com/@benimsus/video/7689106707879972118?is_from_webapp=1');
  assert.equal(findTikTokLink('https://vm.tiktok.com/ZMabc123/'), 'https://vm.tiktok.com/ZMabc123/');
  assert.equal(findTikTokLink('hola, sin links'), null);
  assert.equal(await resolveVideoId('https://www.tiktok.com/@x/video/7689106707879972118'), '7689106707879972118');
  const fakeRedirect = async () => ({ url: 'https://www.tiktok.com/@x/video/7111111111111111111?lang=es', text: async () => '' });
  assert.equal(await resolveVideoId('https://vm.tiktok.com/ZMabc123/', { fetchImpl: fakeRedirect }), '7111111111111111111');
});

const stickerComment = (cid, id, likes, extra = {}) => ({
  cid, digg_count: likes, reply_comment_total: 0,
  cmt_sticker_struct: {
    id,
    animated_url: { high_resolution_url: { uri: `st/${id}`, url_list: [`https://p16-tiktok-dm-sticker-sign-sg.ibyteimg.com/st/${id}~tplv-x.awebp?x=1`] } },
    static_url: { high_resolution_url: { uri: `st/${id}`, url_list: [`https://p16-tiktok-dm-sticker-sign-sg.ibyteimg.com/st/${id}~tplv-s.awebp?x=1`] } }
  },
  ...extra
});
const imageComment = (cid, uri, likes) => ({
  cid, digg_count: likes, reply_comment_total: 0,
  image_list: [{ origin_url: { uri, url_list: [`https://p19-comment-sign-sg.tiktokcdn.com/${uri}~tplv-jj85`] } }]
});

await test('saca stickers e imágenes de los comentarios, sin repetidos y por likes', () => {
  const items = extractMedia([
    { cid: '1', text: 'sin nada', digg_count: 500 },
    stickerComment('2', 'A', 10),
    imageComment('3', 'img/jim', 29000),
    stickerComment('4', 'A', 5), // el mismo sticker usado otra vez
    stickerComment('5', 'B', 100)
  ]);
  assert.deepEqual(items.map(i => `${i.type}:${i.likes}`), ['imagen:29000', 'sticker:100', 'sticker:15']);
  assert.equal(items[2].uses, 2);
  assert.match(items[1].urls[0], /\/st\/B~tplv-x/);
});

await test('lee varias páginas de comentarios y sus respuestas', async () => {
  const calls = [];
  const fakeFetch = async url => {
    calls.push(url.replace(/^https:\/\/www\.tiktok\.com/, ''));
    let body;
    if (url.includes('/reply/')) body = { comments: [stickerComment('r1', 'R', 3)] };
    else if (url.includes('cursor=0')) body = { comments: [stickerComment('1', 'A', 1, { reply_comment_total: 4 })], has_more: 1, cursor: 50, total: 2 };
    else body = { comments: [imageComment('2', 'img/x', 2)], has_more: 0, cursor: 100, total: 2 };
    return { ok: true, json: async () => body };
  };
  const { comments } = await fetchComments('123', { fetchImpl: fakeFetch, delayMs: 0 });
  assert.equal(comments.length, 3);
  assert.equal(calls.filter(c => c.includes('/reply/')).length, 1);
  assert.deepEqual(extractMedia(comments).map(i => i.type).sort(), ['imagen', 'sticker', 'sticker']);
});

await test('encuentra URLs de stickers dentro de respuestas binarias del chat', () => {
  const binary = `\x12\x05hola\x1aZhttps://p16-tiktok-dm-sticker-sign-va.ibyteimg.com/tos-xx/abc123~tplv-obj.awebp?rk3s=1&x-expires=9\x00\x22https://p16-sign.tiktokcdn.com/avatar/zzz.jpeg\x00`;
  const urls = stickerUrlsIn(binary);
  assert.equal(urls.length, 1);
  assert.equal(stickerKey(urls[0]), 'tos-xx/abc123');
  assert.equal(stickerKey('https://p19-tiktok-dm-sticker-sign-sg.ibyteimg.com/tos-xx/abc123~tplv-other.awebp'), 'tos-xx/abc123');
});

ff('-i', S('anim.gif'), '-c:v', 'libwebp_anim', '-loop', '0', S('tiktok-sticker.webp'));

await test('flujo: link → tandas de stickers → "más"; los chats solo desde "Tú"', async () => {
  const out = [];
  const ioT = {
    sendText: async (jid, text) => out.push({ type: 'text', jid, text }),
    sendSticker: async (jid, webp, animated) => out.push({ type: 'sticker', jid, animated, info: webpInfo(webp) })
  };
  const localItems = [
    { key: 'a', type: 'sticker', urls: ['local:tiktok-sticker.webp'], likes: 9 },
    { key: 'b', type: 'imagen', urls: ['local:foto.jpg'], likes: 5 },
    { key: 'c', type: 'sticker', urls: ['local:tiktok-sticker.webp'], likes: 1 }
  ];
  const fakeTikTok = {
    findLink: findTikTokLink,
    collectFromLink: async () => ({ videoId: '1', total: 10, scanned: 10, items: localItems }),
    download: async (item, dest) => fs.copyFile(S(item.urls[0].slice(6)), dest),
    chats: {
      login: async () => 'ok',
      logout: async () => {},
      listChats: async () => ['Juan', 'Ana'],
      collectFromChat: async name => ({ chatName: name, items: [{ ...localItems[0], source: 'chat' }] })
    }
  };
  const botT = new StickerBot({ config: { ...config, tiktokMaximo: 2 }, io: ioT, tmpDir: path.join(work, 'botT'), log: silentLog, tiktok: fakeTikTok });
  const ME = '999@s.whatsapp.net';
  const K = `${ME}|${ME}`;

  assert.equal(await botT.onText(K, ME, 'https://www.tiktok.com/@x/video/7689106707879972118', { owner: true }), true);
  let stickers = out.filter(o => o.type === 'sticker');
  assert.equal(stickers.length, 2, 'primera tanda de 2');
  assert.equal(stickers[0].animated, true);
  assert.equal(stickers[0].info.animated, true);
  assert.equal(stickers[1].info.animated, false, 'la imagen sale como sticker estático');
  assert.match(out.find(o => o.text?.startsWith('🎟️')).text, /2 stickers y 1 imagen/);
  assert.match(out.at(-1).text, /Quedan 1: escribe \*más\*/);

  assert.equal(await botT.onText(K, ME, 'más', { owner: true }), true);
  stickers = out.filter(o => o.type === 'sticker');
  assert.equal(stickers.length, 3);
  assert.doesNotMatch(out.at(-1).text, /Quedan/);

  // En grupos, un link suelto es charla normal; con !tiktok sí.
  const G = '120-g@g.us';
  assert.equal(await botT.onText(`${G}|ana`, G, 'miren https://vm.tiktok.com/ZMabc/', { group: true }), false);
  assert.equal(await botT.onText(`${G}|ana`, G, '!tiktok https://vm.tiktok.com/ZMabc/', { group: true }), true);
  // Los chats privados de TikTok, solo desde "Tú".
  out.length = 0;
  await botT.onText(`${G}|ana`, G, '!tiktok chats', { group: true });
  assert.match(out.at(-1).text, /solo se pueden leer desde tu chat "Tú"/);
  await botT.onText(K, ME, '!tiktok login', { owner: true });
  assert.match(out.at(-1).text, /Sesión de TikTok lista/);
  await botT.onText(K, ME, '!tiktok chats', { owner: true });
  assert.match(out.at(-1).text, /• Juan\n• Ana/);
  out.length = 0;
  await botT.onText(K, ME, '!tiktokchat Juan', { owner: true });
  assert.ok(out.some(o => o.text?.includes('en tu chat con *Juan*')));
  assert.equal(out.filter(o => o.type === 'sticker').length, 1);
});

await test('vigilar un chat de TikTok: vigilar / estado / parar, y el sticker nuevo llega convertido', async () => {
  const out = [];
  const ioW = {
    sendText: async (jid, text) => out.push({ type: 'text', jid, text }),
    sendSticker: async (jid, webp, animated) => out.push({ type: 'sticker', jid, animated })
  };
  let watching = null;
  const chatsW = {
    startWatch: async name => { watching = { name, chatName: 'Juan Pérez', sent: 0, since: Date.now(), error: null }; return 'Juan Pérez'; },
    stopWatch: async () => { watching = null; },
    status: () => watching,
    watchedName: async () => watching?.name || null
  };
  const tk = {
    findLink: findTikTokLink,
    download: async (item, dest) => fs.writeFile(dest, item.buffer),
    chats: chatsW,
    watchDestination: () => ({ jid: 'dest@g.us', label: '👥 Stickers' })
  };
  const botW = new StickerBot({ config, io: ioW, tmpDir: path.join(work, 'botW'), log: silentLog, tiktok: tk });
  const ME = '999@s.whatsapp.net';
  const K = `${ME}|${ME}`;
  await botW.onText(K, ME, '!tiktok vigilar juan', { owner: true });
  assert.match(out.at(-1).text, /vigilando tu chat de TikTok con \*Juan Pérez\*/);
  assert.match(out.at(-1).text, /a \*👥 Stickers\*/);
  await botW.onText(K, ME, '!tiktok estado', { owner: true });
  assert.match(out.at(-1).text, /Vigilando tu chat de TikTok con \*Juan Pérez\*/);
  // Llega un sticker nuevo al chat vigilado
  await botW.sendTikTokSticker({ key: 'x', buffer: await fs.readFile(S('tiktok-sticker.webp')) }, 'dest@g.us');
  const st = out.find(o => o.type === 'sticker');
  assert.equal(st.jid, 'dest@g.us');
  assert.equal(st.animated, true);
  await botW.onText(K, ME, '!tiktok parar', { owner: true });
  assert.match(out.at(-1).text, /Dejé de vigilar/);
  await botW.onText(K, ME, '!tiktok estado', { owner: true });
  assert.match(out.at(-1).text, /No estoy vigilando/);
});

await test('!tiktok destino: grupo, varios parecidos, "aquí", y "vigilar X para Y"', async () => {
  const out = [];
  let destino = null;
  let watched = null;
  const chatsD = {
    setDestination: async d => { destino = d; },
    getDestination: async () => destino,
    startWatch: async name => { watched = name; return name; },
    stopWatch: async () => {},
    status: () => null,
    watchedName: async () => watched
  };
  const botD = new StickerBot({
    config, io: { sendText: async (j, t) => out.push(t) }, tmpDir: path.join(work, 'botD'), log: silentLog,
    targets: { resolve: (t, p) => resolveTarget(t, deps, p) },
    tiktok: { findLink: findTikTokLink, chats: chatsD, watchDestination: async () => destino || { jid: 'yo', label: null } }
  });
  const K = 'yo|yo';
  await botD.onText(K, 'yo', '!tiktok destino grupo familia', { owner: true });
  assert.equal(destino.jid, '123-456@g.us');
  assert.match(out.at(-1), /van a \*👥 Familia/);
  await botD.onText(K, 'yo', '!tiktok destino juan', { owner: true });
  assert.match(out.at(-1), /Encontré varios chats/);
  await botD.onText(K, 'yo', '!tiktok destino 2', { owner: true });
  assert.equal(destino.jid, '5492222222222@s.whatsapp.net');
  await botD.onText(K, 'yo', '!tiktok destino aquí', { owner: true });
  assert.equal(destino, null);
  await botD.onText(K, 'yo', '!tiktok vigilar Lucia para grupo futbol', { owner: true });
  assert.equal(watched, 'Lucia');
  assert.equal(destino.jid, '789@g.us');
  assert.match(out.at(-1), /vigilando tu chat de TikTok con \*Lucia\*.*\n.*a \*👥 Fútbol/);
});

await test('vigilancia: un sticker repetido cuenta como mensaje nuevo, y avisa de los "no disponibles"', async () => {
  const tc = new TikTokChats({ profileDir: path.join(work, 'tk'), debugDir: path.join(work, 'tkd'), stateFile: path.join(work, 'tk.json'), log: silentLog });
  let visible = [{ msgId: 'a', key: 'K1', url: 'https://x/K1', unavailable: false }];
  const fakePage = { isClosed: () => false, url: () => 'https://www.tiktok.com/messages', close: async () => {} };
  tc.openMessages = async () => fakePage;
  tc.openConversation = async () => 'Juan';
  tc.captureStickers = () => ({ bodies: new Map([['K1', Buffer.from('webp')]]), stop() {} });
  tc.visibleStickers = async () => visible;
  tc.close = async () => {};
  const got = [];
  const problems = [];
  tc.setHandlers({ onSticker: async s => got.push(s.key), onProblem: (kind, name, n) => problems.push(`${kind}:${n}`) });
  assert.equal(await tc.startWatch('juan'), 'Juan');
  // Llega otra vez el MISMO sticker (otro mensaje) y uno que la web no muestra.
  visible = [...visible, { msgId: 'b', key: 'K1', url: 'https://x/K1' }, { msgId: 'c', key: null, url: null, unavailable: true }];
  await new Promise(r => setTimeout(r, 3600));
  assert.deepEqual(got, ['K1'], 'el sticker repetido tiene que llegar');
  assert.deepEqual(problems, ['no-disponible:1']);
  // Nada nuevo: no se repite el envío.
  await new Promise(r => setTimeout(r, 3200));
  assert.equal(got.length, 1);
  await tc.stopWatch();

  // Mientras el bot no mira llega otro mensaje (de tu amigo, con otro sticker).
  visible = [...visible, { msgId: 'd', key: 'K2', url: 'https://x/K2' }];
  tc.captureStickers = () => ({ bodies: new Map([['K2', Buffer.from('webp2')]]), stop() {} });
  await tc.startWatch('Juan'); // mismo chat: recuerda lo visto y se pone al día
  await new Promise(r => setTimeout(r, 3600));
  assert.deepEqual(got, ['K1', 'K2'], 'lo que llegó mientras no miraba se manda al volver, sin repetir lo viejo');
  // Otro chat distinto: empieza de cero, sin mandar el historial.
  await tc.startWatch('Otro');
  await new Promise(r => setTimeout(r, 3400));
  assert.equal(got.length, 2);
  await tc.stopWatch();
});

console.log('\nTerminal');
await test('reconoce archivos arrastrados a la terminal (con y sin comillas)', () => {
  const existing = new Set(['C:\\Videos\\mi video.mp4', 'C:\\fotos\\gato.jpg', 'D:\\a b\\c d.png']);
  const exists = p => existing.has(p);
  assert.deepEqual(parseFilePaths('"C:\\Videos\\mi video.mp4" C:\\fotos\\gato.jpg', exists), ['C:\\Videos\\mi video.mp4', 'C:\\fotos\\gato.jpg']);
  assert.deepEqual(parseFilePaths("& 'C:\\fotos\\gato.jpg'", exists), ['C:\\fotos\\gato.jpg']);
  assert.deepEqual(parseFilePaths('D:\\a b\\c d.png', exists), ['D:\\a b\\c d.png']);
  assert.equal(parseFilePaths('todos menos 2', exists), null);
  assert.equal(parseFilePaths('!tiktok estado', exists), null);
});
await test('el texto de WhatsApp se ve con negrita en la terminal', () => {
  assert.equal(formatForTerminal('hola *Juan*, _ok_.'), 'hola \x1b[1mJuan\x1b[22m, \x1b[3mok\x1b[23m.');
});
await test('desde la terminal: archivo → lista → respuesta → sticker', async () => {
  const out = [];
  const ioT2 = {
    sendText: async (jid, text) => out.push({ type: 'text', jid, text }),
    sendSticker: async (jid, webp, animated) => out.push({ type: 'sticker', jid, animated }),
    sendSoundSticker: async (jid) => out.push({ type: 'sound', jid })
  };
  const botT2 = new StickerBot({ config, io: ioT2, tmpDir: path.join(work, 'botT2'), log: silentLog });
  const file = S('clip.mp4');
  await botT2.onMedia(TERMINAL_KEY, TERMINAL_JID, mediaFromPath(file), dest => fs.copyFile(file, dest), { owner: true });
  const deadline = Date.now() + 60_000;
  while (!out.some(o => o.text?.includes('¿Cuáles')) && Date.now() < deadline) await new Promise(r => setTimeout(r, 200));
  assert.match(out.find(o => o.text?.includes('¿Cuáles')).text, /Video «clip\.mp4»/);
  await botT2.onText(TERMINAL_KEY, TERMINAL_JID, 'todos', { owner: true });
  const sound = out.find(o => o.type === 'sound');
  assert.equal(sound.jid, TERMINAL_JID, 'el bot lo manda "a la terminal" y index.js lo redirige a tu WhatsApp');
});

// ---------- 3b. Sincronía audio / animación ----------
console.log('\nSincronía del audio con la animación');

// Momentos (s) en que la animación se pone blanca y en que suena un pitido.
function syncMarks(webp, ogg) {
  const frames = parseWebp(webp).filter(c => c.type === 'ANMF').map(c => c.data.readUIntLE(12, 3));
  const starts = [];
  let t = 0;
  for (const d of frames) { starts.push(t / 1000); t += d; }
  const webpPath = path.join(work, 'sync.webp');
  const oggPath = path.join(work, 'sync.ogg');
  return Promise.all([fs.writeFile(webpPath, webp), fs.writeFile(oggPath, ogg)]).then(() => {
    const raw = spawnSync('ffmpeg', ['-v', 'error', '-i', webpPath, '-fps_mode', 'passthrough', '-vf', 'scale=8:8,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 }).stdout;
    const mean = i => { let s = 0; for (let j = 0; j < 64; j++) s += raw[i * 64 + j]; return s / 64; };
    const flashes = [];
    for (let i = 0; i < raw.length / 64; i++) if (mean(i) > 100 && (i === 0 || mean(i - 1) <= 100)) flashes.push(starts[i]);
    const pcm = spawnSync('ffmpeg', ['-v', 'error', '-i', oggPath, '-f', 's16le', '-ac', '1', '-ar', '48000', '-'], { maxBuffer: 1 << 26 }).stdout;
    const beeps = [];
    let on = false;
    for (let i = 0; i + 240 <= pcm.length / 2; i += 240) {
      let peak = 0;
      for (let j = 0; j < 240; j++) peak = Math.max(peak, Math.abs(pcm.readInt16LE((i + j) * 2)));
      if (peak > 3000 && !on) { beeps.push(i / 48000); on = true; } else if (peak < 500) on = false;
    }
    return { flashes, beeps, animation: t / 1000, audio: pcm.length / 2 / 48000 };
  });
}

async function assertInSync(label, visualFile, audioFile, expectedSeconds) {
  const visual = { ...(await probe(visualFile)), path: visualFile };
  const audioSource = audioFile ? { ...(await probe(audioFile)), path: audioFile } : visual;
  const r = await makeSoundSticker({ visual, audioSource, dir: work, name: 'sync', mode: 'ajustar', maxSeconds: 10, meta: { packName: 'p', publisher: 'a' } });
  const m = await syncMarks(r.webp, r.ogg);
  assert.equal(r.seconds, expectedSeconds);
  assert.ok(Math.abs(m.animation - expectedSeconds) <= 0.005, `${label}: animación de ${m.animation} s`);
  assert.ok(Math.abs(m.audio - expectedSeconds) < 0.01, `${label}: audio de ${m.audio} s`);
  assert.ok(m.flashes.length >= 2 && m.flashes.length === m.beeps.length, `${label}: destellos ${m.flashes} / pitidos ${m.beeps}`);
  m.flashes.forEach((f, i) => assert.ok(Math.abs(f - m.beeps[i]) < 0.04, `${label}: destello ${f} s vs pitido ${m.beeps[i]} s`));
}

ff('-f', 'lavfi', '-i', "color=c=black:size=720x1280:rate=30:d=5.5,drawbox=c=white:t=fill:enable='between(t,1.0,1.1)+between(t,3.0,3.1)'",
  '-f', 'lavfi', '-i', "sine=f=1000:sample_rate=48000:d=5.5,volume='if(between(t,1.0,1.1)+between(t,3.0,3.1),1,0)':eval=frame",
  '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', S('sync.mp4'));
ff('-f', 'lavfi', '-i', "color=c=black:size=720x1280:rate=30:d=5.5,drawbox=c=white:t=fill:enable='between(t,1.0,1.1)+between(t,3.0,3.1)'",
  '-itsoffset', '0.3', '-f', 'lavfi', '-i', "sine=f=1000:sample_rate=48000:d=5.2,volume='if(between(t,0.7,0.8)+between(t,2.7,2.8),1,0)':eval=frame",
  '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', S('sync-offset.mp4'));
ff('-f', 'lavfi', '-i', "color=c=black:size=320x320:rate=10:d=2,drawbox=c=white:t=fill:enable='between(t,0.5,0.6)'", S('sync.gif'));
ff('-f', 'lavfi', '-i', "sine=f=1000:sample_rate=48000:d=6,volume='if(between(mod(t,2),0.5,0.6),1,0)':eval=frame", '-c:a', 'libmp3lame', S('sync-beeps.mp3'));

await test('video de 5,5 s con su audio → 5 s exactos, destellos y pitidos juntos', () => assertInSync('video', S('sync.mp4'), null, 5));
await test('video con el audio desplazado 0,3 s → se corrige el desfase', () => assertInSync('desplazado', S('sync-offset.mp4'), null, 5));
await test('GIF de 2 s + audio de 6 s → el GIF se repite al ritmo del audio', () => assertInSync('gif', S('sync.gif'), S('sync-beeps.mp3'), 6));

// ---------- 4. Protocolo ----------
console.log('\nCodificación del sticker con audio');

function readFields(buf) {
  const fields = [];
  let i = 0;
  const varint = () => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = buf[i++];
      result += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return result;
      shift += 7;
    }
  };
  while (i < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 2) {
      const len = varint();
      fields.push({ field, bytes: buf.subarray(i, i + len) });
      i += len;
    } else if (wire === 0) {
      fields.push({ field, value: varint() });
    } else if (wire === 1) { i += 8; } else if (wire === 5) { i += 4; } else throw new Error(`wire ${wire}`);
  }
  return fields;
}

installEncoderPatch();
const stickerMessage = proto.Message.StickerMessage.fromObject({
  url: 'https://mmg.whatsapp.net/x', mimetype: 'image/webp', fileSha256: Buffer.alloc(32, 1), fileEncSha256: Buffer.alloc(32, 2),
  mediaKey: Buffer.alloc(32, 3), fileLength: 1234, width: 512, height: 512, directPath: '/v/x', isAnimated: true
});
const audioMessage = proto.Message.AudioMessage.fromObject({
  url: 'https://mmg.whatsapp.net/y', mimetype: AUDIO_MIMETYPE, fileSha256: Buffer.alloc(32, 4), fileLength: 999, seconds: 6,
  mediaKey: Buffer.alloc(32, 5), fileEncSha256: Buffer.alloc(32, 6), directPath: '/v/y'
});
const message = proto.Message.fromObject({ stickerMessage, messageContextInfo: { messageSecret: Buffer.alloc(32, 7) } });
message[SOUND] = buildSoundStickerBytes(stickerMessage, audioMessage);

await test('mensaje: campo 134 presente, 26 retirado, 35 conservado', () => {
  const top = readFields(proto.Message.encode(message).finish());
  const numbers = top.map(f => f.field);
  assert.ok(numbers.includes(134));
  assert.ok(numbers.includes(35));
  assert.ok(!numbers.includes(26));
  const fp = readFields(top.find(f => f.field === 134).bytes);
  assert.equal(fp[0].field, 1);
  const inner = readFields(fp[0].bytes);
  assert.equal(inner[0].field, 26);
  const st = proto.Message.StickerMessage.decode(inner[0].bytes);
  assert.equal(st.isAnimated, true);
  assert.equal(st.width, 512);
  const audioField = readFields(inner[0].bytes).find(f => f.field === 26);
  const au = proto.Message.AudioMessage.decode(audioField.bytes);
  assert.equal(au.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(au.seconds, 6);
});
await test('encodeWAMessage de Baileys usa el parche', () => {
  const bytes = encodeWAMessage(message);
  assert.ok(bytes.indexOf(message[SOUND]) !== -1);
});
await test('copia para tus otros dispositivos (deviceSentMessage) también lleva el audio', () => {
  const dsm = { deviceSentMessage: { destinationJid: JID, message }, messageContextInfo: message.messageContextInfo };
  const bytes = Buffer.from(proto.Message.encode(dsm).finish());
  assert.ok(bytes.indexOf(message[SOUND]) !== -1);
});
await test('mensajes normales no cambian', () => {
  const plain = proto.Message.fromObject({ stickerMessage });
  const fields = readFields(proto.Message.encode(plain).finish()).map(f => f.field);
  assert.deepEqual(fields, [26]);
});
await test('sidecar coincide con el cifrado real de Baileys', async () => {
  const ogg = await fs.readFile(S('nota.ogg'));
  const enc = await encryptedStream(ogg, 'audio');
  const sidecar = await createStreamingSidecar(ogg, enc.mediaKey, enc.fileEncSha256);
  await fs.rm(enc.encFilePath, { force: true });
  assert.ok(sidecar, 'sidecar nulo');
  const encLen = Math.ceil((ogg.length + 1) / 16) * 16;
  assert.equal(sidecar.length, 10 * Math.ceil(encLen / 65536));
  assert.equal(await createStreamingSidecar(ogg, enc.mediaKey, Buffer.alloc(32)), null);
});

await fs.rm(work, { recursive: true, force: true });
console.log(`\n${passed} pruebas OK\n`);
process.exit(0);
