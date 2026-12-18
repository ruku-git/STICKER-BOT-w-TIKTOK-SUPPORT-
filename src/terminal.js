// Usar el bot desde la terminal (la ventana donde corre).
//
// Escribes lo mismo que en tu chat "Tú" de WhatsApp: respuestas (todos, 1,3…),
// para Juan, !config…, !tiktok… Para hacer stickers, arrastra archivos a la
// ventana (se pega su ruta) y pulsa Enter. Las respuestas del bot se ven aquí
// y los stickers te llegan a WhatsApp (a "Tú" o al destino que elijas).
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export const TERMINAL_JID = 'terminal';
export const TERMINAL_KEY = `${TERMINAL_JID}|yo`;

const MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  m4v: 'video/mp4', '3gp': 'video/3gpp', wmv: 'video/x-ms-wmv',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  flac: 'audio/flac', amr: 'audio/amr', wma: 'audio/x-ms-wma'
};

/**
 * Rutas de archivos en una línea (lo que pega la terminal al arrastrar archivos):
 *   "C:\Users\yo\Videos\mi video.mp4" C:\fotos\gato.jpg
 * Devuelve las rutas solo si TODO lo escrito son archivos que existen.
 */
export function parseFilePaths(rawLine, exists = p => fs.existsSync(p) && fs.statSync(p).isFile()) {
  // PowerShell pega "& 'C:\ruta'" al arrastrar un archivo.
  const line = String(rawLine).trim().replace(/^&\s+/, '');
  const tokens = [];
  const re = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let m;
  while ((m = re.exec(line))) tokens.push(m[1] || m[2] || m[3]);
  if (!tokens.length) return null;
  // Rutas sin comillas con espacios: probamos la línea entera.
  const whole = line.trim().replace(/^["']|["']$/g, '');
  if (tokens.length > 1 && !tokens.every(exists) && exists(whole)) return [whole];
  return tokens.every(exists) ? tokens : null;
}

export function mediaFromPath(file) {
  const ext = path.extname(file).slice(1).toLowerCase();
  const size = fs.statSync(file).size;
  return { type: 'document', mimetype: MIME_BY_EXT[ext] || 'application/octet-stream', fileName: path.basename(file), fileLength: size };
}

/** WhatsApp → terminal: *negrita* y _cursiva_ con colores ANSI. */
export function formatForTerminal(text) {
  return String(text)
    .replace(/\*([^*\n]+)\*/g, '\x1b[1m$1\x1b[22m')
    .replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!?:;])/g, '$1\x1b[3m$2\x1b[23m');
}

/**
 * Empieza a leer la terminal.
 * deps: { bot, configCommand, ctx: () => ({ route }), log, onQuit }
 */
export function startTerminal({ bot, configCommand, ctx = () => ({}), log = console, onQuit = () => process.exit(0) }) {
  if (!process.stdin.isTTY) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, prompt: '\x1b[36mbot>\x1b[0m ' });

  // Lo que escriben el bot y los registros aparece encima del renglón donde escribes.
  for (const method of ['log', 'info', 'warn', 'error']) {
    const original = console[method].bind(console);
    console[method] = (...args) => {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
      original(...args);
      rl.prompt(true);
    };
  }

  const print = text => console.log(`\n${formatForTerminal(text)}\n`);

  rl.on('line', async raw => {
    const line = raw.trim();
    if (!line) {
      rl.prompt();
      return;
    }
    try {
      if (/^(salir|exit|quit|cerrar bot)$/i.test(line)) {
        print('👋 Cerrando el bot…');
        onQuit();
        return;
      }
      const files = parseFilePaths(line);
      const context = { owner: true, group: false, who: null, ...ctx() };
      if (files) {
        for (const file of files) {
          log.info(`Archivo desde la terminal: ${path.basename(file)}`);
          bot.onMedia(TERMINAL_KEY, TERMINAL_JID, mediaFromPath(file), dest => fs.promises.copyFile(file, dest), context)
            .catch(err => log.error('No pude leer el archivo:', err.message));
        }
        return;
      }
      if (/^!config\b/i.test(line)) {
        await configCommand(TERMINAL_JID, line, { self: true, group: false });
        return;
      }
      const used = await bot.onText(TERMINAL_KEY, TERMINAL_JID, line, context);
      if (!used) print('No entendí. Escribe *ayuda* para ver qué puedo hacer, o arrastra archivos a esta ventana para hacer stickers.');
    } catch (err) {
      log.error('Error en la terminal:', err.message);
    } finally {
      rl.prompt();
    }
  });
  rl.on('SIGINT', () => onQuit());

  return {
    print,
    start() {
      print('⌨️  También puedes usar el bot desde aquí: escribe *ayuda*, comandos como *!tiktok estado* o *!config ver*, o arrastra archivos a esta ventana y pulsa Enter para hacer stickers. Los stickers te llegan a WhatsApp. *salir* cierra el bot.');
      rl.prompt();
    }
  };
}
