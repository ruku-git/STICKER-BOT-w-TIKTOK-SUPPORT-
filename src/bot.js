// Lógica del bot: junta los archivos de cada chat en un lote, los identifica,
// pregunta cuáles llevan audio y luego hace y envía los stickers.
//
// No depende de WhatsApp directamente: recibe un objeto `io` con las
// operaciones de envío/descarga, así se puede probar sin conexión.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { imageToStaticSticker, makeSoundSticker, probe, videoToAnimatedSticker } from './media.js';
import { hasAudioChoice, isCancel, isGo, isHelp, isList, parseSelection } from './selection.js';
import * as T from './texts.js';

function createLimiter(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => {
      active -= 1;
      next();
    });
  };
  return fn => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

const EXT_BY_MIME = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/3gpp': '3gp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/webm': 'webm', 'audio/amr': 'amr', 'audio/flac': 'flac'
};

function extensionFor(media) {
  const fromName = media.fileName?.match(/\.([a-z0-9]{2,5})$/i)?.[1];
  if (fromName) return fromName.toLowerCase();
  const mime = (media.mimetype || '').split(';')[0].trim().toLowerCase();
  if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  return { image: 'jpg', video: 'mp4', gif: 'mp4', audio: 'ogg' }[media.type] || 'bin';
}

const TARGET_IDLE_MS = 30 * 60_000;
const IMPORT_IDLE_MS = 30 * 60_000;
const MORE_RE = /^(m[aá]s|mas stickers|m[aá]s stickers|siguientes|otros)\s*!?$/i;

// "todos para Juan", "para el grupo Familia", "mandalos a 5493811234567"
const TARGET_RE = /^(.*?)(?:^|\s)(?:para|pa|enviar(?:los)?\s+a|env[ií]a(?:los|melos)?\s+a|mandar(?:los)?\s+a|m[aá]nda(?:los|melos)?\s+a)\s+(.+)$/i;
const WHERE_RE = /^(destino|a\s*d[oó]nde|d[oó]nde|a\s+qu[eé]\s+chat)\??$/i;

export class StickerBot {
  /**
   * @param {object} opts
   * @param {object} opts.config  configuración (ver config.js)
   * @param {object} opts.io      { sendText, sendSticker, sendSoundSticker }
   * @param {string} opts.tmpDir  carpeta temporal
   * @param {object} [opts.log]   { info, warn, error }
   * @param {object} [opts.targets] { resolve(text, pendingOptions) } para mandar los stickers a otro chat
   */
  constructor({ config, io, tmpDir, log = console, targets = null, tiktok = null }) {
    this.config = config;
    this.io = io;
    this.tmpDir = tmpDir;
    this.log = log;
    this.targets = targets;
    // { findLink, collectFromLink, download, chats?: { login, logout, listChats, collectFromChat } }
    this.tiktok = tiktok;
    // Stickers importados que quedan por mandar (se piden con "más").
    this.imports = new Map();
    this.importing = new Set();
    this.batches = new Map();
    this.busy = new Set();
    this.limit = createLimiter(2);
    this.meta = { packName: config.paquete, publisher: config.autor, emojis: ['🔊'] };
    // Chat elegido para los stickers (por chat de control). Se mantiene hasta
    // que lo cambies o pasen TARGET_IDLE_MS sin actividad.
    this.chosenTargets = new Map();
    this.pendingChoices = new Map();
    // Destino fijo de cada chat según !config (lo pasa index.js en cada mensaje).
    this.routes = new Map();
  }

  /** Lo elegido con "para …" (o null). "para mí" queda guardado como { jid: null }. */
  currentTarget(chatKey) {
    const t = this.chosenTargets.get(chatKey);
    if (!t) return null;
    if (Date.now() - t.at > TARGET_IDLE_MS) {
      this.chosenTargets.delete(chatKey);
      return null;
    }
    t.at = Date.now();
    return t;
  }

  /** A dónde van los stickers: lo elegido con "para …" manda sobre !config. null = el mismo chat. */
  destinationFor(chatKey, owner) {
    if (this.canChooseTarget(owner)) {
      const chosen = this.currentTarget(chatKey);
      if (chosen) return chosen.jid ? chosen : null;
    }
    return this.routes.get(chatKey) || null;
  }

