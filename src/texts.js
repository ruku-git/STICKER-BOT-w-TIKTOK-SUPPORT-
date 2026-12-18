// Todos los mensajes que el bot escribe en el chat.

const ICON = { image: '🖼️', gif: '🎞️', video: '🎬', audio: '🎵' };
const NAME = { image: 'Imagen', gif: 'GIF', video: 'Video', audio: 'Audio' };

export function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function shortName(name) {
  if (!name) return '';
  return name.length > 28 ? `${name.slice(0, 25)}…` : name;
}

export function itemLine(item, maxSeconds) {
  const parts = [`${item.n}. ${ICON[item.kind]} ${NAME[item.kind]}`];
  if (item.fileName) parts[0] += ` «${shortName(item.fileName)}»`;
  if (item.kind !== 'image') parts.push(fmtDuration(item.duration));
  if (item.kind === 'video') parts.push(item.hasAudio ? '🔊 con audio' : '🔇 sin audio');
  let line = parts.join(' · ');
  if (item.kind === 'audio') line += ' _(sonido para otro sticker)_';
  else if (item.kind !== 'image' && item.duration > maxSeconds + 0.5) line += ` _(se usan los primeros ${maxSeconds} s)_`;
  return line;
}

function failedLines(failed) {
  if (!failed.length) return [];
  return [
    '',
    ...failed.map(f => `⚠️ No pude usar ${f.fileName ? `«${shortName(f.fileName)}»` : 'un archivo'}: ${f.error}`)
  ];
}

export function listMessage(ready, failed, maxSeconds, targetInfo = null, who = null) {
  const visuals = ready.filter(i => i.kind !== 'audio');
  const withOwnAudio = visuals.filter(i => i.hasAudio);
  const silentVisuals = visuals.filter(i => !i.hasAudio);
  const audios = ready.filter(i => i.kind === 'audio');
  const total = ready.length;

  const lines = [
    `📦 ${who ? `*${who}*, recibí` : '*Recibí'} ${total} ${total === 1 ? 'archivo' : 'archivos'}${who ? ':' : ':*'}`,
    '',
    ...ready.map(i => itemLine(i, maxSeconds)),
    ...failedLines(failed),
    '',
    '*¿Cuáles quieres con audio?* Responde:'
  ];

  let todos = '• *todos* – todos los que puedan llevar sonido';
  if (audios.length === 1 && silentVisuals.length) {
    todos += withOwnAudio.length
      ? ` (los que no tienen sonido propio, con el audio ${audios[0].n})`
      : ` (con el audio ${audios[0].n})`;
  }
  lines.push(todos);
  lines.push('• *ninguno* – todos sin audio');

  if (withOwnAudio.length && visuals.length > 1) {
    const ex = withOwnAudio.slice(0, 2).map(i => i.n).join(',');
    lines.push(`• *${ex}* – solo ${ex.includes(',') ? 'esos' : 'ese'} con audio, el resto sin audio`);
  }

  const soundSources = [...audios, ...withOwnAudio];
  const pairTarget = silentVisuals[0] || visuals.find(v => v !== soundSources[0]);
  const pairSource = audios[0] || soundSources.find(s => s !== pairTarget);
  if (pairTarget && pairSource && pairTarget !== pairSource) {
    lines.push(`• *${pairTarget.n}+${pairSource.n}* – el ${pairTarget.n} con el sonido del ${pairSource.n}`);
  }
  if (visuals.length > 1) {
    lines.push(`• *-${visuals[visuals.length - 1].n}* – no hacer el ${visuals[visuals.length - 1].n}`);
  }
  lines.push('• *cancelar* – descartar todo');
  if (targetInfo?.owner) {
    lines.push('', targetInfo.label
      ? `📤 *Se mandan a: ${targetInfo.label}*. Para que lleguen aquí: *para mí*.`
      : '📤 Se mandan aquí. Para otro chat agrega *para* y el nombre, número o grupo, ej: *todos para Juan*.');
  } else if (targetInfo?.label) {
    lines.push('', `📤 Los stickers se mandan a *${targetInfo.label}*.`);
  }
  lines.push('', '_Puedes seguir mandando archivos y actualizo la lista._');
  return lines.join('\n');
}

