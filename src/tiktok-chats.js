// Stickers de tus chats (mensajes directos) de TikTok.
//
// Usa tu Microsoft Edge (o Chrome) con un perfil propio del bot, guardado en
// datos/tiktok-navegador. La primera vez inicias sesión tú en una ventana
// normal: el bot nunca ve tu contraseña, solo queda la sesión en ese perfil.
//
// Modo vigilancia: el bot deja abierto UN chat de TikTok en un Edge fuera de
// la pantalla y, cada vez que alguien manda un sticker ahí, lo convierte y lo
// manda a WhatsApp. No lee el historial: solo lo que llega después.
//
// Los stickers se guardan tal cual los descarga el navegador (no se vuelven a
// pedir por fuera, porque TikTok responde 403 a esas descargas).
//
// La web de TikTok cambia seguido: si algo no se encuentra, se guarda una
// captura en datos/tiktok-debug para poder ajustarlo.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright-core';

const MESSAGES_URL = 'https://www.tiktok.com/messages';
const LOGIN_URL = 'https://www.tiktok.com/login';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Nombres internos (data-e2e) de la web de mensajes de TikTok, diciembre 2026.
const SEL = {
  conversation: '[data-e2e="dm-new-conversation-item"]',
  conversationName: '[data-e2e="dm-new-conversation-nickname"]',
  chatbox: '[data-e2e="dm-new-chatbox"]',
  chatName: '[data-e2e="dm-new-chat-nickname"]',
  messageList: '[data-e2e="dm-new-message-list"]'
};

// Ventana fuera de la pantalla y sin que Edge la "duerma" por estar oculta.
const HIDDEN_ARGS = [
  '--window-position=-32000,-32000',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling'
];

