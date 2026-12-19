const channelConfig = require('../../config/channel.json');
const logger = require('../utils/logger');
const { classifyGameMatch } = require('../utils/game-match');
const { detectGameChange } = require('../utils/narrative');
const { searchGame: searchIgdb, validIgdbId } = require('./igdb');

function getToken() {
  return (process.env.BROADCASTER_TOKEN || '').replace('oauth:', '');
}

function getHeaders() {
  return {
    'Client-ID': process.env.CLIENT_ID,
    Authorization: `Bearer ${getToken()}`,
  };
}

// ─── Token refresh ────────────────────────────────────────────────────────────

async function refreshBroadcasterToken() {
  const refreshToken = process.env.BROADCASTER_REFRESH_TOKEN;
  if (!refreshToken) {
    logger.error('🔴 BROADCASTER_REFRESH_TOKEN no configurado — regenera el token manualmente.');
    return false;
  }
  try {
    const res = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: process.env.CLIENT_ID,
        client_secret: process.env.CLIENT_SECRET,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      logger.error(
        `🔴 Refresh de BROADCASTER_TOKEN fallido (${res.status}: ${data.message || 'sin detalle'}) — regenera el token manualmente.`,
      );
      return false;
    }
    process.env.BROADCASTER_TOKEN = data.access_token;
    process.env.BROADCASTER_REFRESH_TOKEN = data.refresh_token || refreshToken;
    logger.info('🔄 BROADCASTER_TOKEN refrescado exitosamente.');
    const { saveTokens } = require('../utils/supabase');
    await saveTokens({
      broadcaster_token: data.access_token,
      broadcaster_refresh_token: data.refresh_token || refreshToken,
    }).catch((e) => logger.warn(`No se pudieron persistir tokens: ${e.message}`));
    return true;
  } catch (e) {
    logger.error(`Error en refreshBroadcasterToken: ${e.message}`);
    return false;
  }
}

async function helixFetch(url, options = {}) {
  const headers = { ...getHeaders(), ...(options.headers || {}) };
  let res = await fetch(url, { ...options, headers });
  if (res.status === 401) {
    const refreshed = await refreshBroadcasterToken();
    if (refreshed) {
      res = await fetch(url, { ...options, headers: { ...getHeaders(), ...(options.headers || {}) } });
    }
  }
  return res;
}

async function loadBroadcasterTokens() {
  const { loadTokens } = require('../utils/supabase');
  const tokens = await loadTokens().catch(() => null);
  if (!tokens) return;
  if (tokens.broadcaster_token) {
    process.env.BROADCASTER_TOKEN = tokens.broadcaster_token;
    logger.info('🔄 BROADCASTER_TOKEN cargado desde Supabase (más fresco que .env)');
  }
  if (tokens.broadcaster_refresh_token) {
    process.env.BROADCASTER_REFRESH_TOKEN = tokens.broadcaster_refresh_token;
  }
}

// ─── Token del bot (IRC) ──────────────────────────────────────────────────────

const BOT_TOKEN_MIN_REMAINING_S = 3600;

function stripOauth(token) {
  return (token || '').replace(/^oauth:/, '');
}

// Devuelve { valid, expiresIn, login } sin exponer el token.
async function validateBotToken(token = process.env.BOT_TOKEN) {
  const clean = stripOauth(token);
  if (!clean) return { valid: false, expiresIn: 0, login: null };
  try {
    const res = await fetch('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${clean}` } });
    if (!res.ok) return { valid: false, expiresIn: 0, login: null };
    const data = await res.json();
    return { valid: true, expiresIn: data.expires_in || 0, login: data.login || null };
  } catch (e) {
    logger.warn(`No se pudo validar BOT_TOKEN: ${e.message}`);
    return { valid: false, expiresIn: 0, login: null, networkError: true };
  }
}

async function refreshBotToken() {
  const refreshToken = process.env.BOT_REFRESH_TOKEN;
  if (!refreshToken) {
    logger.error('🔴 BOT_REFRESH_TOKEN no configurado — ejecuta scripts/get-bot-token.js para generar uno nuevo.');
    return false;
  }
  try {
    const res = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: process.env.CLIENT_ID,
        client_secret: process.env.CLIENT_SECRET,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.access_token) {
      logger.error(
        `🔴 Refresh de BOT_TOKEN fallido (${res.status}: ${data.message || 'sin detalle'}) — regenera el token con scripts/get-bot-token.js.`,
      );
      return false;
    }
    process.env.BOT_TOKEN = data.access_token;
    process.env.BOT_REFRESH_TOKEN = data.refresh_token || refreshToken;
    logger.info('🔄 BOT_TOKEN refrescado exitosamente.');
    const { saveTokens } = require('../utils/supabase');
    await saveTokens({
      bot_token: data.access_token,
      bot_refresh_token: data.refresh_token || refreshToken,
    }).catch((e) => logger.warn(`No se pudieron persistir tokens del bot: ${e.message}`));
    return true;
  } catch (e) {
    logger.error(`Error en refreshBotToken: ${e.message}`);
    return false;
  }
}