export const currentTarget = label => (label
  ? `📤 Los stickers van a *${label}*. Escribe *para mí* para que lleguen aquí.`
  : '📤 Los stickers llegan aquí. Para otro chat escribe *para* y el nombre, número o grupo.');

// ---------- TikTok ----------

export const tiktokSearching = '🔎 Buscando stickers en los comentarios de ese TikTok… (tarda unos segundos)';

export function tiktokFoundInComments(items, scanned) {
  const stickers = items.filter(i => i.type === 'sticker').length;
  const images = items.length - stickers;
  const parts = [stickers && `${stickers} ${stickers === 1 ? 'sticker' : 'stickers'}`, images && `${images} ${images === 1 ? 'imagen' : 'imágenes'}`].filter(Boolean).join(' y ');
  return `🎟️ Encontré ${parts} en ${scanned} comentarios. Los más votados primero:`;
}

export const tiktokNoneInComments = scanned => `😕 Leí ${scanned} comentarios y no encontré stickers ni imágenes. Puede que los comentarios estén cerrados.`;
export const tiktokLinkError = msg => `😕 No pude leer ese TikTok (${msg}). Revisa que el link sea de un video público.`;
export const tiktokBusy = '⏳ Todavía estoy importando stickers de TikTok, espera a que termine.';

export function tiktokChunkDone(ok, failed, remaining, destLabel) {
  const lines = [`✅ Listo: ${ok} ${ok === 1 ? 'sticker' : 'stickers'} de TikTok${destLabel ? ` enviados a *${destLabel}*` : ''}.`];
  if (failed) lines.push(`⚠️ ${failed} no se pudieron convertir.`);
  if (remaining) lines.push(`Quedan ${remaining}: escribe *más* para recibirlos.`);
  return lines.join('\n');
}

export const tiktokChatsOnlyOwner = 'Los chats de TikTok solo se pueden leer desde tu chat "Tú".';
export const tiktokChatsUnavailable = 'La lectura de chats de TikTok no está disponible en este bot.';
export const tiktokLoginOpening = '🖥️ Abrí una ventana de TikTok en la PC donde corre el bot. Inicia sesión ahí (tienes 5 minutos). Tu contraseña queda solo en esa ventana.';

export function tiktokLoginResult(status) {
  if (status === 'ya') return '✅ Ya tenías la sesión de TikTok iniciada. Escribe *!tiktok chats* para ver tus chats.';
  if (status === 'ok') return '✅ Sesión de TikTok lista. Escribe *!tiktok chats* para ver tus chats y *!tiktok vigilar* _nombre_ para que los stickers de ese chat te lleguen solos.';
  if (status === 'cerrada') return '❌ Se cerró la ventana antes de iniciar sesión. Escribe *!tiktok login* para intentarlo otra vez.';
  return '⌛ Pasaron 5 minutos sin iniciar sesión. Escribe *!tiktok login* para intentarlo otra vez.';
}

export const tiktokLoggedOut = '👋 Cerré la sesión de TikTok del bot y borré su ventana.';
export const tiktokNeedsLogin = '🔐 Primero inicia sesión en TikTok: escribe *!tiktok login*.';
export const tiktokListing = '🔎 Abriendo tus mensajes de TikTok…';
export const tiktokChatNeedsName = 'Dime qué chat: *!tiktok chat* _nombre_ (por ejemplo *!tiktok chat Juan*). Con *!tiktok chats* ves los nombres.';
export const tiktokReadingChat = name => `🔎 Leyendo tu chat de TikTok con *${name}*… (se abre una ventana en la PC, tarda hasta un minuto)`;
export const tiktokChatFound = (name, n) => `🎟️ Encontré ${n} ${n === 1 ? 'sticker' : 'stickers'} en tu chat con *${name}*:`;
export const tiktokChatNoStickers = name => `😕 No encontré stickers en tu chat con *${name}*. Si sabes que tiene, avísame: guardé una captura en datos/tiktok-debug para revisarlo.`;

export const tiktokWatchNeedsName = 'Dime qué chat vigilar: *!tiktok vigilar* _nombre_ (por ejemplo *!tiktok vigilar Juan*). Con *!tiktok chats* ves los nombres.';
export const tiktokWatchStarting = name => `🔎 Abriendo tu chat de TikTok con *${name}* en segundo plano…`;

