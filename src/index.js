// Punto de entrada: conecta con WhatsApp y pasa los mensajes al bot.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import makeWASocket, {
  areJidsSameUser,
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  jidDecode,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { StickerBot } from './bot.js';
import { loadConfig, ROOT } from './config.js';
import { Directory, resolveTarget } from './directory.js';
import { createConfigCommand, maskNumbers, Salas } from './admin.js';
import * as T from './texts.js';
import { checkFfmpeg } from './media.js';
import { installEncoderPatch, sendPlainSticker, sendSoundSticker } from './sound-sticker.js';
import { collectTikTokStickers, downloadMedia, findTikTokLink } from './tiktok.js';
import { TikTokChats } from './tiktok-chats.js';
import { startTerminal, TERMINAL_JID } from './terminal.js';

const AUTH_DIR = path.join(ROOT, 'auth');
const TMP_DIR = path.join(ROOT, 'tmp');

// Código de salida para errores en los que no sirve reiniciar solo
// (sesión cerrada, otro bot abierto, falta FFmpeg…). iniciar-bot.bat lo respeta.
const EXIT_NO_RESTART = 3;

// Todo lo que el bot informa también queda en datos/bot.log (se rota al pasar 5 MB).
const LOG_FILE = path.join(ROOT, 'datos', 'bot.log');
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
try {
  if (fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE.replace(/\.log$/, '.anterior.log'));
} catch {
  // todavía no hay registro
}
const logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
const time = () => new Date().toLocaleTimeString();
const stamp = () => new Date().toLocaleString();
const toText = a => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a));
const writeLog = (level, args) => logStream.write(`[${stamp()}] ${level} ${args.map(toText).join(' ')}\n`);
const log = {
  info: (...a) => { console.log(`[${time()}]`, ...a); writeLog('INFO ', a); },
  warn: (...a) => { console.warn(`[${time()}] ⚠️`, ...a); writeLog('AVISO', a); },
  error: (...a) => { console.error(`[${time()}] ❌`, ...a); writeLog('ERROR', a); }
};

process.on('unhandledRejection', err => log.error('Error no controlado:', err));
process.on('uncaughtException', err => {
  log.error('Error inesperado, el bot se cierra:', err);
  logStream.end(() => process.exit(1));
  setTimeout(() => process.exit(1), 1000).unref();
});

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const config = loadConfig();
const pairingArg = argValue('--codigo') ?? (process.argv.includes('--codigo') ? '' : undefined);
const pairingNumber = (pairingArg ?? config.numeroParaCodigo ?? '').replace(/\D/g, '');
if (pairingArg !== undefined && pairingNumber.length < 8) {
  log.error(`"${pairingArg}" no es un número válido. Pon tu número real con código de país y sin +, por ejemplo:\n   npm start -- --codigo 5493811234567`);
  process.exit(EXIT_NO_RESTART);
}
// Avisos y errores internos de la conexión (por ejemplo, mensajes que no se
// pudieron descifrar) van a datos/whatsapp.log, para poder diagnosticar.
const WA_LOG_FILE = path.join(ROOT, 'datos', 'whatsapp.log');
try {
  if (fs.statSync(WA_LOG_FILE).size > 5 * 1024 * 1024) fs.renameSync(WA_LOG_FILE, WA_LOG_FILE.replace(/\.log$/, '.anterior.log'));
} catch {
  // todavía no hay registro
}
const baileysLogger = pino(
  { level: config.debug ? 'debug' : 'warn', timestamp: pino.stdTimeFunctions.isoTime },
  pino.destination({ dest: WA_LOG_FILE, sync: false, mkdir: true })
);

// La librería de cifrado (libsignal) escribe en la consola cada vez que renueva
// una sesión, con claves incluidas. No le sirve al usuario: lo ocultamos siempre.
{
  const SIGNAL_NOISE = /^(Closing (open |stale open )?session|Removing old closed session|Session already (closed|open)|Decrypted message with closed session|Migrating session|Opening session|V1 session storage migration|Failed to decrypt message with any known session|Session error:)/;
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      if (typeof args[0] === 'string' && SIGNAL_NOISE.test(args[0])) {
        // Los fallos de descifrado sí importan: van al registro (solo el texto, sin claves).
        if (/^(Failed to decrypt|Session error)/.test(args[0])) writeLog('CIFRADO', [args[0].slice(0, 200)]);
        return;
      }
      original(...args);
    };
  }
}