  rememberRoute(chatKey, ctx) {
    if (ctx && 'route' in ctx) {
      if (ctx.route) this.routes.set(chatKey, ctx.route);
      else this.routes.delete(chatKey);
    }
  }

  /**
   * Síncrono a propósito: si llegan varios archivos a la vez, todos deben
   * caer en el mismo lote.
   * ctx: { owner, group, who, route }
   *   owner: es tu chat "Tú" (puede usar "para Juan")
   *   group: es un grupo (respuestas más discretas)
   *   who:   nombre de quien manda los archivos (para los grupos)
   *   route: { jid, label } chat al que van los stickers según !config
   */
  createBatch(chatKey, jid, ctx = {}) {
    const dir = path.join(this.tmpDir, `${Date.now()}-${randomBytes(4).toString('hex')}`);
    const batch = {
      chatKey, jid, dir, items: [], pending: 0, state: 'collecting', debounce: null, expire: null, lastListed: 0,
      owner: Boolean(ctx.owner), group: Boolean(ctx.group), who: ctx.who || null
    };
    this.batches.set(chatKey, batch);
    return batch;
  }

  async discard(batch) {
    clearTimeout(batch.debounce);
    clearTimeout(batch.expire);
    if (this.batches.get(batch.chatKey) === batch) this.batches.delete(batch.chatKey);
    await fs.rm(batch.dir, { recursive: true, force: true }).catch(() => {});
  }

  armExpire(batch) {
    clearTimeout(batch.expire);
    batch.expire = setTimeout(async () => {
      if (batch.state === 'processing') return;
      await this.discard(batch);
      // En grupos se descarta en silencio, para no llenar el chat de avisos.
      if (!batch.group) await this.safeSend(batch.jid, T.expired(this.config.minutosParaExpirar));
    }, this.config.minutosParaExpirar * 60_000);
    batch.expire.unref?.();
  }

  armDebounce(batch) {
    clearTimeout(batch.debounce);
    batch.debounce = setTimeout(() => {
      batch.debounce = null;
      this.present(batch).catch(err => this.log.error('Error mostrando la lista:', err));
    }, this.config.esperaSegundos * 1000);
  }

  async safeSend(jid, text) {
    try {
      await this.io.sendText(jid, text);
    } catch (err) {
      this.log.error('No pude enviar un mensaje:', err.message);
    }
  }

  /**
   * Llega un archivo.
   * media: { type: 'image'|'video'|'gif'|'audio'|'document', mimetype, fileName, fileLength, gifPlayback }
   * download: async (destPath) => void
   */
  async onMedia(chatKey, jid, media, download, ctx = {}) {
    if (this.busy.has(chatKey) && !this.batches.has(chatKey)) {
      await this.safeSend(jid, T.busy);
    }
    this.rememberRoute(chatKey, ctx);
    const batch = this.batches.get(chatKey) || this.createBatch(chatKey, jid, ctx);
    const item = {
      n: 0,
      status: 'pending',
      kind: null,
      hasAudio: false,
      duration: 0,
      fileName: media.type === 'document' ? media.fileName : undefined,
      path: null,
      error: null,
      reported: false
    };
    batch.items.push(item);
    batch.pending += 1;
    this.armDebounce(batch);
    this.armExpire(batch);

    try {
      const maxBytes = this.config.maxMBPorArchivo * 1024 * 1024;
      if (media.fileLength && Number(media.fileLength) > maxBytes) {
        throw new Error(`pesa más de ${this.config.maxMBPorArchivo} MB`);
      }
      if (media.type === 'document' && !/^(image|video|audio)\//i.test(media.mimetype || '')) {
        throw new Error('no es imagen, video ni audio');
      }
      await fs.mkdir(batch.dir, { recursive: true });
      const file = path.join(batch.dir, `in-${batch.items.length}-${randomBytes(3).toString('hex')}.${extensionFor(media)}`);
      await download(file);
      const info = await probe(file, { gifHint: Boolean(media.gifPlayback) });
      if (!info) throw new Error('no reconocí el formato');
      Object.assign(item, info, { path: file, status: 'ready' });
      this.log.info(`Archivo identificado: ${info.kind}${info.hasAudio ? ' con audio' : ''}${info.duration ? ` (${info.duration.toFixed(1)} s)` : ''}`);
    } catch (err) {
      item.status = 'failed';
      item.error = err.message;
      this.log.warn('Archivo no utilizable:', err.message);
    } finally {
      batch.pending -= 1;
    }
    if (batch.pending === 0 && !batch.debounce && batch.state !== 'processing') {
      await this.present(batch);
    }
  }

