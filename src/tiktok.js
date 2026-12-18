// Stickers de TikTok: saca los stickers e imágenes que la gente puso en los
// comentarios de un video, para convertirlos en stickers de WhatsApp.
//
// Usa el mismo servicio de comentarios que la web de TikTok
// (www.tiktok.com/api/comment/list). No es una API oficial: si TikTok la cambia,
// esto puede dejar de funcionar.
import fs from 'node:fs/promises';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BASE_HEADERS = {
  'User-Agent': UA,
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'es-AR,es;q=0.9,en;q=0.8'
};

const LINK_RE = /https?:\/\/(?:www\.|m\.|vm\.|vt\.)?tiktok\.com\/[^\s<>"']+/i;
const ID_RE = /\/(?:video|photo|v)\/(\d{8,25})/;

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Primer link de TikTok que aparezca en el texto (o null). */
export function findTikTokLink(text) {
  const m = String(text || '').match(LINK_RE);
  return m ? m[0].replace(/[).,!?]+$/, '') : null;
}

/** ID del video a partir del link (resuelve vm.tiktok.com / vt.tiktok.com). */
export async function resolveVideoId(url, { fetchImpl = fetch } = {}) {
  const direct = url.match(ID_RE);
  if (direct) return direct[1];
  const res = await fetchImpl(url, { redirect: 'follow', headers: { ...BASE_HEADERS, Accept: 'text/html' }, signal: AbortSignal.timeout(15_000) });
  const finalUrl = res.url || '';
  const fromUrl = finalUrl.match(ID_RE);
  if (fromUrl) return fromUrl[1];
  const html = await res.text().catch(() => '');
  const fromHtml = html.match(/"(?:itemId|aweme_id|id)":"(\d{15,25})"/) || html.match(ID_RE);
  if (fromHtml) return fromHtml[1];
  throw new Error('No encontré el video en ese link');
}

async function getJson(url, referer, fetchImpl) {
  const res = await fetchImpl(url, { headers: { ...BASE_HEADERS, Referer: referer }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`TikTok respondió ${res.status}`);
  return res.json();
}

/**
 * Lee comentarios (y respuestas) del video.
 * Devuelve { comments, total }.
 */
export async function fetchComments(videoId, { maxComments = 400, maxReplyThreads = 15, pageSize = 50, fetchImpl = fetch, delayMs = 300 } = {}) {
  const referer = `https://www.tiktok.com/video/${videoId}`;
  const comments = [];
  let cursor = 0;
  let total = 0;
  while (comments.length < maxComments) {
    const url = `https://www.tiktok.com/api/comment/list/?aid=1988&aweme_id=${videoId}&count=${pageSize}&cursor=${cursor}`;
    const json = await getJson(url, referer, fetchImpl);
    total = json.total || total;
    if (!Array.isArray(json.comments) || !json.comments.length) break;
    comments.push(...json.comments);
    if (!json.has_more) break;
    cursor = json.cursor;
    await sleep(delayMs);
  }

  // Respuestas: muchos stickers vienen como respuesta a otro comentario.
  const threads = comments
    .filter(c => c.reply_comment_total > 0)
    .sort((a, b) => (b.reply_comment_total || 0) - (a.reply_comment_total || 0))
    .slice(0, maxReplyThreads);
  const embedded = comments.flatMap(c => (Array.isArray(c.reply_comment) ? c.reply_comment.filter(Boolean) : []));
  comments.push(...embedded);
  for (const thread of threads) {
    try {
      const url = `https://www.tiktok.com/api/comment/list/reply/?aid=1988&item_id=${videoId}&comment_id=${thread.cid}&count=50&cursor=0`;
      const json = await getJson(url, referer, fetchImpl);
      if (Array.isArray(json.comments)) comments.push(...json.comments);
    } catch {
      // una respuesta que falla no corta el resto
    }
    await sleep(delayMs);
  }
  return { comments, total };
}

function urlsOf(container) {
  if (!container) return [];
  for (const key of ['high_resolution_url', 'mid_resolution_url', 'low_resolution_url']) {
    if (container[key]?.url_list?.length) return container[key].url_list;
  }
  return container.url_list || [];
}

/**
 * Stickers e imágenes de los comentarios, sin repetidos, los más votados primero.
 * Cada uno: { key, type: 'sticker' | 'imagen', urls, likes }
 */
export function extractMedia(comments) {
  const byKey = new Map();
  const add = (key, type, urls, likes) => {
    if (!key || !urls.length) return;
    const prev = byKey.get(key);
    if (prev) {
      prev.likes += likes;
      prev.uses += 1;
    } else {
      byKey.set(key, { key, type, urls: [...urls], likes, uses: 1 });
    }
  };
  for (const c of comments) {
    const likes = Number(c.digg_count) || 0;
    const st = c.cmt_sticker_struct;
    if (st) {
      const urls = [...urlsOf(st.animated_url), ...urlsOf(st.static_url)];
      add(`sticker:${st.id || st.animated_url?.high_resolution_url?.uri || urls[0]}`, 'sticker', urls, likes);
    }
    for (const img of c.image_list || []) {
      const origin = img.origin_url || img.image_url || img.crop_url;
      const urls = [...(origin?.url_list || []), ...(img.crop_url?.url_list || [])];
      add(`imagen:${origin?.uri || urls[0]}`, 'imagen', urls, likes);
    }
  }
  return [...byKey.values()].sort((a, b) => b.likes - a.likes || b.uses - a.uses);
}

/** Descarga un sticker/imagen (prueba cada URL hasta que una funcione). */
export async function downloadMedia(item, dest, { fetchImpl = fetch } = {}) {
  let lastError = null;
  for (const url of item.urls) {
    try {
      const res = await fetchImpl(url, { headers: { 'User-Agent': UA, Referer: 'https://www.tiktok.com/' }, signal: AbortSignal.timeout(20_000) });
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

/** Todo junto: link → { videoId, total, scanned, items }. */
export async function collectTikTokStickers(link, opts = {}) {
  const videoId = await resolveVideoId(link, opts);
  const { comments, total } = await fetchComments(videoId, opts);
  return { videoId, total, scanned: comments.length, items: extractMedia(comments) };
}