// Solo un bot por sesión: si se abren dos con la misma carpeta "auth",
// WhatsApp los desconecta a ambos una y otra vez (error 440).
const LOCK_FILE = path.join(AUTH_DIR, 'bot.lock');
function acquireLock() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  try {
    const pid = Number.parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10);
    if (pid && pid !== process.pid) {
      process.kill(pid, 0); // lanza error si ese proceso ya no existe
      log.error(`Ya hay otro bot abierto con esta sesión (proceso ${pid}). Ciérralo (Ctrl+C en su ventana) antes de abrir otro.\n   Si estás seguro de que no hay ninguno abierto, borra el archivo auth/bot.lock.`);
      process.exit(EXIT_NO_RESTART);
    }
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ESRCH') throw err;
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  const release = () => {
    try {
      if (fs.readFileSync(LOCK_FILE, 'utf8') === String(process.pid)) fs.unlinkSync(LOCK_FILE);
    } catch {
      // nada que limpiar
    }
  };
  process.on('exit', release);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(0));
  }
}

// Mensajes enviados por el bot: para no procesarlos como entrada (en el chat
// contigo mismo también llegan como "fromMe") y para reenviarlos si un
// dispositivo pide reintento.
const sent = new Map();
function remember(msg) {
  if (!msg?.key?.id) return;
  sent.set(msg.key.id, msg.message);
  if (sent.size > 500) sent.delete(sent.keys().next().value);
}

let sock = null;
let connectionOpen = false;
let openWaiters = [];