  numberItems(batch) {
    const ready = batch.items.filter(i => i.status === 'ready');
    ready.forEach((it, idx) => { it.n = idx + 1; });
    return ready;
  }

  async present(batch) {
    if (batch.state === 'processing' || batch.pending > 0 || this.batches.get(batch.chatKey) !== batch) return;
    const ready = this.numberItems(batch);
    const failed = batch.items.filter(i => i.status === 'failed' && !i.reported);
    failed.forEach(f => { f.reported = true; });
    const visuals = ready.filter(i => i.kind !== 'audio');

    if (!ready.length) {
      await this.discard(batch);
      await this.safeSend(batch.jid, T.nothingUsableMessage(failed));
      return;
    }
    if (!visuals.length) {
      batch.state = 'awaiting';
      await this.safeSend(batch.jid, T.onlyAudiosMessage(ready, failed));
      return;
    }
    if (!hasAudioChoice(ready)) {
      // Nada puede llevar audio: no hay nada que preguntar.
      if (failed.length) await this.safeSend(batch.jid, T.failedNotice(failed));
      await this.process(batch, visuals.map(item => ({ item, audioSource: null })));
      return;
    }
    if (batch.state === 'awaiting' && batch.lastListed === ready.length && !failed.length) return;
    batch.state = 'awaiting';
    batch.lastListed = ready.length;
    const dest = this.destinationFor(batch.chatKey, batch.owner);
    let targetInfo = null;
    if (this.canChooseTarget(batch.owner)) targetInfo = { owner: true, label: dest?.label || null };
    else if (dest?.label) targetInfo = { owner: false, label: dest.label };
    await this.safeSend(batch.jid, T.listMessage(ready, failed, this.config.segundosMaximos, targetInfo, batch.group ? batch.who : null));
  }

  canChooseTarget(owner) {
    return Boolean(owner && this.targets);
  }

  /**
   * "para Juan", "todos para el grupo Familia", "para mí", "para 2" (de una lista).
   * Devuelve { handled: true } si ya respondió, o { rest } con lo que queda por interpretar.
   */
  async handleTarget(chatKey, jid, text, owner) {
    const trimmed = String(text).trim();
    if (WHERE_RE.test(trimmed)) {
      if (!this.canChooseTarget(owner)) return { rest: text };
      await this.safeSend(jid, T.currentTarget(this.destinationFor(chatKey, owner)?.label || null));
      return { handled: true };
    }
    // Solo desde tu chat "Tú": en otros chats "para" es una palabra común.
    if (!this.canChooseTarget(owner)) return { rest: text };
    const m = trimmed.match(TARGET_RE);
    if (!m) return { rest: text };
    const selectionPart = m[1].trim();
    const pending = this.pendingChoices.get(chatKey);
    let result;
    try {
      result = await this.targets.resolve(m[2].trim(), pending?.options || null);
    } catch (err) {
      this.log.error('Error buscando el chat:', err.message);
      result = { kind: 'error', message: 'No pude buscar ese chat. Prueba con el número con código de país.' };
    }
    if (result.kind === 'error') {
      await this.safeSend(jid, `😕 ${result.message}`);
      return { handled: true };
    }
    if (result.kind === 'options') {
      this.pendingChoices.set(chatKey, { options: result.options, selection: selectionPart || pending?.selection || '' });
      await this.safeSend(jid, T.targetOptions(result.options));
      return { handled: true };
    }
    this.pendingChoices.delete(chatKey);
    // "para mí" también se recuerda, para que gane sobre el destino fijo de !config.
    if (result.kind === 'self') this.chosenTargets.set(chatKey, { jid: null, label: null, at: Date.now() });
    else this.chosenTargets.set(chatKey, { jid: result.jid, label: result.label, at: Date.now() });
    this.log.info(`Destino de los stickers: ${result.kind === 'self' ? 'Tú' : result.label}`);

    const selection = selectionPart || pending?.selection || '';
    if (selection) return { rest: selection };
    const batch = this.batches.get(chatKey);
    const waiting = Boolean(batch && batch.state === 'awaiting' && batch.items.some(i => i.status === 'ready' && i.kind !== 'audio'));
    await this.safeSend(jid, T.targetSet(result.kind === 'self' ? null : result.label, waiting));
    return { handled: true };
  }

