// Interpreta la respuesta del usuario a "¿cuáles quieres con audio?".
//
// Ejemplos válidos:
//   todos            → todos los que pueden llevar audio lo llevan
//   ninguno          → todos sin audio
//   1 3   /  1,3     → solo el 1 y el 3 con audio
//   1-3              → del 1 al 3 con audio
//   2+5              → el sticker 2 con el audio del archivo 5
//   todos menos 3    → todos con audio salvo el 3 (que va sin audio)
//   -4  /  quitar 4  → no hacer sticker del 4

export function normalize(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[*_~`]/g, ' ')
    .trim();
}

const CANCEL = new Set(['cancelar', 'cancela', 'cancel', 'salir', 'borrar todo', 'olvidalo', 'descartar']);
const HELP = new Set(['ayuda', 'help', 'menu', 'comandos', 'como funciona', '/ayuda', '!ayuda', '/help', '!help', '/start', '.ayuda', '#ayuda']);
const LIST = new Set(['lista', 'ver', 'ver lista', 'archivos']);
const GO = new Set(['listo', 'ya', 'hazlos', 'hacer', 'dale']);

export const isCancel = text => CANCEL.has(normalize(text));
export const isHelp = text => HELP.has(normalize(text));
export const isList = text => LIST.has(normalize(text));
export const isGo = text => GO.has(normalize(text));

const ALL = new Set(['todos', 'todas', 'todo', 'si', 'all', 'sip', 'yes']);
const NONE = new Set(['ninguno', 'ninguna', 'nada', 'no', 'none', '0', 'mudo', 'mudos']);
const SILENT_MARK = new Set(['menos', 'excepto', 'salvo', 'sin']);
const EXCLUDE_MARK = new Set(['quitar', 'quita', 'quitale', 'saca', 'sacar', 'fuera', 'omitir', 'omite', 'descarta']);
const FILLER = new Set([
  'el', 'la', 'los', 'las', 'lo', 'solo', 'solamente', 'del', 'de', 'y', 'e', 'con', 'audio', 'audios',
  'sonido', 'quiero', 'porfa', 'por', 'favor', 'numero', 'numeros', 'num', 'sticker', 'stickers', 'que',
  'tambien', 'pls', 'please', 'nro', 'n', 'hazme', 'haz', 'pon', 'ponle', 'al', 'a'
]);

const KIND_NAME = { image: 'una imagen', gif: 'un GIF', video: 'un video sin sonido', audio: 'un audio' };

function tokenize(text) {
  return normalize(text)
    .replace(/\b(sin audio|sin sonido|sin son)\b/g, ' ninguno ')
    .replace(/#/g, ' ')
    .replace(/\s*\+\s*/g, '+')
    .replace(/(\d)\s*(-|a|al|hasta)\s*(\d)/g, '$1-$3')
    .replace(/(^|\s)-\s+(\d)/g, '$1-$2')
    .split(/[\s,;.]+/)
    .filter(Boolean);
}

/**
 * @param {string} text
 * @param {{n:number, kind:string, hasAudio:boolean}[]} items
 * @returns {{ok:true, plan:{item:object, audioSource:object|null}[]} | {ok:false, error:string}}
 */
export function parseSelection(text, items) {
  const byNumber = new Map(items.map(it => [it.n, it]));
  const visuals = items.filter(it => it.kind !== 'audio');
  const standaloneAudios = items.filter(it => it.kind === 'audio');
  const defaultAudio = standaloneAudios.length === 1 ? standaloneAudios[0] : null;
  const maxN = items.length ? Math.max(...items.map(it => it.n)) : 0;

  const tokens = tokenize(text);
  if (!tokens.length) return { ok: false, error: 'No entendí la respuesta.' };

  // choice: undefined = sin decidir, null = sin audio, item = fuente del audio, 'exclude' = no hacer
  const choice = new Map();
  let base = null; // 'all' | 'none' | null
  let mode = 'audio';
  let understoodSomething = false;

  const getItem = n => {
    const it = byNumber.get(n);
    if (!it) throw new Error(`No hay archivo ${n}. Tienes del 1 al ${maxN}.`);
    return it;
  };
  const requireVisual = it => {
    if (it.kind === 'audio') {
      const example = visuals[0] ? `*${visuals[0].n}+${it.n}*` : `*1+${it.n}*`;
      throw new Error(`El ${it.n} es un audio, no se puede convertir en sticker solo. Úsalo con un sticker, por ejemplo ${example}.`);
    }
    return it;
  };
  const ownOrDefault = it => {
    if (it.hasAudio) return it;
    if (defaultAudio) return defaultAudio;
    return undefined;
  };
  const range = (a, b) => {
    if (a > b) [a, b] = [b, a];
    const out = [];
    for (let i = a; i <= b; i += 1) out.push(i);
    return out;
  };

  try {
    for (const raw of tokens) {
      if (ALL.has(raw)) { base = 'all'; understoodSomething = true; continue; }
      if (NONE.has(raw)) { base = 'none'; understoodSomething = true; continue; }
      if (SILENT_MARK.has(raw)) { mode = 'silent'; continue; }
      if (EXCLUDE_MARK.has(raw)) { mode = 'exclude'; continue; }
      if (FILLER.has(raw)) continue;

      let token = raw;
      let tokenMode = mode;
      if (token.startsWith('-')) {
        tokenMode = 'exclude';
        token = token.slice(1);
      }
      const m = token.match(/^(\d+)(?:-(\d+))?(?:\+(\d+))?$/);
      if (!m) throw new Error(`No entendí "${raw}".`);
      understoodSomething = true;

      const from = Number(m[1]);
      const to = m[2] ? Number(m[2]) : from;
      const audioN = m[3] ? Number(m[3]) : null;
      const numbers = range(from, to);
      // En rangos (1-4) los audios sueltos se saltan en silencio.
      const isRange = numbers.length > 1;

      for (const n of numbers) {
        const it = getItem(n);
        if (isRange && it.kind === 'audio') continue;
        if (tokenMode === 'exclude') { choice.set(n, 'exclude'); continue; }
        requireVisual(it);
        if (tokenMode === 'silent') { choice.set(n, null); continue; }
        if (audioN !== null) {
          const src = getItem(audioN);
          if (!src.hasAudio) throw new Error(`El ${audioN} no tiene audio, no lo puedo usar como sonido.`);
          choice.set(n, src);
          continue;
        }
        const src = ownOrDefault(it);
        if (src === undefined) {
          if (isRange) { choice.set(n, null); continue; }
          const hint = standaloneAudios.length > 1
            ? ` Dime qué audio usar, por ejemplo *${n}+${standaloneAudios[0].n}*.`
            : ' Si quieres ponerle sonido, mándame también un audio o una nota de voz y usa *' + n + '+N*.';
          throw new Error(`El ${n} es ${KIND_NAME[it.kind] || 'un archivo sin sonido'}, no tiene audio propio.${hint}`);
        }
        choice.set(n, src);
      }
    }
  } catch (err) {
    return { ok: false, error: err.message };
  }

  if (!understoodSomething) return { ok: false, error: 'No entendí la respuesta.' };

  const plan = [];
  for (const it of visuals) {
    let c = choice.get(it.n);
    if (c === 'exclude') continue;
    if (c === undefined) {
      if (base === 'all') c = ownOrDefault(it) ?? null;
      else if (base === 'none') c = null;
      // Si solo dio números, lo que no nombró va sin audio.
      else c = null;
    }
    plan.push({ item: it, audioSource: c });
  }
  if (!plan.length) return { ok: false, error: 'Con esa selección no queda ningún sticker por hacer.' };
  return { ok: true, plan };
}

/** ¿Tiene sentido preguntar? Solo si algún sticker podría llevar audio. */
export function hasAudioChoice(items) {
  const visuals = items.filter(it => it.kind !== 'audio');
  if (!visuals.length) return false;
  return items.some(it => it.hasAudio);
}
