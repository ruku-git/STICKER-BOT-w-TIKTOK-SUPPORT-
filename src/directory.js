// Directorio de chats: contactos de la agenda, nombres de quienes te
// escribieron y grupos. Sirve para elegir a qué chat mandar los stickers.
import fs from 'node:fs';
import path from 'node:path';
import { normalize } from './selection.js';

const SELF_WORDS = new Set(['mi', 'mí', 'tu', 'tú', 'yo', 'aqui', 'aquí', 'aca', 'acá', 'este chat', 'conmigo', 'mi chat', 'a mi', 'a mí']);

export function isSelfTarget(text) {
  return SELF_WORDS.has(normalize(text).replace(/^(a|al)\s+/, '').trim()) || SELF_WORDS.has(normalize(text));
}

function digitsOf(text) {
  const t = String(text).trim();
  if (!/^[+\d][\d\s().-]*$/.test(t)) return '';
  return t.replace(/\D/g, '');
}

export function pnUser(jid) {
  return String(jid || '').split('@')[0].split(':')[0];
}

export function prettyNumber(jid) {
  const user = pnUser(jid);
  return /^\d+$/.test(user) ? `+${user}` : user;
}

export class Directory {
  constructor({ file, log = console }) {
    this.file = file;
    this.log = log;
    this.contacts = new Map(); // jid -> { name, notify }
    this.addressBookSynced = false;
    this.saveTimer = null;
    this.load();
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      for (const [jid, c] of Object.entries(data.contactos || {})) this.contacts.set(jid, c);
      this.addressBookSynced = Boolean(data.agendaSincronizada);
    } catch {
      // primera vez: archivo vacío
    }
  }

  scheduleSave() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 2000);
    this.saveTimer.unref?.();
  }

  saveNow() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const contactos = Object.fromEntries(this.contacts);
      fs.writeFileSync(this.file, JSON.stringify({ agendaSincronizada: this.addressBookSynced, contactos }, null, 1));
    } catch (err) {
      this.log.warn('No pude guardar los contactos:', err.message);
    }
  }

  get size() {
    return this.contacts.size;
  }

  /** Contactos que llegan de WhatsApp (agenda sincronizada). */
  upsertContacts(list) {
    let changed = 0;
    for (const c of list || []) {
      const ids = [c.id, c.phoneNumber].filter(id => id && /@s\.whatsapp\.net$/.test(id));
      const name = c.name || c.verifiedName;
      const notify = c.notify;
      if (!name && !notify) continue;
      for (const id of new Set(ids.length ? ids : [c.id].filter(Boolean))) {
        if (/@(g\.us|broadcast|newsletter)$/.test(id)) continue;
        const prev = this.contacts.get(id) || {};
        const next = { ...prev, ...(name ? { name } : {}), ...(notify ? { notify } : {}) };
        if (next.name !== prev.name || next.notify !== prev.notify) {
          this.contacts.set(id, next);
          changed += 1;
        }
      }
    }
    if (changed) this.scheduleSave();
    return changed;
  }

  /** Nombre de perfil de alguien que te escribió. */
  notePushName(jid, pushName) {
    if (!jid || !pushName || !/@(s\.whatsapp\.net|lid)$/.test(jid)) return;
    const prev = this.contacts.get(jid) || {};
    if (prev.notify === pushName) return;
    this.contacts.set(jid, { ...prev, notify: pushName });
    this.scheduleSave();
  }

  labelFor(jid, groups = {}) {
    if (/@g\.us$/.test(jid)) return groups[jid]?.subject ? `👥 ${groups[jid].subject}` : '👥 Grupo';
    const c = this.contacts.get(jid);
    const name = c?.name || c?.notify;
    const number = /@s\.whatsapp\.net$/.test(jid) ? prettyNumber(jid) : '';
    if (name && number) return `${name} (${number})`;
    return name || number || jid;
  }

  /**
   * Busca chats por nombre.
   * @param {string} query
   * @param {Record<string, {subject?: string}>} groups  grupos (jid → metadatos)
   * @param {{onlyGroups?: boolean}} [opts]
   * @returns {{jid: string, label: string, score: number}[]}
   */
  search(query, groups = {}, { onlyGroups = false } = {}) {
    const q = normalize(query);
    if (!q) return [];
    const score = name => {
      const n = normalize(name);
      if (!n) return 0;
      if (n === q) return 100;
      if (n.startsWith(q)) return 80;
      if (n.split(/\s+/).some(w => w.startsWith(q))) return 60;
      if (n.includes(q)) return 40;
      return 0;
    };
    const results = [];
    for (const [jid, g] of Object.entries(groups)) {
      const s = score(g.subject);
      if (s) results.push({ jid, label: `👥 ${g.subject}`, score: s + 1 });
    }
    if (!onlyGroups) {
      for (const [jid, c] of this.contacts) {
        const s = Math.max(score(c.name) + 2, score(c.notify));
        if (s > 2) results.push({ jid, label: this.labelFor(jid), score: s });
      }
    }
    // Un mismo contacto puede estar con número y con LID: nos quedamos con el número.
    const seen = new Set();
    return results
      .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label))
      .filter(r => {
        const key = r.label.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }
}