  /** Llega un texto. Devuelve true si el bot lo usó. */
  async onText(chatKey, jid, rawText, ctx = {}) {
    const { owner = false, group = false } = ctx;
    this.rememberRoute(chatKey, ctx);
    // En grupos la ayuda va con "!" (!ayuda, !stickers) para no saltar en la conversación.
    const helpAsked = group ? /^!\s*(ayuda|help|stickers?|bot)\s*$/i.test(String(rawText).trim()) : isHelp(rawText);
    if (helpAsked) {
      await this.safeSend(jid, T.helpMessage(this.config.segundosMaximos, this.canChooseTarget(owner), group, Boolean(this.tiktok)));
      return true;
    }
    if (await this.handleTikTok(chatKey, jid, rawText, ctx)) return true;
    if (this.imports.has(chatKey) && MORE_RE.test(String(rawText).trim())) {
      await this.sendImportChunk(chatKey, jid);
      return true;
    }
    const target = await this.handleTarget(chatKey, jid, rawText, owner);
    if (target.handled) return true;
    const text = target.rest;
    const batch = this.batches.get(chatKey);
    if (!batch) {
      if (!group && (isCancel(text) || isList(text))) {
        await this.safeSend(jid, T.nothingPending);
        return true;
      }
      return false;
    }
    if (isCancel(text)) {
      await this.discard(batch);
      await this.safeSend(jid, T.cancelled);
      return true;
    }
    if (batch.pending > 0) {
      if (group) return false;
      await this.safeSend(jid, T.stillDownloading);
      return true;
    }
    if (isList(text)) {
      batch.lastListed = -1;
      batch.state = 'collecting';
      clearTimeout(batch.debounce);
      batch.debounce = null;
      await this.present(batch);
      return true;
    }
    const ready = this.numberItems(batch);
    if (!ready.some(i => i.kind !== 'audio')) {
      // Solo hay audios; el texto probablemente no es para el bot.
      return false;
    }
    clearTimeout(batch.debounce);
    batch.debounce = null;
    const answer = isGo(text) ? 'todos' : text;
    const result = parseSelection(answer, ready);
    if (!result.ok) {
      // En grupos, si no parece una respuesta para el bot, no decimos nada.
      if (group && !/^\s*[-+\d]/.test(text)) return false;
      this.armExpire(batch);
      await this.safeSend(jid, T.selectionError(result.error));
      return true;
    }
    await this.process(batch, result.plan);
    return true;
  }

  // ---------- TikTok ----------

  /**
   * Comandos de TikTok. Devuelve true si el texto era para esto.
   *  - un link de TikTok (en "Tú" o privado); en grupos: !tiktok <link>
   *  - !tiktok login | chats | chat <nombre> | salir   (solo en tu chat "Tú")
   */
  async handleTikTok(chatKey, jid, rawText, ctx) {
    if (!this.tiktok) return false;
    const { owner = false, group = false } = ctx;
    const text = String(rawText).trim();
    const cmd = text.match(/^!\s*tiktok(chat)?\b\s*(.*)$/is);
    const link = this.tiktok.findLink(text);

    if (!cmd) {
      if (!link || group) return false;
      await this.importFromLink(chatKey, jid, link, ctx);
      return true;
    }
    if (cmd[1]) return this.tiktokChatCommand(chatKey, jid, `chat ${cmd[2]}`, ctx);
    if (link) {
      await this.importFromLink(chatKey, jid, link, ctx);
      return true;
    }
    const sub = normalizeWord(cmd[2].split(/\s+/)[0] || '');
    if (!sub || sub === 'ayuda' || sub === 'help') {
      await this.safeSend(jid, T.tiktokHelp(owner && !group));
      return true;
    }
    return this.tiktokChatCommand(chatKey, jid, cmd[2], ctx);
  }