// Carga el refresh token (y el token) del bot desde Supabase si existen.
// Devuelve el token de Supabase para que el llamador decida cuál usar.
async function loadBotTokens() {
  const { loadTokens } = require('../utils/supabase');
  const tokens = await loadTokens().catch(() => null);
  if (!tokens) return null;
  if (tokens.bot_refresh_token) process.env.BOT_REFRESH_TOKEN = tokens.bot_refresh_token;
  return tokens.bot_token || null;
}

// Garantiza un BOT_TOKEN válido con al menos 1 h de vida; refresca si hace falta.
async function ensureBotToken() {
  const envToken = process.env.BOT_TOKEN;
  const dbToken = await loadBotTokens();
  for (const candidate of [dbToken, envToken]) {
    if (!candidate) continue;
    const v = await validateBotToken(candidate);
    if (v.valid) {
      process.env.BOT_TOKEN = candidate;
      if (v.expiresIn >= BOT_TOKEN_MIN_REMAINING_S) return true;
      break;
    }
  }
  return refreshBotToken();
}

// Refresca solo si el token actual caduca pronto o ya no es válido.
async function refreshBotTokenIfNeeded() {
  const v = await validateBotToken();
  if (v.networkError) return false;
  if (v.valid && v.expiresIn >= BOT_TOKEN_MIN_REMAINING_S) return true;
  return refreshBotToken();
}

// --- Estado del stream en tiempo real ---
let streamCache = null;
let lastStreamCheck = 0;
const STREAM_CACHE_TTL = 60 * 1000;

// Cambio de categoría: se compara el game_id de cada lectura de Helix con el anterior y se avisa a un único oyente (el cohost)
let lastSeenGame = null;
let gameChangeListener = null;
function onGameChange(fn) {
  gameChangeListener = fn;
}
function noteGame(gameId, name) {
  if (!gameId) return;
  const next = { gameId: String(gameId), name: name || null };
  const change = detectGameChange(lastSeenGame, next);
  lastSeenGame = next;
  if (!change) return;
  logger.info(`🎮 Cambio de juego: ${change.from || '?'} → ${change.to}`);
  try {
    gameChangeListener?.(change);
  } catch (e) {
    logger.warn(`Oyente de cambio de juego: ${e.message}`);
  }
}

async function getStreamInfo() {
  const now = Date.now();
  if (streamCache !== null && now - lastStreamCheck < STREAM_CACHE_TTL) {
    return streamCache;
  }

  try {
    const broadcasterId = channelConfig.broadcaster_id;
    const res = await helixFetch(`https://api.twitch.tv/helix/streams?user_id=${broadcasterId}`);
    const data = await res.json();
    const stream = data.data?.[0];

    streamCache = stream
      ? {
          live: true,
          viewers: stream.viewer_count || 0,
          game: stream.game_name || null,
          gameId: stream.game_id || null,
          title: stream.title || null,
          startedAt: stream.started_at || null,
          streamId: stream.id || null,
        }
      : { live: false, viewers: 0, game: null, gameId: null, title: null, startedAt: null, streamId: null };

    lastStreamCheck = now;
    if (stream) noteGame(streamCache.gameId, streamCache.game);
    return streamCache;
  } catch (e) {
    logger.error(`Error al obtener estado del stream: ${e.message}`);
    return streamCache || { live: false, viewers: 0, game: null };
  }
}

// --- Juego actual ---
let currentGameCache = null;
let lastGameCheck = 0;
const GAME_CACHE_TTL = 3 * 60 * 1000;