// URLs de los servidores de imágenes de TikTok.
const CDN_URL_RE = /https?:\/\/[\w.-]*(?:ibyteimg|byteimg|tiktokcdn[\w-]*|tiktokv|muscdn)\.com\/[\w\-.~:/?#@!$&*+,;=%]+/gi;

const sleep = ms => new Promise(r => setTimeout(r, ms));

export class NotLoggedInError extends Error {
  constructor() {
    super('No hay sesión de TikTok iniciada');
    this.code = 'NO_LOGIN';
  }
}

/** Clave para no repetir el mismo sticker servido desde distintos servidores. */
export function stickerKey(url) {
  const pathPart = String(url).split('?')[0].replace(/^https?:\/\/[^/]+\//, '');
  return pathPart.split('~')[0];
}

export function stickerUrlsIn(text) {
  const out = [];
  for (const m of String(text).matchAll(CDN_URL_RE)) {
    const url = m[0].replace(/[.,;]+$/, '');
    if (/sticker/i.test(url)) out.push(url);
  }
  return out;
}

/** Identidad de un mensaje con sticker: su id de mensaje (o, si no hay, el sticker). */
export const messageKey = s => (s.msgId ? `msg:${s.msgId}` : `sticker:${s.key}`);

const isStickerImage = url => /sticker/i.test(url) && /(ibyteimg|byteimg|tiktokcdn)/.test(url);

// ---------- navegador ----------

const BROWSER_PATHS = [
  [process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'],
  [process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'],
  [process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'],
  [process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'],
  [process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe']
].filter(parts => parts[0]).map(parts => path.join(...parts));

async function findBrowser() {
  for (const p of BROWSER_PATHS) {
    try {
      await fs.access(p);
      return p;
    } catch {
      // no está ahí
    }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function devtools(port, pathName, { method = 'GET', timeoutMs = 2000 } = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${pathName}`, { method, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`devtools ${res.status}`);
  return res.json();
}

const hasSession = cookies => cookies.some(c => (c.name === 'sessionid' || c.name === 'sessionid_ss') && c.value);
// Sin tildes, emojis ni mayúsculas: "Lucía 💕" → "lucia".
export const normalizeName = s => String(s || '')
  .toLowerCase()
  .normalize('NFD')
  .replace(/[̀-ͯ]/g, '')
  .replace(/[^\p{L}\p{N}@._ ]/gu, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * Edge se abre como un navegador normal (sin las marcas de automatización ni
 * --no-sandbox que agrega Playwright al lanzarlo), porque TikTok bloquea el
 * inicio de sesión en navegadores automatizados. El bot se conecta por el
 * puerto de depuración local (solo 127.0.0.1) cuando hace falta.
 */
export class TikTokChats {
  constructor({ profileDir, debugDir, stateFile, log = console, extraArgs = [] }) {
    this.profileDir = profileDir;
    this.debugDir = debugDir;
    this.stateFile = stateFile;
    this.log = log;
    this.extraArgs = extraArgs; // solo para pruebas (por ejemplo --headless=new)
    this.proc = null;
    this.port = null;
    this.mode = null; // 'visible' | 'oculto'
    this.browser = null;
    this.ctx = null;
    this.idleTimer = null;
    this.busy = false;
    this.watcher = null;
    this.queue = Promise.resolve();
    this.launching = null;
  }

  /** Las operaciones grandes (vigilar, parar, iniciar sesión) van de a una. */
  exclusive(fn) {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  get portFile() {
    return path.join(this.profileDir, 'puerto-del-bot.txt');
  }

  /** ¿Responde el Edge del bot? (también si quedó abierto de antes, por ejemplo tras reiniciar el bot). */
  async running() {
    if (this.port) {
      try {
        await devtools(this.port, '/json/version');
        return true;
      } catch {
        this.port = null;
      }
    }
    try {
      const [port, mode] = (await fs.readFile(this.portFile, 'utf8')).trim().split(/\s+/);
      await devtools(Number(port), '/json/version');
      this.port = Number(port);
      this.mode = mode || this.mode;
      return true;
    } catch {
      return false;
    }
  }

  /** Cierra Edges del bot que quedaron colgados (solo los que usan su perfil). */
  killOrphans() {
    if (process.platform !== 'win32') return;
    const dir = this.profileDir.replace(/'/g, "''");
    spawnSync('powershell', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name = 'msedge.exe' OR Name = 'chrome.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${dir}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
    ], { windowsHide: true, timeout: 20_000 });
  }

  /** Abre Edge con el perfil del bot. mode: 'visible' (para iniciar sesión) u 'oculto'. */
  async launch(mode = 'oculto') {
    while (this.launching) await this.launching.catch(() => {});
    this.launching = this.doLaunch(mode);
    try {
      await this.launching;
    } finally {
      this.launching = null;
    }
  }

  async doLaunch(mode) {
    clearTimeout(this.idleTimer);
    if (await this.running()) {
      if (this.mode === mode) return;
      await this.close();
      await sleep(1500);
    }
    const exe = await findBrowser();
    if (!exe) throw new Error('No encontré Microsoft Edge ni Google Chrome instalados');
    await fs.mkdir(this.profileDir, { recursive: true });
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const port = await freePort();
      this.proc = spawn(exe, [
        `--user-data-dir=${this.profileDir}`,
        `--remote-debugging-port=${port}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--window-size=1200,900',
        ...(mode === 'oculto' ? HIDDEN_ARGS : []),
        ...this.extraArgs,
        'about:blank'
      ], { stdio: 'ignore', windowsHide: false });
      this.proc.on('exit', () => { this.proc = null; });
      const t0 = Date.now();
      while (Date.now() - t0 < 15_000) {
        try {
          await devtools(port, '/json/version');
          this.port = port;
          this.mode = mode;
          await fs.writeFile(this.portFile, `${port} ${mode}`).catch(() => {});
          return;
        } catch {
          await sleep(300);
        }
      }
      // Probablemente quedó un Edge del bot colgado con el mismo perfil: se cierra y se reintenta.
      this.log.warn('TikTok: el navegador no respondió; cierro ventanas del bot que hayan quedado y reintento');
      this.proc?.kill();
      this.killOrphans();
      await sleep(2000);
    }
    throw new Error('El navegador no arrancó. Cierra las ventanas de Edge del bot y vuelve a intentar.');
  }

  /** Conecta el control del bot. */
  async open(mode = 'oculto') {
    await this.launch(mode);
    if (this.ctx && this.browser?.isConnected()) return this.ctx;
    this.browser = await chromium.connectOverCDP(`http://127.0.0.1:${this.port}`);
    this.browser.on('disconnected', () => { this.browser = null; this.ctx = null; });
    this.ctx = this.browser.contexts()[0];
    return this.ctx;
  }

  /** Desconecta el control sin cerrar la ventana. */
  async detach() {
    const browser = this.browser;
    this.browser = null;
    this.ctx = null;
    if (browser) await browser.close().catch(() => {});
  }

  /** Cierra la ventana al rato de no usarla (salvo que esté vigilando un chat). */
  closeSoon(ms = 60_000) {
    clearTimeout(this.idleTimer);
    if (this.watcher) return;
    this.idleTimer = setTimeout(() => { if (!this.watcher) this.close().catch(() => {}); }, ms);
    this.idleTimer.unref?.();
  }

  async close() {
    clearTimeout(this.idleTimer);
    if (await this.running()) {
      try {
        const { webSocketDebuggerUrl } = await devtools(this.port, '/json/version');
        const browser = this.browser?.isConnected() ? this.browser : await chromium.connectOverCDP(webSocketDebuggerUrl);
        const session = await browser.newBrowserCDPSession();
        await session.send('Browser.close').catch(() => {});
      } catch {
        // si no se pudo cerrar con cortesía, se termina el proceso
      }
    }
    if (this.proc) this.proc.kill();
    this.proc = null;
    this.port = null;
    this.mode = null;
    this.browser = null;
    this.ctx = null;
  }

  async isLoggedIn(mode = 'oculto') {
    const ctx = await this.open(mode);
    return hasSession(await ctx.cookies('https://www.tiktok.com'));
  }

  /**
   * Abre una ventana normal con el inicio de sesión y espera a que el usuario entre.
   * Devuelve 'ya' | 'ok' | 'cerrada' | 'tiempo'.
   */
  login(opts) {
    return this.exclusive(() => this.doLogin(opts));
  }

  async doLogin({ timeoutMs = 5 * 60_000 } = {}) {
    const watching = this.watcher?.name;
    if (watching) await this.doStopWatch({ keepState: true });
    try {
      await this.launch('visible');
      if (await this.isLoggedIn('visible')) {
        await this.close();
        return 'ya';
      }
      // Sin control mientras inicias sesión: la pestaña queda como en un navegador común.
      await this.detach();
      const tab = await devtools(this.port, `/json/new?${encodeURIComponent(LOGIN_URL)}`, { method: 'PUT' });
      await devtools(this.port, `/json/activate/${tab.id}`).catch(() => {});

      const t0 = Date.now();
      let sawLogin = false;
      while (Date.now() - t0 < timeoutMs) {
        await sleep(2000);
        let tabs;
        try {
          tabs = await devtools(this.port, '/json/list');
        } catch {
          return 'cerrada';
        }
        const pages = tabs.filter(t => t.type === 'page');
        if (!pages.length) return 'cerrada';
        const onTikTok = pages.filter(t => /^https:\/\/(www\.)?tiktok\.com\//.test(t.url));
        if (onTikTok.some(t => /\/login/.test(t.url))) sawLogin = true;
        if (sawLogin && onTikTok.length && !onTikTok.some(t => /\/login/.test(t.url))) {
          const ok = await this.isLoggedIn('visible').catch(() => false);
          await this.detach();
          if (ok) {
            await sleep(1500);
            await this.close();
            return 'ok';
          }
        }
      }
      await this.close();
      return 'tiempo';
    } finally {
      if (watching) this.startWatch(watching).catch(err => this.log.warn('TikTok: no pude volver a vigilar el chat:', err.message));
    }
  }

  logout() {
    return this.exclusive(async () => {
      await this.doStopWatch();
      await this.close();
      await sleep(1000);
      await fs.rm(this.profileDir, { recursive: true, force: true });
    });
  }

  /** Página de mensajes con la sesión iniciada. */
  async openMessages(page = null) {
    const ctx = await this.open('oculto');
    if (!hasSession(await ctx.cookies('https://www.tiktok.com'))) throw new NotLoggedInError();
    const p = page || ctx.pages().find(pg => !pg.url().startsWith('edge://')) || await ctx.newPage();
    await p.goto(MESSAGES_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await p.locator(SEL.conversation).first().waitFor({ timeout: 20_000 }).catch(() => {});
    if (/\/login/.test(p.url())) throw new NotLoggedInError();
    return p;
  }

  async saveDebug(page, label) {
    try {
      await fs.mkdir(this.debugDir, { recursive: true });
      const base = path.join(this.debugDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}`);
      await page.screenshot({ path: `${base}.png` });
      const info = await page.evaluate(() => ({
        url: location.href.split('?')[0],
        e2e: [...new Set([...document.querySelectorAll('[data-e2e]')].map(e => e.getAttribute('data-e2e')))]
      }));
      await fs.writeFile(`${base}.json`, JSON.stringify(info, null, 1));
      return `${base}.png`;
    } catch {
      return null;
    }
  }

  async conversationNames(page) {
    // La lista carga de a poco: esperamos a que deje de crecer.
    let names = [];
    for (let i = 0; i < 6; i += 1) {
      const now = await page.evaluate(sel => [...document.querySelectorAll(sel.conversation)]
        .map(el => (el.querySelector(sel.conversationName)?.innerText || el.innerText || '').split('\n')[0].trim()), SEL);
      if (now.length && now.length === names.length) return now;
      names = now;
      await page.waitForTimeout(1000);
    }
    return names;
  }

  /** Entra al chat que se llama `name`. Devuelve el nombre tal como aparece. */
  async openConversation(page, name) {
    const wanted = normalizeName(name);
    const names = await this.conversationNames(page);
    const normalized = names.map(normalizeName);
    let index = normalized.findIndex(n => n === wanted);
    if (index === -1) index = normalized.findIndex(n => n.includes(wanted));
    if (index === -1) index = normalized.findIndex(n => wanted.split(' ').every(w => n.includes(w)));
    if (index === -1) {
      const shot = names.length ? null : await this.saveDebug(page, 'chat-no-encontrado');
      throw new Error(`No encontré un chat de TikTok que se llame "${name}"${shot ? ' (guardé una captura en datos/tiktok-debug)' : ''}. Escribe *!tiktok chats* para ver los nombres.`);
    }
    const item = page.locator(SEL.conversation).nth(index);
    await item.scrollIntoViewIfNeeded().catch(() => {});
    await item.click({ timeout: 10_000 });
    await page.locator(SEL.messageList).first().waitFor({ timeout: 20_000 });
    await page.waitForTimeout(2500);
    return names[index];
  }

  /** Nombres de las conversaciones que se ven en la lista. */
  async listChats() {
    const page = await this.openMessages();
    try {
      const names = await this.conversationNames(page);
      if (!names.length) {
        const shot = await this.saveDebug(page, 'lista-de-chats');
        throw new Error(`No encontré la lista de chats en la web de TikTok${shot ? ' (guardé una captura en datos/tiktok-debug)' : ''}`);
      }
      return [...new Set(names)].slice(0, 40);
    } finally {
      if (!this.watcher) this.closeSoon();
    }
  }

  /**
   * Guarda el contenido de cada sticker que descarga la página.
   * Devuelve { bodies: Map<key, Buffer>, stop() }.
   */
  captureStickers(page) {
    const bodies = new Map();
    const onResponse = async res => {
      try {
        const url = res.url();
        if (res.request().resourceType() !== 'image' || !isStickerImage(url)) return;
        const key = stickerKey(url);
        if (bodies.has(key)) return;
        const body = await res.body();
        if (body.length > 100) bodies.set(key, body);
      } catch {
        // respuestas que ya no se pueden leer
      }
    };
    page.on('response', onResponse);
    return { bodies, stop: () => page.off('response', onResponse) };
  }

  /**
   * Mensajes con sticker en la conversación abierta (y baja hasta el final).
   * Cada uno: { msgId, url, key, unavailable }. msgId es el identificador del
   * mensaje (data-index), así un sticker repetido cuenta como mensaje nuevo.
   * unavailable: sticker que la web de TikTok no muestra (no tiene url).
   */
  async visibleStickers(page, { scrollTo = 'bottom' } = {}) {
    return page.evaluate(({ sel, scrollTo: where }) => {
      const list = document.querySelector(sel.messageList);
      if (!list) return null;
      const scroller = [list, ...list.querySelectorAll('*')].find(el => {
        const s = getComputedStyle(el);
        return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 10;
      }) || list;
      if (where === 'bottom') scroller.scrollTop = scroller.scrollHeight;
      if (where === 'top') scroller.scrollTop = 0;
      const out = [];
      for (const item of list.querySelectorAll('[data-e2e="dm-new-chat-item"]')) {
        const msgId = item.closest('[data-index]')?.getAttribute('data-index') || null;
        const imgs = [...item.querySelectorAll('img')].map(img => img.currentSrc || img.src).filter(src => /sticker/i.test(src));
        for (const url of imgs) out.push({ msgId, url, unavailable: false });
        if (!imgs.length && item.querySelector('[class*="UnavailableSticker"]')) out.push({ msgId, url: null, unavailable: true });
      }
      return out;
    }, { sel: SEL, scrollTo }).then(list => list?.map(s => ({ ...s, key: s.url ? stickerKey(s.url) : null })) ?? null);
  }

  /**
   * Una sola vez: entra al chat, sube un poco por la conversación y junta los
   * stickers (con su contenido). Devuelve { chatName, items }.
   */
  async collectFromChat(name, { maxScrolls = 8 } = {}) {
    if (this.busy) throw new Error('Ya estoy leyendo otro chat de TikTok, espera un momento');
    this.busy = true;
    let page;
    let capture;
    try {
      const ctx = await this.open('oculto');
      page = this.watcher ? await ctx.newPage() : null;
      page = await this.openMessages(page);
      capture = this.captureStickers(page);
      const chatName = await this.openConversation(page, name);
      const found = new Map();
      let lastCount = -1;
      let stable = 0;
      for (let i = 0; i <= maxScrolls && stable < 2; i += 1) {
        const visible = (await this.visibleStickers(page, { scrollTo: i === 0 ? 'bottom' : 'top' })) || [];
        for (const s of visible) {
          if (!s.key) continue; // "no disponible"
          const prev = found.get(s.key);
          if (prev) prev.uses += 1;
          else found.set(s.key, { key: s.key, type: 'sticker', urls: [s.url], likes: 0, uses: 1, source: 'chat', order: found.size });
        }
        stable = found.size === lastCount ? stable + 1 : 0;
        lastCount = found.size;
        await page.waitForTimeout(1800);
      }
      await page.waitForTimeout(1500);
      const items = [...found.values()]
        .map(item => ({ ...item, buffer: capture.bodies.get(item.key) || null }))
        .sort((a, b) => b.uses - a.uses || a.order - b.order);
      if (!items.length) await this.saveDebug(page, 'chat-sin-stickers');
      return { chatName, items };
    } finally {
      capture?.stop();
      this.busy = false;
      if (this.watcher && page) await page.close().catch(() => {});
      else this.closeSoon(60_000);
    }
  }

  /** Guarda un sticker (del navegador si ya lo tenemos, si no lo descarga). */
  async download(item, dest) {
    if (item.buffer?.length) {
      await fs.writeFile(dest, item.buffer);
      return dest;
    }
    let lastError;
    for (const url of item.urls || []) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://www.tiktok.com/' }, signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < 100) throw new Error('archivo vacío');
        await fs.writeFile(dest, buf);
        return dest;
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(`No pude descargarlo (${lastError?.message || 'sin enlaces'})`);
  }

  // ---------- modo vigilancia ----------

  async readState() {
    try {
      return JSON.parse(await fs.readFile(this.stateFile, 'utf8'));
    } catch {
      return {};
    }
  }

  async writeState(state) {
    await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
    await fs.writeFile(this.stateFile, JSON.stringify(state, null, 1));
  }

  async watchedName() {
    return (await this.readState()).vigilando || null;
  }

  /** Destino propio de los stickers vigilados: { jid, label } o null. */
  async getDestination() {
    return (await this.readState()).destino || null;
  }

  async setDestination(dest) {
    const state = await this.readState();
    if (dest) state.destino = { jid: dest.jid, label: dest.label };
    else delete state.destino;
    await this.writeState(state);
  }


  status() {
    if (!this.watcher) return null;
    const { name, chatName, sent, since, error } = this.watcher;
    return { name, chatName, sent, since, error };
  }

  /**
   * Empieza a vigilar el chat `name`. Cada sticker nuevo llama a
   * onSticker({ key, buffer }) (que se pasa a setHandlers).
   * Devuelve el nombre del chat tal como aparece en TikTok.
   */
  startWatch(name) {
    return this.exclusive(() => this.doStartWatch(name));
  }

  async doStartWatch(name) {
    await this.doStopWatch({ keepState: true });
    const state = await this.readState();
    // ¿Ya vigilábamos este mismo chat? Entonces recordamos qué mensajes ya vimos
    // y, al volver, se mandan los que llegaron mientras el bot estaba apagado.
    const sameChat = Boolean(state.vistosDe) && normalizeName(state.vistosDe) === normalizeName(name);
    const seen = new Set(sameChat ? state.vistos || [] : []);
    const watcher = { name, chatName: null, seen, sent: 0, since: Date.now(), error: null, stopped: false, page: null, capture: null, catchUp: sameChat && seen.size > 0 };
    this.watcher = watcher;
    try {
      // Chat nuevo: lo que ya está en el chat no se manda, solo lo que llegue después.
      await this.attachWatcher(watcher, { baseline: !watcher.catchUp });
    } catch (err) {
      this.watcher = null;
      await this.close().catch(() => {});
      throw err;
    }
    await this.writeState({ ...state, vigilando: name, vistosDe: name, vistos: [...seen].slice(-3000) });
    this.loop(watcher).catch(err => this.log.error('TikTok: la vigilancia se detuvo:', err.message));
    return watcher.chatName;
  }

  /**
   * Abre (o reabre) el chat vigilado. Con baseline, lo que ya se ve en el chat
   * se marca como visto (al empezar a vigilar un chat por primera vez). Sin
   * baseline (recargas, reconexiones, reinicios del bot) se mandan los mensajes
   * que todavía no se vieron, así no se pierde lo que llegó entretanto.
   */
  async attachWatcher(watcher, { baseline = false } = {}) {
    const page = await this.openMessages();
    watcher.page = page;
    // Los contenidos ya capturados se conservan: sirven si un sticker se repite.
    const previousBodies = watcher.capture?.bodies;
    watcher.capture?.stop();
    watcher.capture = this.captureStickers(page);
    if (previousBodies) for (const [k, v] of previousBodies) watcher.capture.bodies.set(k, v);
    watcher.chatName = await this.openConversation(page, watcher.name);
    watcher.openedAt = Date.now();
    if (baseline) {
      const visible = (await this.visibleStickers(page)) || [];
      for (const s of visible) watcher.seen.add(messageKey(s));
    }
  }

  setHandlers({ onSticker, onProblem }) {
    this.onSticker = onSticker;
    this.onProblem = onProblem;
  }

  async loop(watcher) {
    let failures = 0;
    const pending = new Map(); // key → intentos esperando el contenido
    while (!watcher.stopped) {
      await sleep(3000);
      if (watcher.stopped) break;
      try {
        // Cada 2 horas se recarga, para no perder la conexión con TikTok.
        if (!watcher.page || watcher.page.isClosed() || Date.now() - watcher.openedAt > 2 * 60 * 60_000) {
          await this.attachWatcher(watcher);
        }
        if (/\/login/.test(watcher.page.url())) throw new NotLoggedInError();
        const visible = await this.visibleStickers(watcher.page);
        if (visible === null) {
          await this.attachWatcher(watcher);
          continue;
        }
        // Cada MENSAJE nuevo con sticker cuenta, aunque el sticker ya se haya mandado antes.
        let changed = false;
        let unavailable = 0;
        const fresh = visible.filter(s => !watcher.seen.has(messageKey(s)));
        // Al volver de un reinicio puede haber muchos: se mandan los últimos 20.
        const MAX_AT_ONCE = 20;
        if (fresh.length > MAX_AT_ONCE) {
          for (const s of fresh.slice(0, fresh.length - MAX_AT_ONCE)) watcher.seen.add(messageKey(s));
          changed = true;
        }
        if (fresh.length && watcher.catchUp) {
          this.log.info(`TikTok: ${Math.min(fresh.length, MAX_AT_ONCE)} sticker(s) que llegaron mientras el bot no miraba`);
        }
        watcher.catchUp = false;
        for (const s of fresh.slice(-MAX_AT_ONCE)) {
          const id = messageKey(s);
          if (watcher.seen.has(id)) continue;
          if (s.unavailable) {
            watcher.seen.add(id);
            changed = true;
            unavailable += 1;
            continue;
          }
          const buffer = watcher.capture.bodies.get(s.key);
          if (!buffer) {
            // La imagen todavía se está descargando: se espera un par de vueltas
            // (si ya estaba en la memoria del navegador, se baja por su dirección).
            const tries = (pending.get(id) || 0) + 1;
            pending.set(id, tries);
            if (tries < 3) continue;
          }
          pending.delete(id);
          watcher.seen.add(id);
          changed = true;
          try {
            await this.onSticker?.({ key: s.key, buffer: buffer || null, urls: [s.url] });
            watcher.sent += 1;
          } catch (err) {
            this.log.warn('TikTok: no pude convertir un sticker del chat:', err.message);
          }
        }
        if (changed) {
          const state = await this.readState();
          await this.writeState({ ...state, vistos: [...watcher.seen].slice(-3000) });
        }
        // Stickers que la web no muestra: no se pueden importar, pero avisamos.
        if (unavailable) {
          this.log.warn(`TikTok: llegó ${unavailable} sticker(s) que la web de TikTok no muestra`);
          this.onProblem?.('no-disponible', watcher.chatName, unavailable);
        }
        failures = 0;
        watcher.error = null;
      } catch (err) {
        failures += 1;
        watcher.error = err.message;
        if (err.code === 'NO_LOGIN') {
          this.onProblem?.('login');
          await this.stopWatch({ keepState: true });
          return;
        }
        this.log.warn(`TikTok: problema vigilando el chat (${failures}):`, err.message.split('\n')[0]);
        if (failures === 3) this.onProblem?.('error', err.message);
        await sleep(Math.min(60_000, 5000 * failures));
        try {
          await this.close();
          await this.attachWatcher(watcher);
        } catch {
          // se reintenta en la próxima vuelta
        }
      }
    }
  }

  stopWatch(opts) {
    return this.exclusive(() => this.doStopWatch(opts));
  }

  async doStopWatch({ keepState = false } = {}) {
    const watcher = this.watcher;
    this.watcher = null;
    if (watcher) {
      watcher.stopped = true;
      watcher.capture?.stop();
      await watcher.page?.close().catch(() => {});
    }
    if (!keepState) {
      const state = await this.readState();
      delete state.vigilando;
      await this.writeState(state).catch(() => {});
    }
    if (watcher) await this.close().catch(() => {});
  }
}