function waitForOpen(ms = 60_000) {
  if (connectionOpen) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sin conexión con WhatsApp')), ms);
    openWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Si la conexión se corta justo al enviar, espera a que vuelva y reintenta.
async function withConnection(fn) {
  for (let attempt = 1; ; attempt += 1) {
    await waitForOpen();
    try {
      return await fn();
    } catch (err) {
      const closed = /Connection (Closed|Terminated|Lost)|not open|Timed Out/i.test(err?.message || '')
        || [408, 428, 440, 503].includes(err?.output?.statusCode);
      if (!closed || attempt >= 3) throw err;
      log.warn('Se cortó la conexión al enviar, reintento…');
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

// La terminal no puede mostrar stickers: los que se piden desde ahí llegan a tu "Tú".
let terminal = null;
function realJid(jid, what) {
  if (jid !== TERMINAL_JID) return jid;
  const me = jidDecode(sock?.user?.id)?.user;
  terminal?.print(`📤 ${what} enviado a tu WhatsApp (chat "Tú").`);
  return `${me}@s.whatsapp.net`;
}

const io = {
  sendText: (jid, text) => {
    if (jid === TERMINAL_JID) {
      if (terminal) terminal.print(text);
      else console.log(text);
      return Promise.resolve();
    }
    return withConnection(async () => remember(await sock.sendMessage(jid, { text })));
  },
  sendSticker: (jid, webp, animated) => withConnection(async () => remember(await sendPlainSticker(sock, realJid(jid, 'Sticker'), webp, { animated }))),
  sendSoundSticker: (jid, webp, ogg, seconds) => withConnection(async () => remember(await sendSoundSticker(sock, realJid(jid, 'Sticker con audio'), webp, ogg, { seconds, logger: baileysLogger })))
};

// Directorio de chats para "para Juan" / "para grupo Familia" / "para 549…".
const directory = new Directory({ file: path.join(ROOT, 'datos', 'contactos.json'), log });
let groupsCache = { at: 0, data: {} };

async function getGroups() {
  if (Date.now() - groupsCache.at < 5 * 60_000) return groupsCache.data;
  await waitForOpen(15_000);
  const data = await sock.groupFetchAllParticipating();
  groupsCache = { at: Date.now(), data };
  return data;
}

async function lookupNumber(number) {
  await waitForOpen(15_000);
  const [result] = (await sock.onWhatsApp(number)) || [];
  return result?.exists ? result.jid : null;
}

const targets = {
  resolve: (text, pendingOptions) => resolveTarget(text, {
    directory,
    getGroups,
    lookupNumber,
    ownNumber: jidDecode(sock?.user?.id)?.user
  }, pendingOptions)
};

// La agenda (nombres de tus contactos) se descarga una sola vez.
async function syncAddressBook() {
  if (directory.addressBookSynced) return;
  try {
    const before = directory.size;
    await sock.resyncAppState(['critical_unblock_low'], true);
    // Los contactos llegan un instante después de terminar la descarga.
    await new Promise(r => setTimeout(r, 4000));
    if (directory.size > before) {
      directory.addressBookSynced = true;
      directory.saveNow();
      log.info(`📇 Agenda cargada: ${directory.size} contactos.`);
    } else {
      log.warn('La agenda llegó vacía; lo intento otra vez la próxima vez que se conecte. Mientras, puedes elegir chats por número o grupo.');
    }
  } catch (err) {
    log.warn('No pude cargar la agenda de contactos:', err.message, '— igual puedes elegir chats por número o grupo.');
  }
}

// TikTok: stickers de los comentarios de un video (por link) y de tus chats
// (con una ventana de Edge donde inicias sesión tú).
const tiktokChats = new TikTokChats({
  profileDir: path.join(ROOT, 'datos', 'tiktok-navegador'),
  debugDir: path.join(ROOT, 'datos', 'tiktok-debug'),
  stateFile: path.join(ROOT, 'datos', 'tiktok.json'),
  log
});

function selfJid() {
  const me = jidDecode(sock?.user?.id)?.user;
  return me ? `${me}@s.whatsapp.net` : null;
}

// Los stickers del chat de TikTok vigilado van a su destino propio
// (!tiktok destino), si no al destino fijo de tu chat "Tú" (!config destino en
// "Tú") y, si tampoco hay, a "Tú".
async function tiktokWatchDestination() {
  const own = await tiktokChats.getDestination().catch(() => null);
  if (own?.jid) return own;
  const route = salas.get('yo');
  if (route?.destino) return { jid: route.destino, label: route.destinoNombre || 'otro chat' };
  return { jid: selfJid(), label: null };
}

const tiktok = {
  findLink: findTikTokLink,
  collectFromLink: link => collectTikTokStickers(link),
  download: (item, dest) => (item.source === 'chat' ? tiktokChats.download(item, dest) : downloadMedia(item, dest)),
  chats: tiktokChats,
  watchDestination: tiktokWatchDestination
};
// Si el bot se cierra, se cierra también el Edge oculto que abrió.
process.on('exit', () => { tiktokChats.proc?.kill(); });

const bot = new StickerBot({ config, io, tmpDir: TMP_DIR, log, targets, tiktok });

tiktokChats.setHandlers({
  onSticker: async item => bot.sendTikTokSticker(item, (await tiktokWatchDestination()).jid),
  onProblem: (kind, msg, count) => {
    const jid = selfJid();
    if (!jid) return;
    const text = kind === 'login' ? T.tiktokWatchLoginProblem
      : kind === 'no-disponible' ? T.tiktokUnavailable(msg, count)
        : T.tiktokWatchError(msg);
    io.sendText(jid, text).catch(() => {});
  }
});

// Al arrancar, retoma la vigilancia del chat de TikTok si había una.
let tiktokWatchResumed = false;
async function resumeTikTokWatch() {
  if (tiktokWatchResumed) return;
  tiktokWatchResumed = true;
  const name = await tiktokChats.watchedName();
  // Si ya la retomaste a mano (por ejemplo con !tiktok vigilar), no se arranca otra vez.
  if (!name || tiktokChats.status()) return;
  try {
    const chatName = await tiktokChats.startWatch(name);
    log.info(`👀 Vigilando el chat de TikTok "${chatName}" (en segundo plano).`);
  } catch (err) {
    log.warn('No pude retomar la vigilancia del chat de TikTok:', err.message);
    const jid = selfJid();
    if (jid) io.sendText(jid, err.code === 'NO_LOGIN' ? T.tiktokWatchLoginProblem : T.tiktokWatchError(err.message)).catch(() => {});
  }
}

// Configuración por chat (!config): en qué chats responde, quién lo usa y a dónde van los stickers.
const salas = new Salas({ file: path.join(ROOT, 'datos', 'salas.json'), log });

async function describeChat(jid) {
  if (isJidGroup(jid)) {
    try {
      const groups = await getGroups();
      if (groups[jid]?.subject) return `👥 ${groups[jid].subject}`;
    } catch {
      // sin datos del grupo
    }
    return '👥 Grupo';
  }
  return directory.labelFor(jid);
}

const configCommand = createConfigCommand({ salas, targets, describe: describeChat, send: io.sendText, log });

function describeIncoming(msg) {
  const content = normalizeMessageContent(msg.message);
  if (!content) return null;
  const text = content.conversation || content.extendedTextMessage?.text;
  if (text) return { text };
  if (content.imageMessage) {
    const m = content.imageMessage;
    return { media: { type: 'image', mimetype: m.mimetype, fileLength: m.fileLength } };
  }
  if (content.videoMessage || content.ptvMessage) {
    const m = content.videoMessage || content.ptvMessage;
    return { media: { type: m.gifPlayback ? 'gif' : 'video', mimetype: m.mimetype, fileLength: m.fileLength, gifPlayback: m.gifPlayback } };
  }
  if (content.audioMessage) {
    const m = content.audioMessage;
    return { media: { type: 'audio', mimetype: m.mimetype, fileLength: m.fileLength } };
  }
  if (content.documentMessage) {
    const m = content.documentMessage;
    return { media: { type: 'document', mimetype: m.mimetype, fileLength: m.fileLength, fileName: m.fileName || m.title } };
  }
  return null;
}

function isSelfChat(jid) {
  const me = sock?.user;
  if (!me) return false;
  return areJidsSameUser(jid, me.id) || Boolean(me.lid && areJidsSameUser(jid, me.lid));
}

function isAllowed(key) {
  if (!config.numerosPermitidos.length) return true;
  const candidates = [key.remoteJid, key.remoteJidAlt, key.participant, key.participantAlt]
    .filter(Boolean)
    .map(j => jidDecode(j)?.user)
    .filter(Boolean);
  return candidates.some(u => config.numerosPermitidos.includes(u));
}

/**
 * Deja rastro en datos/bot.log de lo que llega a tu chat "Tú", a los chats
 * activados con !config y de cualquier !config tuyo: tipo de mensaje y si se
 * pudo leer. Sirve para saber por qué el bot no respondió.
 */
function traceIncoming(msg, type) {
  try {
    const jid = msg.key?.remoteJid;
    if (!jid) return;
    const self = isSelfChat(jid);
    const sala = salas.get(jid);
    const content = normalizeMessageContent(msg.message);
    const text = content?.conversation || content?.extendedTextMessage?.text || '';
    const isConfig = Boolean(msg.key.fromMe && /^!config\b/i.test(text.trim()));
    if (!self && !sala?.activo && !isConfig) return;
    const where = self ? 'Tú' : sala?.nombre || jid.split('@')[1];
    const server = jid.split('@')[1];
    if (!msg.message) {
      const reason = msg.messageStubParameters?.[0] || `sin contenido (tipo ${msg.messageStubType ?? '?'})`;
      log.warn(`Llegó un mensaje a ${where} que no pude leer: ${reason}. Si se repite, mira la sección "El bot no responde" del README.`);
      return;
    }
    const kinds = Object.keys(content || {}).filter(k => k !== 'messageContextInfo').join(',') || 'vacío';
    writeLog('TRAZA', [`${type} · ${where} (${server}) · ${msg.key.fromMe ? 'tuyo' : 'de otra persona'} · ${kinds}${isConfig ? ' · !config' : ''}`]);
  } catch (err) {
    writeLog('TRAZA', [`no pude registrar un mensaje: ${err.message}`]);
  }
}

async function handleMessage(msg) {
  const { key } = msg;
  if (!msg.message || !key?.remoteJid || !key.id) return;
  if (sent.has(key.id)) return;
  const jid = key.remoteJid;
  if (isJidBroadcast(jid) || isJidNewsletter(jid)) return;

  const self = isSelfChat(jid);
  const group = isJidGroup(jid);
  if (!key.fromMe && msg.pushName) {
    // Recordamos el nombre de quien te escribe, para poder elegirlo como destino.
    for (const who of [key.participant, key.participantAlt, group ? null : jid, key.remoteJidAlt]) {
      directory.notePushName(who, msg.pushName);
    }
  }
  const incoming = describeIncoming(msg);
  if (!incoming) return;

  // !config: solo tú (mensajes de tu propia cuenta), en cualquier chat.
  if (key.fromMe && incoming.text && /^!config\b/i.test(incoming.text.trim())) {
    log.info(`⚙️ ${incoming.text.trim().slice(0, 60)}`);
    await configCommand(jid, incoming.text, { self, group });
    return;
  }

  // ¿El bot responde en este chat?
  const sala = self ? null : salas.get(jid);
  let allowed;
  if (self) allowed = true; // tu chat "Tú"
  else if (sala?.activo) allowed = key.fromMe || sala.quien !== 'yo'; // activado con !config
  else allowed = !key.fromMe && config.modo === 'publico' && (!group || config.permitirGrupos) && isAllowed(key);
  if (!allowed) return;

  const sender = key.fromMe ? 'yo' : group ? key.participant || key.participantAlt || 'desconocido' : jid;
  const chatKey = `${jid}|${sender}`;
  const who = key.fromMe ? (sock.user?.name || 'Tú') : msg.pushName || null;
  const whoLog = self ? 'ti' : `${who || jidDecode(sender)?.user || 'alguien'}${group ? ` en ${(await describeChat(jid)).replace(/^👥 /, '')}` : ''}`;

  // A dónde van los stickers según !config (en "Tú", "para Juan" lo cambia por un rato).
  const routeCfg = self ? salas.get('yo') : sala;
  const route = routeCfg?.destino && routeCfg.destino !== jid
    ? { jid: routeCfg.destino, label: group ? maskNumbers(routeCfg.destinoNombre) : routeCfg.destinoNombre }
    : null;
  // Solo desde tu chat "Tú" se puede usar "para Juan".
  const ctx = { owner: self, group, who, route };

  if (incoming.text) {
    const used = await bot.onText(chatKey, jid, incoming.text, ctx);
    if (used) log.info(`Respuesta de ${whoLog}: "${incoming.text.slice(0, 40)}"`);
    return;
  }
  log.info(`Archivo recibido (${incoming.media.type}) de ${whoLog}`);
  await bot.onMedia(chatKey, jid, incoming.media, async dest => {
    const stream = await downloadMediaMessage(msg, 'stream', {}, {
      logger: baileysLogger,
      reuploadRequest: sock.updateMediaMessage
    });
    await pipeline(stream, fs.createWriteStream(dest));
  }, ctx);
}

let pairingRequested = false;
let printedQrHelp = false;
let printedModeHelp = false;
let failedReconnects = 0;

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    version = undefined;
  }

  sock = makeWASocket({
    version,
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
    logger: baileysLogger,
    browser: Browsers.windows('Chrome'),
    markOnlineOnConnect: false,
    // No pedimos el historial completo, pero sí la sincronización básica: sin ella
    // la librería no conoce los identificadores (LID) de tus dispositivos y no
    // puede descifrar lo que mandas desde WhatsApp para PC ("No session found").
    syncFullHistory: false,
    generateHighQualityLinkPreview: false,
    getMessage: async k => sent.get(k.id)
  });

  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('contacts.upsert', list => directory.upsertContacts(list));
  sock.ev.on('contacts.update', list => directory.upsertContacts(list));
  sock.ev.on('messaging-history.set', ({ contacts }) => directory.upsertContacts(contacts));
  sock.ev.on('groups.update', () => { groupsCache.at = 0; });
  sock.ev.on('groups.upsert', () => { groupsCache.at = 0; });

  sock.ev.on('connection.update', async update => {
    const { connection, lastDisconnect, qr } = update;
    if (qr && !state.creds.registered) {
      if (pairingNumber) {
        if (!pairingRequested) {
          pairingRequested = true;
          try {
            const code = await sock.requestPairingCode(pairingNumber);
            const pretty = code?.match(/.{1,4}/g)?.join('-') || code;
            log.info(`\n\n  🔑 Código de vinculación: ${pretty}\n\n  En el teléfono: WhatsApp → Dispositivos vinculados → Vincular dispositivo → "Vincular con número de teléfono" y escribe el código.\n`);
          } catch (err) {
            pairingRequested = false;
            log.error('No pude pedir el código de vinculación:', err.message);
          }
        }
      } else {
        if (!printedQrHelp) {
          printedQrHelp = true;
          log.info('Escanea este QR desde WhatsApp → Dispositivos vinculados → Vincular dispositivo:');
        }
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') {
      connectionOpen = true;
      failedReconnects = 0;
      setTimeout(() => syncAddressBook(), 3000).unref?.();
      setTimeout(() => resumeTikTokWatch().catch(() => {}), 8000).unref?.();
      openWaiters.splice(0).forEach(resolve => resolve());
      const me = jidDecode(sock.user?.id)?.user;
      log.info(`✅ Conectado como +${me}.`);
      if (!printedModeHelp) {
        printedModeHelp = true;
        if (config.modo === 'personal') {
          log.info('Modo personal: escríbete a ti mismo (chat "Tú" / "Mensaje a ti mismo") y mándate las imágenes o videos.');
        } else {
          log.info(`Modo público: responde a ${config.numerosPermitidos.length ? config.numerosPermitidos.join(', ') : 'cualquiera que le escriba por privado'}.`);
        }
        writeLog('TRAZA', [`Tu chat "Tú" se reconoce por número${sock.user?.lid ? ' y por LID' : ' (sin LID conocido)'}.`]);
        // Aviso en tu chat "Tú" cada vez que el bot arranca, así sabes que está vivo.
        const selfJid = `${me}@s.whatsapp.net`;
        setTimeout(() => {
          io.sendText(selfJid, T.botOnline(salas.active().length)).catch(err => log.warn('No pude avisar que el bot arrancó:', err.message));
        }, 2000).unref?.();
      }
    }
    if (connection === 'close') {
      connectionOpen = false;
      const status = lastDisconnect?.error?.output?.statusCode;
      if (status === DisconnectReason.loggedOut) {
        log.error('WhatsApp cerró la sesión. Borra la carpeta "auth" y vuelve a abrir el bot para vincularlo de nuevo.');
        process.exit(EXIT_NO_RESTART);
      }
      if (status === DisconnectReason.connectionReplaced) {
        log.error('Se abrió otra conexión con esta misma sesión (otra ventana con el bot, u otra PC con la carpeta "auth"). Cierro esta para que no se peleen. Deja abierto un solo bot.');
        process.exit(EXIT_NO_RESTART);
      }
      if (status === DisconnectReason.restartRequired) {
        setImmediate(() => connect().catch(err => log.error('Error al reconectar:', err.message)));
        return;
      }
      failedReconnects += 1;
      const delay = Math.min(30_000, 2000 * 2 ** Math.min(failedReconnects - 1, 4));
      if (status === DisconnectReason.timedOut && !state.creds.registered) {
        log.warn('El QR caducó sin escanearse, genero uno nuevo…');
      } else {
        log.warn(`Conexión cerrada (${status ?? 'sin código'}), reconecto en ${Math.round(delay / 1000)} s…`);
      }
      setTimeout(() => connect().catch(err => log.error('Error al reconectar:', err.message)), delay);
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type }) => {
    for (const msg of messages) {
      traceIncoming(msg, type);
      if (type !== 'notify') continue;
      handleMessage(msg).catch(err => log.error('Error procesando un mensaje:', err.message));
    }
  });
}

async function main() {
  try {
    await checkFfmpeg();
  } catch (err) {
    log.error(err.message);
    process.exit(EXIT_NO_RESTART);
  }
  acquireLock();
  installEncoderPatch();
  await fsp.rm(TMP_DIR, { recursive: true, force: true });
  await fsp.mkdir(TMP_DIR, { recursive: true });
  log.info('Iniciando bot de stickers con audio…');
  await connect();
  // La ventana del bot también sirve para usarlo: comandos y archivos arrastrados.
  terminal = startTerminal({
    bot,
    configCommand,
    log,
    ctx: () => {
      const route = salas.get('yo');
      return { route: route?.destino ? { jid: route.destino, label: route.destinoNombre } : null };
    },
    onQuit: () => process.exit(0)
  });
  terminal?.start();
}

main().catch(err => {
  log.error(err.stack || err.message);
  process.exit(1);
});