async function getCurrentGame() {
  const now = Date.now();
  if (streamCache?.live && streamCache?.game && now - lastStreamCheck < STREAM_CACHE_TTL) {
    return { game: streamCache.game, title: streamCache.title, gameId: streamCache.gameId || null };
  }
  if (currentGameCache && now - lastGameCheck < GAME_CACHE_TTL) {
    return currentGameCache;
  }

  try {
    const broadcasterId = channelConfig.broadcaster_id;
    const res = await helixFetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${broadcasterId}`);
    const data = await res.json();
    const channel = data.data?.[0];

    if (channel) {
      currentGameCache = {
        game: channel.game_name || null,
        title: channel.title || null,
        gameId: channel.game_id || null,
      };
      if (currentGameCache.game) {
        logger.info(`🎮 Juego actual: ${currentGameCache.game}`);
        // Ficha precalentada (con detalle): si las fuentes caen después, el juego actual sigue respondiendo. Con el igdb_id
        // de la categoría recién leída, no el del juego anterior que aún pueda estar en la caché del stream.
        const { game, gameId } = currentGameCache;
        getIgdbIdForGame(gameId)
          .then((igdbId) => lookupGameInfo(game, { detail: true, igdbId }))
          .catch(() => {});
      }
    }
    lastGameCheck = now;
    if (currentGameCache?.game) noteGame(currentGameCache.gameId, currentGameCache.game);
    return currentGameCache;
  } catch (e) {
    logger.error(`Error al obtener juego actual: ${e.message}`);
    return currentGameCache || { game: null };
  }
}

// --- Crear clip automático ---
async function createClip() {
  try {
    const broadcasterId = channelConfig.broadcaster_id;
    const res = await helixFetch(`https://api.twitch.tv/helix/clips?broadcaster_id=${broadcasterId}`, {
      method: 'POST',
    });
    const data = await res.json();
    const clip = data.data?.[0];
    if (clip?.edit_url) {
      const clipUrl = clip.edit_url.replace('/edit', '');
      logger.info(`📎 Clip creado: ${clipUrl}`);
      return clipUrl;
    }
    return null;
  } catch (e) {
    logger.error(`Error al crear clip: ${e.message}`);
    return null;
  }
}

// --- Info del juego (IGDB) ---
// 24h: los datos (géneros, fecha, estudio) son estables pero pueden actualizarse ocasionalmente
const GAME_INFO_TTL = 24 * 60 * 60 * 1000;
// La ficha del juego actual del stream dura más: así las fuentes caídas no dejan sin datos al juego que se está jugando
const CURRENT_GAME_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const gameInfoCache = new Map(); // valores: { data, ts, ttl }; clave: nombre, o `igdb:<id>` cuando se conoce el id de IGDB

// id de IGDB de cada categoría de Twitch (game_id → igdb_id): Helix lo da en GET /games. Los juegos no cambian de id, así que
// dura mucho; una categoría sin juego enlazado (id vacío) se reintenta antes.
const IGDB_ID_TTL = 7 * 24 * 60 * 60 * 1000;
const IGDB_ID_MISS_TTL = 60 * 60 * 1000;
const igdbIdCache = new Map(); // game_id → { id, ts }
const igdbIdCleanupInterval = setInterval(
  () => {
    const now = Date.now();
    for (const [key, c] of igdbIdCache)
      if (now - c.ts > (c.id ? IGDB_ID_TTL : IGDB_ID_MISS_TTL)) igdbIdCache.delete(key);
  },
  6 * 60 * 60 * 1000,
);
igdbIdCleanupInterval.unref();

// → id de IGDB de la categoría de Twitch, o null (sin enlace o Helix no responde: se busca por nombre).
// Las consultas simultáneas de la misma categoría comparten una sola petición.
const igdbIdInFlight = new Map();
function getIgdbIdForGame(gameId) {
  if (!gameId) return Promise.resolve(null);
  const key = String(gameId);
  const cached = igdbIdCache.get(key);
  if (cached && Date.now() - cached.ts <= (cached.id ? IGDB_ID_TTL : IGDB_ID_MISS_TTL))
    return Promise.resolve(cached.id);
  if (!igdbIdInFlight.has(key)) {
    const run = (async () => {
      try {
        const res = await helixFetch(`https://api.twitch.tv/helix/games?id=${encodeURIComponent(key)}`);
        if (!res.ok) return null;
        const data = await res.json();
        const id = validIgdbId(data.data?.[0]?.igdb_id);
        igdbIdCache.set(key, { id, ts: Date.now() });
        return id;
      } catch (e) {
        logger.warn(`No se pudo obtener el igdb_id de la categoría ${key}: ${e.message}`);
        return null;
      } finally {
        igdbIdInFlight.delete(key);
      }
    })();
    igdbIdInFlight.set(key, run);
  }
  return igdbIdInFlight.get(key);
}