  async tiktokChatCommand(chatKey, jid, args, { owner = false, group = false }) {
    const [first = '', ...restWords] = args.trim().split(/\s+/);
    const sub = normalizeWord(first);
    const rest = restWords.join(' ').trim();
    const chats = this.tiktok.chats;
    if (!owner || group) {
      await this.safeSend(jid, T.tiktokChatsOnlyOwner);
      return true;
    }
    if (!chats) {
      await this.safeSend(jid, T.tiktokChatsUnavailable);
      return true;
    }
    try {
      if (['login', 'iniciar', 'entrar', 'sesion', 'conectar'].includes(sub)) {
        await this.safeSend(jid, T.tiktokLoginOpening);
        const status = await chats.login();
        await this.safeSend(jid, T.tiktokLoginResult(status));
        return true;
      }
      if (['salir', 'logout', 'cerrar', 'desconectar'].includes(sub)) {
        await chats.logout();
        await this.safeSend(jid, T.tiktokLoggedOut);
        return true;
      }
      if (['vigilar', 'escuchar', 'usar', 'seguir', 'mirar'].includes(sub)) {
        // "!tiktok vigilar Juan para grupo Stickers": chat y destino de una vez.
        const [chatPart, destPart] = rest.split(/\s+para\s+/i);
        if (!chatPart?.trim()) {
          await this.safeSend(jid, T.tiktokWatchNeedsName);
          return true;
        }
        if (destPart && !(await this.setTikTokDestination(chatKey, jid, destPart))) return true;
        await this.safeSend(jid, T.tiktokWatchStarting(chatPart.trim()));
        const chatName = await chats.startWatch(chatPart.trim());
        this.log.info(`👀 Vigilando el chat de TikTok "${chatName}"`);
        await this.safeSend(jid, T.tiktokWatching(chatName, (await this.tiktok.watchDestination?.())?.label || null));
        return true;
      }
      if (['destino', 'enviar', 'mandar', 'salida'].includes(sub)) {
        if (!rest) {
          await this.safeSend(jid, T.tiktokDestinationNeedsName);
          return true;
        }
        await this.setTikTokDestination(chatKey, jid, rest);
        return true;
      }
      if (['parar', 'dejar', 'detener', 'stop', 'pausar'].includes(sub)) {
        await chats.stopWatch();
        await this.safeSend(jid, T.tiktokWatchStopped);
        return true;
      }
      if (['estado', 'status', 'info'].includes(sub)) {
        await this.safeSend(jid, T.tiktokStatus(chats.status(), await chats.watchedName(), (await this.tiktok.watchDestination?.())?.label || null));
        return true;
      }
      if (['chats', 'conversaciones', 'mensajes', 'lista'].includes(sub)) {
        await this.safeSend(jid, T.tiktokListing);
        const names = await chats.listChats();
        await this.safeSend(jid, T.tiktokChatList(names));
        return true;
      }
      if (sub === 'chat') {
        if (!rest) {
          await this.safeSend(jid, T.tiktokChatNeedsName);
          return true;
        }
        if (this.importing.has(chatKey)) {
          await this.safeSend(jid, T.tiktokBusy);
          return true;
        }
        this.importing.add(chatKey);
        try {
          await this.safeSend(jid, T.tiktokReadingChat(rest));
          const { chatName, items } = await chats.collectFromChat(rest);
          if (!items.length) {
            await this.safeSend(jid, T.tiktokChatNoStickers(chatName));
            return true;
          }
          await this.startImport(chatKey, jid, items, { owner, group, intro: T.tiktokChatFound(chatName, items.length) });
        } finally {
          this.importing.delete(chatKey);
        }
        return true;
      }
    } catch (err) {
      this.log.error('TikTok:', err.message);
      await this.safeSend(jid, err.code === 'NO_LOGIN' ? T.tiktokNeedsLogin : `😕 ${err.message}`);
      return true;
    }
    await this.safeSend(jid, T.tiktokHelp(true));
    return true;
  }

  async importFromLink(chatKey, jid, link, { owner = false, group = false }) {
    if (this.importing.has(chatKey)) {
      await this.safeSend(jid, T.tiktokBusy);
      return;
    }
    this.importing.add(chatKey);
    try {
      await this.safeSend(jid, T.tiktokSearching);
      const result = await this.tiktok.collectFromLink(link);
      this.log.info(`TikTok ${result.videoId}: ${result.scanned} comentarios leídos, ${result.items.length} stickers/imágenes`);
      if (!result.items.length) {
        await this.safeSend(jid, T.tiktokNoneInComments(result.scanned));
        return;
      }
      await this.startImport(chatKey, jid, result.items, { owner, group, intro: T.tiktokFoundInComments(result.items, result.scanned) });
    } catch (err) {
      this.log.error('TikTok:', err.message);
      await this.safeSend(jid, T.tiktokLinkError(err.message));
    } finally {
      this.importing.delete(chatKey);
    }
  }