/**
 * Interpreta a qué chat quiere mandar los stickers.
 * Devuelve { kind: 'self' } | { kind: 'chat', jid, label } | { kind: 'options', options } | { kind: 'error', message }
 *
 * deps: { directory, getGroups: () => Promise<groups>, lookupNumber: (digits) => Promise<jid|null>, ownNumber }
 */
export async function resolveTarget(text, deps, pendingOptions = null) {
  const raw = String(text || '').trim();
  if (!raw) return { kind: 'error', message: 'Dime a qué chat: un nombre, un número o un grupo.' };
  if (isSelfTarget(raw)) return { kind: 'self' };

  // Respuesta a una lista de opciones: "para 2"
  if (pendingOptions?.length && /^\d{1,2}$/.test(raw)) {
    const opt = pendingOptions[Number(raw) - 1];
    if (!opt) return { kind: 'error', message: `Elige un número del 1 al ${pendingOptions.length}.` };
    return { kind: 'chat', jid: opt.jid, label: opt.label };
  }

  const digits = digitsOf(raw);
  if (digits.length >= 8) {
    const candidates = [digits.replace(/^0+/, '')];
    // Sin código de país: probamos con el prefijo de tu propio número.
    const own = String(deps.ownNumber || '');
    if (own.length > candidates[0].length) candidates.push(own.slice(0, own.length - candidates[0].length) + candidates[0]);
    for (const number of candidates) {
      const jid = await deps.lookupNumber(number);
      if (jid) return { kind: 'chat', jid, label: deps.directory.labelFor(jid) };
    }
    return { kind: 'error', message: `El número ${raw} no tiene WhatsApp. Escríbelo con código de país, por ejemplo *para 5493811234567*.` };
  }

  const onlyGroups = /^grupo\s+/i.test(raw);
  const query = raw.replace(/^(el\s+|la\s+|al\s+|grupo\s+|chat\s+)+/i, '').trim();
  let groups = {};
  try {
    groups = await deps.getGroups();
  } catch {
    groups = {};
  }
  const found = deps.directory.search(query, groups, { onlyGroups });
  if (!found.length) {
    const hint = deps.directory.addressBookSynced
      ? ''
      : ' (todavía estoy cargando tu agenda; prueba de nuevo en un momento o usa el número)';
    return { kind: 'error', message: `No encontré ningún chat que se llame "${query}"${hint}. Puedes usar el número con código de país.` };
  }
  const best = found[0];
  const tied = found.filter(f => f.score === best.score);
  if (found.length === 1 || (best.score >= 100 && tied.length === 1)) {
    return { kind: 'chat', jid: best.jid, label: best.label };
  }
  return { kind: 'options', options: found.slice(0, 8) };
}