const infoKey = (name, detail, igdbId) => `${igdbId ? `igdb:${igdbId}` : name}${detail ? '|detail' : ''}`;

// Purga entradas expiradas cada 6h para evitar memory leak de juegos que ya no se streamean
const gameCacheCleanupInterval = setInterval(
  () => {
    const now = Date.now();
    for (const [key, cached] of gameInfoCache) {
      if (now - cached.ts > (cached.ttl || GAME_INFO_TTL)) gameInfoCache.delete(key);
    }
  },
  6 * 60 * 60 * 1000,
);
gameCacheCleanupInterval.unref();

// detail=true recorta la descripción a 600 en vez de 300 (solo !dios_fua y la trivia lo usan).
// { info, error }: error=true solo si IGDB no pudo responder (5xx, timeout, respuesta ilegible);
// "no encontrado" es info null con error false.
// igdbId: el juego exacto de IGDB. Si no se pasa y el nombre es el del juego actual del stream, se toma el igdb_id de su
// categoría de Twitch; la búsqueda por nombre queda de respaldo. La caché es por id cuando se conoce.
// Si IGDB falla, sirve la ficha en caché aunque haya caducado.
async function lookupGameInfo(gameName, { detail = false, igdbId } = {}) {
  if (!gameName) return { info: null, error: false };
  const id = validIgdbId(igdbId !== undefined ? igdbId : await currentIgdbIdFor(gameName));
  const cacheKey = infoKey(gameName, detail, id);
  const cached = gameInfoCache.get(cacheKey);
  if (cached && Date.now() - cached.ts <= (cached.ttl || GAME_INFO_TTL)) return { info: cached.data, error: false };

  let info = null;
  let answered = false;
  try {
    info = await searchIgdb(gameName, { detail, igdbId: id });
    answered = true;
  } catch (e) {
    logger.error(`Error IGDB: ${e.message}`);
  }

  if (info) {
    const current = currentGameName();
    const isCurrent =
      current &&
      (info.name.toLowerCase() === current.toLowerCase() || gameName.toLowerCase() === current.toLowerCase());
    gameInfoCache.set(cacheKey, {
      data: info,
      ts: Date.now(),
      ttl: isCurrent ? CURRENT_GAME_CACHE_TTL : GAME_INFO_TTL,
    });
    return { info, error: false };
  }
  if (answered) return { info: null, error: false };
  // Caducada o la ficha del juego actual (el nombre buscado puede ser una variante): mejor eso que nada
  if (cached) return { info: cached.data, error: false };
  const stale = staleCurrentGame(gameName, detail, id);
  return stale ? { info: stale, error: false } : { info: null, error: true };
}

// Juego actual del stream según las cachés de Helix (sin llamar a la API): { name, gameId } o null
// Si las dos cachés tienen juego, vale la más reciente: la del stream puede ser anterior a un cambio de categoría
function currentGame() {
  const fromStream = streamCache?.live && streamCache?.game;
  const fromChannel = currentGameCache?.game;
  if (fromStream && !(fromChannel && lastGameCheck > lastStreamCheck))
    return { name: streamCache.game, gameId: streamCache.gameId || null };
  if (fromChannel) return { name: currentGameCache.game, gameId: currentGameCache.gameId || null };
  return null;
}

function currentGameName() {
  return currentGame()?.name || null;
}

// igdb_id de la categoría actual si el nombre buscado es exactamente el del juego actual; null si no
async function currentIgdbIdFor(gameName) {
  const current = currentGame();
  if (!current?.gameId || current.name.toLowerCase() !== String(gameName).toLowerCase()) return null;
  return getIgdbIdForGame(current.gameId);
}