  async startImport(chatKey, jid, items, { owner, group, intro }) {
    this.imports.set(chatKey, { items, next: 0, owner, group, at: Date.now() });
    await this.safeSend(jid, intro);
    await this.sendImportChunk(chatKey, jid);
  }

  /** Manda la siguiente tanda de stickers importados. */
  async sendImportChunk(chatKey, jid) {
    const state = this.imports.get(chatKey);
    if (!state || Date.now() - state.at > IMPORT_IDLE_MS) {
      this.imports.delete(chatKey);
      return;
    }
    state.at = Date.now();
    const max = this.config.tiktokMaximo || 20;
    const chunk = state.items.slice(state.next, state.next + max);
    state.next += chunk.length;
    const dest = this.destinationFor(chatKey, state.owner);
    const destJid = dest?.jid || jid;
    const dir = path.join(this.tmpDir, `tiktok-${Date.now()}-${randomBytes(3).toString('hex')}`);
    await fs.mkdir(dir, { recursive: true });
    let ok = 0;
    let failed = 0;
    try {
      for (const [i, item] of chunk.entries()) {
        try {
          const file = path.join(dir, `${i}.bin`);
          await this.tiktok.download(item, file);
          const r = await this.limit(() => this.convertImported(file, path.join(dir, `${i}.webp`)));
          await this.io.sendSticker(destJid, r.buffer, r.animated);
          ok += 1;
        } catch (err) {
          failed += 1;
          this.log.warn('No pude importar un sticker de TikTok:', err.message);
        }
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    const remaining = state.items.length - state.next;
    if (!remaining) this.imports.delete(chatKey);
    this.log.info(`TikTok: ${ok} stickers enviados${failed ? `, ${failed} fallaron` : ''}, quedan ${remaining}`);
    await this.safeSend(jid, T.tiktokChunkDone(ok, failed, remaining, dest?.label || null));
  }

  /**
   * "!tiktok destino Juan" / "grupo Stickers" / "549…" / "aquí".
   * Devuelve true si quedó elegido (false si respondió con un error u opciones).
   */
  async setTikTokDestination(chatKey, jid, text) {
    const chats = this.tiktok.chats;
    if (isSelfTargetText(text)) {
      await chats.setDestination(null);
      await this.safeSend(jid, T.tiktokDestinationSet(null));
      return true;
    }
    if (!this.targets) {
      await this.safeSend(jid, T.tiktokDestinationNeedsName);
      return false;
    }
    const pendingKey = `tiktok-destino|${chatKey}`;
    let result;
    try {
      result = await this.targets.resolve(text.trim(), this.pendingChoices.get(pendingKey)?.options || null);
    } catch (err) {
      result = { kind: 'error', message: err.message };
    }
    if (result.kind === 'error') {
      await this.safeSend(jid, `😕 ${result.message}`);
      return false;
    }
    if (result.kind === 'options') {
      this.pendingChoices.set(pendingKey, { options: result.options });
      await this.safeSend(jid, T.tiktokDestinationOptions(result.options));
      return false;
    }
    this.pendingChoices.delete(pendingKey);
    const dest = result.kind === 'self' ? null : { jid: result.jid, label: result.label };
    await chats.setDestination(dest);
    this.log.info(`Destino de los stickers de TikTok: ${dest ? dest.label : 'Tú'}`);
    await this.safeSend(jid, T.tiktokDestinationSet(dest?.label || null));
    return true;
  }

  /** Sticker nuevo del chat de TikTok vigilado → sticker de WhatsApp en `destJid`. */
  async sendTikTokSticker(item, destJid) {
    const dir = path.join(this.tmpDir, `tiktok-chat-${Date.now()}-${randomBytes(3).toString('hex')}`);
    await fs.mkdir(dir, { recursive: true });
    try {
      const file = path.join(dir, 'sticker.bin');
      await this.tiktok.download({ ...item, source: 'chat' }, file);
      const r = await this.limit(() => this.convertImported(file, path.join(dir, 'sticker.webp')));
      await this.io.sendSticker(destJid, r.buffer, r.animated);
      this.log.info(`TikTok: sticker nuevo del chat enviado (${r.animated ? 'animado' : 'estático'}, ${Math.round(r.buffer.length / 1024)} KB)`);
    } finally {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async convertImported(file, out) {
    const info = await probe(file);
    if (!info) throw new Error('formato desconocido');
    const { encuadre: mode, segundosMaximos: maxSeconds, pesoMaximoKB: maxKB } = this.config;
    if (info.kind === 'image') return imageToStaticSticker(file, out, { mode, meta: this.meta });
    return videoToAnimatedSticker(file, out, { mode, maxSeconds, meta: this.meta, sourceFps: info.fps, maxKB });
  }

  async process(batch, plan) {
    batch.state = 'processing';
    clearTimeout(batch.debounce);
    clearTimeout(batch.expire);
    // Desde aquí, los archivos nuevos van a un lote nuevo.
    if (this.batches.get(batch.chatKey) === batch) this.batches.delete(batch.chatKey);
    this.busy.add(batch.chatKey);

    // Los stickers van al chat elegido; los avisos, siempre al chat de control.
    const target = this.destinationFor(batch.chatKey, batch.owner);
    batch.dest = target?.jid || batch.jid;
    batch.destLabel = target?.label || null;

    const withAudio = plan.filter(p => p.audioSource).length;
    await this.safeSend(batch.jid, T.workingMessage(plan.length, withAudio, batch.destLabel, batch.group ? batch.who : null));
    let ok = 0;
    let okAudio = 0;
    const errors = [];
    try {
      for (const step of plan) {
        try {
          await this.limit(() => this.makeAndSend(batch, step));
          ok += 1;
          if (step.audioSource) okAudio += 1;
        } catch (err) {
          this.log.error(`Falló el sticker ${step.item.n}:`, err.message);
          errors.push({ n: step.item.n, message: friendlyError(err) });
        }
      }
      await this.safeSend(batch.jid, T.doneMessage(ok, okAudio, errors, batch.destLabel));
    } finally {
      this.busy.delete(batch.chatKey);
      await fs.rm(batch.dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async makeAndSend(batch, { item, audioSource }) {
    const { encuadre: mode, segundosMaximos: maxSeconds, pesoMaximoKB: maxKB } = this.config;
    const out = path.join(batch.dir, `sticker-${item.n}.webp`);
    const meta = this.meta;
    const kb = buf => `${Math.round(buf.length / 1024)} KB`;

    if (!audioSource) {
      if (item.kind === 'image') {
        const r = await imageToStaticSticker(item.path, out, { mode, meta });
        await this.io.sendSticker(batch.dest || batch.jid, r.buffer, false);
        this.log.info(`Sticker ${item.n} enviado: estático, ${kb(r.buffer)}`);
      } else {
        const r = await videoToAnimatedSticker(item.path, out, { mode, maxSeconds, meta, sourceFps: item.fps, maxKB });
        await this.io.sendSticker(batch.dest || batch.jid, r.buffer, true);
        this.log.info(`Sticker ${item.n} enviado: ${r.fps ?? '?'} fps, ${r.size ?? 512} px, ${kb(r.buffer)}, ${(r.durationMs / 1000).toFixed(1)} s`);
      }
      return;
    }

    const r = await makeSoundSticker({
      visual: item,
      audioSource,
      dir: batch.dir,
      name: `sticker-${item.n}-audio`,
      mode,
      maxSeconds,
      meta,
      maxKB
    });
    await this.io.sendSoundSticker(batch.dest || batch.jid, r.webp, r.ogg, r.seconds);
    this.log.info(`Sticker ${item.n} enviado: ${r.fps} fps, ${r.size} px, ${kb(r.webp)}, ${r.seconds} s con audio`);
  }
}

function isSelfTargetText(s) {
  return /^(a\s+)?(m[ií]|t[uú]|yo|aqu[ií]|ac[aá]|este chat|nada|ninguno)$/i.test(String(s || '').trim());
}

function normalizeWord(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();
}

function friendlyError(err) {
  const msg = String(err?.message || err);
  if (/No encontré/.test(msg)) return msg;
  if (/demasiado pesado/.test(msg)) return 'quedó demasiado pesado; prueba con un video más corto.';
  if (/tardó demasiado/.test(msg)) return 'la conversión tardó demasiado.';
  if (/ffmpeg falló/.test(msg)) return 'no pude convertir el archivo.';
  return 'ocurrió un error al enviarlo.';
}
