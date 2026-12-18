import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');

const DEFAULTS = {
  // "personal": el bot solo responde en tu chat contigo mismo ("Tú" / "Mensaje a ti mismo").
  // "publico": responde a cualquiera que le escriba por privado (para un número dedicado al bot).
  modo: 'personal',
  // Solo para modo "publico": si pones números (con código de país, sin +), solo ellos pueden usarlo.
  numerosPermitidos: [],
  permitirGrupos: false,
  paquete: 'Stickers con audio',
  autor: 'Bot de stickers',
  // "ajustar": imagen completa con bordes transparentes. "recortar": llena el cuadro y recorta.
  encuadre: 'ajustar',
  segundosMaximos: 10,
  // Peso máximo de los stickers animados. Más peso = más fps y calidad.
  pesoMaximoKB: 1000,
  // Cuántos stickers de TikTok manda por tanda (el resto con "más").
  tiktokMaximo: 20,
  // Segundos que espera tras el último archivo antes de mostrar la lista.
  esperaSegundos: 5,
  minutosParaExpirar: 15,
  maxMBPorArchivo: 64,
  // Si lo rellenas (ej. "5215512345678"), se vincula con código en vez de QR.
  numeroParaCodigo: '',
  debug: false
};

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function loadConfig() {
  let user = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch (err) {
      throw new Error(`config.json tiene un error de formato: ${err.message}`);
    }
  } else {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULTS, null, 2) + '\n');
  }
  const cfg = { ...DEFAULTS, ...user };
  cfg.modo = cfg.modo === 'publico' ? 'publico' : 'personal';
  cfg.encuadre = cfg.encuadre === 'recortar' ? 'recortar' : 'ajustar';
  cfg.segundosMaximos = clampNumber(cfg.segundosMaximos, 1, 30, DEFAULTS.segundosMaximos);
  cfg.pesoMaximoKB = clampNumber(cfg.pesoMaximoKB, 200, 2000, DEFAULTS.pesoMaximoKB);
  cfg.tiktokMaximo = Math.round(clampNumber(cfg.tiktokMaximo, 1, 100, DEFAULTS.tiktokMaximo));
  cfg.esperaSegundos = clampNumber(cfg.esperaSegundos, 1, 120, DEFAULTS.esperaSegundos);
  cfg.minutosParaExpirar = clampNumber(cfg.minutosParaExpirar, 1, 24 * 60, DEFAULTS.minutosParaExpirar);
  cfg.maxMBPorArchivo = clampNumber(cfg.maxMBPorArchivo, 1, 2048, DEFAULTS.maxMBPorArchivo);
  cfg.numerosPermitidos = (Array.isArray(cfg.numerosPermitidos) ? cfg.numerosPermitidos : [])
    .map(n => String(n).replace(/\D/g, ''))
    .filter(Boolean);
  cfg.numeroParaCodigo = String(cfg.numeroParaCodigo || '').replace(/\D/g, '');
  return cfg;
}