export function tiktokWatching(chatName, destLabel) {
  return [
    `👀 Listo: estoy vigilando tu chat de TikTok con *${chatName}*.`,
    `Cada sticker nuevo que se mande ahí te llega ${destLabel ? `a *${destLabel}*` : 'aquí'} como sticker de WhatsApp. Lo que ya estaba en el chat no lo mando.`,
    'Para dejar de vigilarlo: *!tiktok parar*. Sigue activo aunque reinicies el bot.'
  ].join('\n');
}

export function tiktokUnavailable(chatName, n) {
  const what = n === 1 ? 'llegó un sticker' : `llegaron ${n} stickers`;
  return `⚠️ En tu chat de TikTok con *${chatName}* ${what} que la web de TikTok no muestra (pasa con algunos stickers personalizados), así que no lo puedo convertir. Si lo guardas como imagen o video y me lo mandas, lo hago sticker.`;
}

export const tiktokDestinationNeedsName = 'Dime a dónde mandar los stickers del chat vigilado: *!tiktok destino* _grupo, contacto o número_, o *!tiktok destino aquí* para que lleguen a "Tú".';
export const tiktokDestinationSet = label => (label
  ? `📤 Listo: los stickers del chat de TikTok vigilado van a *${label}*.`
  : '📤 Listo: los stickers del chat de TikTok vigilado llegan a tu chat "Tú".');

export function tiktokDestinationOptions(options) {
  return [
    '🔎 Encontré varios chats:',
    '',
    ...options.map((o, i) => `${i + 1}. ${o.label}`),
    '',
    `Responde *!tiktok destino 1*${options.length > 1 ? ', *!tiktok destino 2*…' : ''} según cuál sea.`
  ].join('\n');
}

export const tiktokWatchStopped = '⏹️ Dejé de vigilar el chat de TikTok y cerré la ventana oculta.';
export const tiktokWatchLoginProblem = '🔐 La sesión de TikTok se cerró y dejé de vigilar el chat. Escribe *!tiktok login* y después lo retomo solo.';
export const tiktokWatchError = msg => `⚠️ Estoy teniendo problemas para vigilar el chat de TikTok (${String(msg).split('\n')[0].slice(0, 120)}). Sigo intentando.`;

export function tiktokStatus(status, watchedName, destLabel) {
  if (status) {
    const mins = Math.round((Date.now() - status.since) / 60_000);
    return [
      `👀 Vigilando tu chat de TikTok con *${status.chatName || status.name}* desde hace ${mins} min.`,
      `Stickers enviados: ${status.sent}. Van ${destLabel ? `a *${destLabel}*` : 'a tu chat "Tú"'}.`,
      status.error ? `⚠️ Último problema: ${status.error.split('\n')[0].slice(0, 120)}` : ''
    ].filter(Boolean).join('\n');
  }
  if (watchedName) return `⏸️ Tengo guardado el chat *${watchedName}* pero ahora no lo estoy vigilando. Escribe *!tiktok vigilar ${watchedName}* para retomarlo.`;
  return 'No estoy vigilando ningún chat de TikTok. Escribe *!tiktok vigilar* _nombre_.';
}

export function tiktokChatList(names) {
  return ['💬 *Tus chats de TikTok:*', '', ...names.map(n => `• ${n}`), '', '*!tiktok vigilar* _nombre_ – cada sticker nuevo de ese chat te llega solo.', '*!tiktok chat* _nombre_ – trae los stickers que ya hay.'].join('\n');
}

export function tiktokHelp(isOwner) {
  return [
    '🎟️ *Stickers de TikTok*',
    '',
    '• *De los comentarios*: pega el link de un TikTok (en grupos: *!tiktok* _link_). Te mando los stickers e imágenes que la gente puso en los comentarios.',
    ...(isOwner
      ? [
        '• *Vigilar un chat*: *!tiktok vigilar* _nombre_. Cada sticker que se mande en ese chat de TikTok (de los dos lados) te llega solo, al instante. *!tiktok parar* lo detiene y *!tiktok estado* muestra cómo va.',
        '• *A dónde van*: *!tiktok destino* _grupo, contacto o número_ (o *aquí*). También junto: *!tiktok vigilar Juan para grupo Stickers*.',
        '• *Traer lo que ya hay*: *!tiktok chat* _nombre_ (los stickers recientes de ese chat).',
        '• *!tiktok login* la primera vez · *!tiktok chats* lista tus chats · *!tiktok salir* cierra la sesión.'
      ]
      : []),
    '• *más* – la siguiente tanda de stickers.'
  ].join('\n');
}