// Ficha en caché del juego actual si el nombre buscado es ese juego (p. ej. "phantom blade 0")
function staleCurrentGame(query, detail, igdbId = null) {
  const current = currentGameName();
  if (!current || classifyGameMatch(query, current) !== 'match') return null;
  const keys = [
    infoKey(current, detail, igdbId),
    infoKey(current, true, igdbId),
    infoKey(current, detail),
    infoKey(current, true),
  ];
  for (const key of keys) {
    const hit = gameInfoCache.get(key);
    if (hit) return hit.data;
  }
  return null;
}

async function getGameInfo(gameName, opts) {
  return (await lookupGameInfo(gameName, opts)).info;
}

// --- Seguidores ---
async function getFollowerCount(broadcasterId) {
  try {
    const res = await helixFetch(`https://api.twitch.tv/helix/channels/followers?broadcaster_id=${broadcasterId}`);
    const data = await res.json();
    return data.total ?? null;
  } catch (e) {
    logger.error(`Error al obtener seguidores: ${e.message}`);
    return null;
  }
}

// user_id de Twitch a partir del login (null si no existe o falla la consulta)
async function getUserIdByLogin(login) {
  const clean = String(login || '')
    .replace(/^@/, '')
    .trim()
    .toLowerCase();
  if (!/^\w{1,25}$/.test(clean)) return null;
  try {
    const res = await helixFetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(clean)}`);
    const data = await res.json();
    return data.data?.[0]?.id || null;
  } catch (e) {
    logger.warn(`getUserIdByLogin: ${e.message}`);
    return null;
  }
}

// created_at de varias cuentas (Helix GET /users, hasta 100 ids; sin scope). Devuelve Map id → Date, o null si falla.
async function getUsersCreatedAt(ids) {
  const list = [...new Set((ids || []).map(String).filter((i) => /^\d+$/.test(i)))].slice(0, 100);
  if (!list.length) return new Map();
  try {
    const res = await helixFetch(`https://api.twitch.tv/helix/users?${list.map((i) => `id=${i}`).join('&')}`);
    if (!res.ok) {
      logger.warn(`getUsersCreatedAt: ${res.status}`);
      return null;
    }
    const data = await res.json();
    const out = new Map();
    for (const u of data.data || []) {
      const t = Date.parse(u.created_at);
      if (Number.isFinite(t)) out.set(String(u.id), new Date(t));
    }
    return out;
  } catch (e) {
    logger.warn(`getUsersCreatedAt: ${e.message}`);
    return null;
  }
}

// --- Info del canal de un raider ---
async function getChannelInfo(username) {
  try {
    const userRes = await helixFetch(`https://api.twitch.tv/helix/users?login=${username}`);
    const userData = await userRes.json();
    const userId = userData.data?.[0]?.id;
    if (!userId) return null;

    const channelRes = await helixFetch(`https://api.twitch.tv/helix/channels?broadcaster_id=${userId}`);
    const channelData = await channelRes.json();
    return channelData.data?.[0] || null;
  } catch (e) {
    logger.error(`Error al obtener info del raider: ${e.message}`);
    return null;
  }
}

// --- Crear stream marker ---
// Requiere scope user:edit:broadcast en el broadcaster token
async function createStreamMarker(description = 'Momento epico') {
  const broadcasterId = channelConfig.broadcaster_id;
  try {
    const res = await helixFetch('https://api.twitch.tv/helix/streams/markers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: broadcasterId,
        description: description.slice(0, 140),
      }),
    });
    const data = await res.json();
    if (data.data && data.data[0] && data.data[0].id) {
      logger.info('Marker creado: ' + data.data[0].id + ' - ' + description);
      return data.data[0];
    }
    if (data.error) logger.warn('Marker error: ' + data.error + ' - ' + data.message);
    return null;
  } catch (e) {
    logger.error('Error al crear marker: ' + e.message);
    return null;
  }
}

module.exports = {
  onGameChange,
  getStreamInfo,
  getCurrentGame,
  createClip,
  createStreamMarker,
  getGameInfo,
  lookupGameInfo,
  getIgdbIdForGame,
  getFollowerCount,
  getChannelInfo,
  getUserIdByLogin,
  getUsersCreatedAt,
  refreshBroadcasterToken,
  loadBroadcasterTokens,
  validateBotToken,
  refreshBotToken,
  ensureBotToken,
  refreshBotTokenIfNeeded,
};
