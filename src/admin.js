// Configuración por chat ("salas") y el comando !config.
//
// Cada chat puede tener:
//   activo:  el bot responde en ese chat
//   quien:   "todos" (cualquiera del chat puede usarlo) o "yo" (solo tú)
//   destino: jid del chat al que van los stickers (null = el mismo chat)
//
// La clave "yo" guarda la configuración de tu chat "Tú" (solo el destino).
import fs from 'node:fs';
import path from 'node:path';
import { isSelfTarget } from './directory.js';
import { normalize } from './selection.js';
import * as T from './texts.js';

export class Salas {
  constructor({ file, log = console }) {
    this.file = file;
    this.log = log;
    this.chats = {};
    try {
      this.chats = JSON.parse(fs.readFileSync(file, 'utf8')).chats || {};
    } catch {
      this.chats = {};
    }
  }

  get(key) {
    return this.chats[key] || null;
  }

  update(key, patch) {
    this.chats[key] = { ...(this.chats[key] || {}), ...patch };
    this.save();
    return this.chats[key];
  }

  active() {
    return Object.entries(this.chats).filter(([key, v]) => key !== 'yo' && v.activo);
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ chats: this.chats }, null, 1));
    } catch (err) {
      this.log.warn('No pude guardar la configuración de chats:', err.message);
    }
  }
}

/** En grupos no mostramos números completos de tus contactos: solo los últimos 4 dígitos. */
export function maskNumbers(text) {
  return String(text || '').replace(/\(\+\d+(\d{4})\)/g, '(…$1)');
}

const ON = new Set(['activar', 'activa', 'on', 'encender', 'prender', 'si']);
const OFF = new Set(['desactivar', 'desactiva', 'off', 'apagar', 'no']);
const WHO_ALL = new Set(['todos', 'todo', 'todas', 'cualquiera', 'otros', 'publico', 'todo el mundo']);
const WHO_ME = new Set(['yo', 'solo yo', 'mi', 'solo mi', 'privado']);

/**
 * deps:
 *   salas      instancia de Salas
 *   targets    { resolve(text, pendingOptions) }  (ver directory.js)
 *   describe   async (jid) => nombre del chat ("👥 Familia", "Juan (+549…)")
 *   send       async (jid, text)
 *   log
 * Devuelve handle(jid, text, { self, group }).
 */
export function createConfigCommand({ salas, targets, describe, send, log = console }) {
  const pendingOptions = new Map();

  return async function handleConfig(jid, text, { self = false, group = false } = {}) {
    const key = self ? 'yo' : jid;
    const shown = s => (group ? maskNumbers(s) : s);
    const args = String(text).trim().replace(/^!config\b\s*/i, '').trim();
    const [first = ''] = args.split(/\s+/);
    const sub = normalize(first);
    const rest = args.slice(first.length).trim();
    const chatLabel = self ? 'Tú (tu chat personal)' : await describe(jid);

    const status = () => {
      const sala = salas.get(key);
      return send(jid, T.configStatus({
        chatLabel: shown(chatLabel),
        self,
        sala,
        destLabel: sala?.destino ? shown(sala.destinoNombre || 'otro chat') : null
      }));
    };

    if (!sub || sub === 'estado' || sub === 'ayuda' || sub === 'help' || sub === 'menu') return status();

    if (ON.has(sub)) {
      if (self) return send(jid, T.configSelfAlwaysOn);
      salas.update(key, { activo: true, quien: salas.get(key)?.quien || 'todos', nombre: chatLabel });
      log.info(`⚙️ Bot activado en ${chatLabel}`);
      return status();
    }

    if (OFF.has(sub)) {
      if (self) return send(jid, T.configSelfAlwaysOn);
      salas.update(key, { activo: false, nombre: chatLabel });
      log.info(`⚙️ Bot desactivado en ${chatLabel}`);
      return status();
    }

    if (sub === 'quien' || sub === 'quienes' || sub === 'usuarios') {
      if (self) return send(jid, T.configSelfAlwaysOn);
      const who = normalize(rest);
      if (WHO_ALL.has(who)) salas.update(key, { quien: 'todos', nombre: chatLabel });
      else if (WHO_ME.has(who)) salas.update(key, { quien: 'yo', nombre: chatLabel });
      else return send(jid, 'Escribe *!config quien todos* (cualquiera del chat) o *!config quien yo* (solo tú).');
      return status();
    }

    if (sub === 'destino' || sub === 'salida' || sub === 'enviar' || sub === 'mandar') {
      if (!rest) return status();
      let result;
      try {
        result = await targets.resolve(rest, pendingOptions.get(jid) || null);
      } catch (err) {
        log.error('Error buscando el chat de destino:', err.message);
        result = { kind: 'error', message: 'No pude buscar ese chat. Prueba con el número con código de país.' };
      }
      if (result.kind === 'error') return send(jid, `😕 ${result.message}`);
      if (result.kind === 'options') {
        pendingOptions.set(jid, result.options);
        return send(jid, T.configTargetOptions(result.options.map(o => ({ ...o, label: shown(o.label) }))));
      }
      pendingOptions.delete(jid);
      const here = result.kind === 'self' || isSelfTarget(rest) || result.jid === jid;
      if (here) salas.update(key, { destino: null, destinoNombre: null, nombre: chatLabel });
      else salas.update(key, { destino: result.jid, destinoNombre: result.label, nombre: chatLabel });
      log.info(`⚙️ Stickers de ${chatLabel} → ${here ? 'el mismo chat' : result.label}`);
      return status();
    }

    if (sub === 'ver' || sub === 'lista' || sub === 'chats' || sub === 'todo') {
      const entries = salas.active().map(([, v]) => ({
        label: shown(v.nombre || 'chat'),
        quien: v.quien,
        destLabel: v.destino ? shown(v.destinoNombre || 'otro chat') : null
      }));
      const personal = salas.get('yo');
      return send(jid, T.configList(entries, personal?.destino ? shown(personal.destinoNombre) : null));
    }

    await send(jid, `No conozco *!config ${first}*.`);
    return status();
  };
}