export function botOnline(activeChats) {
  return [
    '🤖 *Bot de stickers encendido.*',
    'Mándame imágenes, GIFs o videos aquí, o escribe *!config*.',
    activeChats ? `Activo además en ${activeChats} ${activeChats === 1 ? 'chat' : 'chats'} (*!config ver*).` : ''
  ].filter(Boolean).join('\n');
}

// ---------- !config ----------

const WHO_TEXT = {
  todos: 'cualquiera de este chat puede mandar archivos',
  yo: 'solo tú puedes usarlo'
};

export function configStatus({ chatLabel, self, sala, destLabel }) {
  const lines = ['⚙️ *Bot de stickers – configuración*', '', `*Chat:* ${chatLabel}`];
  if (self) lines.push('*Estado:* ✅ siempre activo aquí (solo tú)');
  else if (sala?.activo) lines.push(`*Estado:* ✅ activo — ${WHO_TEXT[sala.quien] || WHO_TEXT.todos}`);
  else lines.push('*Estado:* ❌ apagado — el bot no responde en este chat');
  lines.push(`*Los stickers van a:* ${destLabel || 'este mismo chat'}`);
  lines.push('', '*Comandos* (solo tú puedes usarlos):');
  if (!self) {
    lines.push('• *!config activar* · *!config desactivar*');
    lines.push('• *!config quien todos* – cualquiera del chat puede usarlo');
    lines.push('• *!config quien yo* – solo tú');
  }
  lines.push('• *!config destino aquí* – los stickers quedan en este chat');
  lines.push('• *!config destino* _grupo, contacto o número_ – mandarlos a otro chat');
  lines.push('• *!config ver* – todos los chats donde está activo');
  return lines.join('\n');
}

export const configSelfAlwaysOn = 'Tu chat "Tú" siempre está activo y solo tú lo usas. Aquí solo se puede cambiar el destino: *!config destino* _grupo o contacto_.';

export function configTargetOptions(options) {
  return [
    '🔎 Encontré varios chats:',
    '',
    ...options.map((o, i) => `${i + 1}. ${o.label}`),
    '',
    `Responde *!config destino 1*${options.length > 1 ? ', *!config destino 2*…' : ''} según cuál sea.`
  ].join('\n');
}

export function configList(entries, personalDest) {
  const lines = ['⚙️ *Dónde está activo el bot*', '', `• Tú (chat personal) → ${personalDest || 'Tú'}`];
  for (const e of entries) {
    lines.push(`• ${e.label} — ${e.quien === 'yo' ? 'solo tú' : 'todos'} → ${e.destLabel || 'el mismo chat'}`);
  }
  if (!entries.length) lines.push('', 'Para que otros lo usen, escribe *!config activar* en ese grupo o chat.');
  return lines.join('\n');
}

export function targetOptions(options) {
  return [
    '🔎 Encontré varios chats:',
    '',
    ...options.map((o, i) => `${i + 1}. ${o.label}`),
    '',
    `Responde *para 1*${options.length > 1 ? `, *para 2*…` : ''} según cuál sea.`
  ].join('\n');
}

export function targetSet(label, waitingForSelection) {
  const head = label
    ? `📤 Listo, los stickers van a *${label}* hasta que me digas otra cosa (*para mí* para volver aquí).`
    : '📤 Listo, los stickers llegan aquí.';
  return waitingForSelection ? `${head}\n\nAhora dime cuáles quieres con audio (o *todos*).` : head;
}

export function onlyAudiosMessage(ready, failed) {
  return [
    `🎵 Recibí ${ready.length === 1 ? 'un audio' : `${ready.length} audios`}, pero un sticker necesita imagen, GIF o video.`,
    ...failedLines(failed),
    '',
    'Mándame también la imagen o el video y te pregunto con qué audio lo quieres.'
  ].join('\n');
}

export const failedNotice = failed => failedLines(failed).join('\n').trim();

export function nothingUsableMessage(failed) {
  return ['😕 No pude usar ninguno de los archivos.', ...failedLines(failed), '', 'Acepto imágenes, GIFs, videos y audios.'].join('\n');
}

export function workingMessage(count, withAudio, destLabel = null, who = null) {
  const what = count === 1 ? 'tu sticker' : `${count} stickers`;
  const audio = withAudio === 0 ? '' : withAudio === count ? (count === 1 ? ' con audio' : ', todos con audio') : ` (${withAudio} con audio)`;
  return `⏳ ${who ? `*${who}*, haciendo` : 'Haciendo'} ${what}${audio}${destLabel ? ` → se mandan a *${destLabel}*` : ''}…`;
}

export function doneMessage(ok, okAudio, errors, destLabel = null) {
  const lines = [];
  if (ok > 0) {
    const audio = okAudio ? ` (${okAudio} con audio 🔊)` : '';
    const where = destLabel ? ` enviados a *${destLabel}*` : '';
    lines.push(`✅ Listo: ${ok} ${ok === 1 ? 'sticker' : 'stickers'}${audio}${where}.`);
  }
  for (const e of errors) lines.push(`⚠️ El ${e.n} no se pudo hacer: ${e.message}`);
  if (okAudio) lines.push('_Toca el sticker para escuchar el sonido._');
  return lines.join('\n');
}

export const selectionError = error => `${error}\n\nResponde por ejemplo *todos*, *ninguno*, *1,3* o *1+4*. Escribe *lista* para ver los archivos otra vez.`;
export const cancelled = '🗑️ Listo, descarté los archivos.';
export const expired = minutes => `⌛ Pasaron ${minutes} min sin respuesta y descarté los archivos. Mándalos otra vez cuando quieras.`;
export const busy = '⏳ Todavía estoy haciendo los stickers anteriores. Los archivos nuevos los pongo en una lista aparte.';
export const stillDownloading = '⏳ Todavía estoy revisando los archivos, dame un momento…';
export const nothingPending = 'No tengo archivos pendientes. Mándame imágenes, GIFs o videos.';

export function helpMessage(maxSeconds, canChooseTarget = false, group = false, tiktok = false) {
  return [
    '🤖 *Bot de stickers con audio*',
    '',
    `Mándame imágenes, GIFs o videos (uno o varios a la vez). Te muestro la lista de lo que recibí y me dices cuáles quieres con audio.${group ? ' Cada persona del grupo tiene su propia lista.' : ''}`,
    '',
    '🔊 *Audio*: los videos pueden llevar su propio sonido. Para ponerle sonido a una imagen o GIF, manda también un audio o una nota de voz y responde por ejemplo *1+3* (el sticker 1 con el sonido del 3).',
    '',
    '*Respuestas:* *todos* · *ninguno* · *1,3* · *1-3* · *1+4* · *todos menos 2* · *-2* (no hacer el 2)',
    `*Comandos:* *lista* · *cancelar* · *${group ? '!ayuda' : 'ayuda'}*`,
    ...(canChooseTarget
      ? [
        '',
        '📤 *Mandarlos a otro chat*: *para Juan*, *para grupo Familia* o *para 5493811234567*. También junto con la respuesta: *todos para Juan*. Se mantiene hasta que escribas *para mí* (o 30 min sin usar el bot). *destino* muestra a dónde van.',
        '',
        '⚙️ *Que otros lo usen*: escribe *!config* en un grupo o chat para activarlo ahí y elegir a dónde van los stickers.'
      ]
      : []),
    ...(tiktok
      ? ['', `🎟️ *TikTok*: ${group ? '*!tiktok* _link_' : 'pega el link de un TikTok'} y te mando los stickers de sus comentarios.${canChooseTarget ? ' Para los de tus chats: *!tiktok* (ayuda).' : ''}`]
      : []),
    '',
    `📏 De los videos se usan los primeros ${maxSeconds} s.`,
    'ℹ️ Los stickers con sonido solo suenan en las versiones más nuevas de WhatsApp. Se reproducen al tocarlos.'
  ].join('\n');
}
