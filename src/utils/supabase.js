/**
 * supabase.js — Cliente y operaciones de base de datos
 * Reemplaza npoint.io para usuarios y añade memoria de streams
 */

const { createClient } = require('@supabase/supabase-js');
const logger = require('./logger');
const { madridDateKey } = require('./stream-session');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY;
const CHANNEL_NAME = process.env.CHANNEL || 'parlusorum';

if (SUPABASE_URL) logger.info('💾 Supabase configurado');

let supabase = null;

function getClient() {
  if (!supabase) {
    if (!SUPABASE_URL || !SUPABASE_KEY) {
      logger.warn('⚠️ SUPABASE_URL o SUPABASE_KEY no configurados.');
      return null;
    }
    supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
      db: { schema: 'public' },
    });
  }
  return supabase;
}

// Privacidad: quita de la caché y cancela los guardados diferidos de estos usuarios (si no, reaparecerían en la tabla)
function forgetUserInCache(userIds) {
  for (const id of userIds || []) {
    const key = String(id);
    if (pendingSaves.has(key)) {
      clearTimeout(pendingSaves.get(key));
      pendingSaves.delete(key);
    }
    if (usersCache) delete usersCache[key];
  }
}

// Solo para tests: inyecta un cliente falso y vacía las cachés
function setClientForTests(fake) {
  supabase = fake;
  usersCache = null;
  cacheLastLoaded = 0;
  for (const t of pendingSaves.values()) clearTimeout(t);
  pendingSaves.clear();
}

// ─── USUARIOS ────────────────────────────────────────────────────────────────

// Cache local para no hacer queries en cada mensaje
let usersCache = null;
let cacheLastLoaded = 0;
const CACHE_TTL = 5 * 60 * 1000; // 5 minutos

async function loadUsers() {
  // Cache vigente
  if (usersCache && Date.now() - cacheLastLoaded < CACHE_TTL) return usersCache;

  const db = getClient();
  if (!db) {
    usersCache = usersCache || {};
    return usersCache;
  }

  try {
    // Supabase corta en 1000 filas por petición: paginar con range()
    const PAGE = 1000;
    const rows = [];
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await db
        .from('users')
        .select('*')
        .order('user_id')
        .range(from, from + PAGE - 1);
      if (error) throw error;
      rows.push(...(data || []));
      if (!data || data.length < PAGE) break;
    }

    // Convertir array a objeto keyed por user_id (compatible con el código existente)
    usersCache = {};
    for (const row of rows) {
      usersCache[row.user_id] = {
        username: row.username,
        firstSeen: row.first_seen,
        lastSeen: row.last_seen,
        messageCount: row.message_count,
        achievements: row.achievements || [],
      };
    }
    cacheLastLoaded = Date.now();
    logger.info(`✅ Usuarios cargados desde Supabase (${Object.keys(usersCache).length})`);
    return usersCache;
  } catch (e) {
    logger.error(`Error cargando usuarios desde Supabase: ${e.message}`);
    return usersCache || {};
  }
}

// Debounce para no saturar Supabase con cada mensaje
const pendingSaves = new Map();

async function saveUser(userId, userData) {
  // Actualizar cache inmediatamente
  if (usersCache) usersCache[userId] = userData;

  // Debounce por usuario — 3 segundos
  if (pendingSaves.has(userId)) clearTimeout(pendingSaves.get(userId));
  pendingSaves.set(
    userId,
    setTimeout(async () => {
      pendingSaves.delete(userId);
      const db = getClient();
      if (!db) return;

      try {
        const { error } = await db.from('users').upsert(
          {
            user_id: userId,
            username: userData.username,
            first_seen: userData.firstSeen,
            last_seen: userData.lastSeen,
            message_count: userData.messageCount || 0,
            achievements: userData.achievements || [],
          },
          { onConflict: 'user_id' },
        );

        if (error) throw error;
      } catch (e) {
        logger.error(`Error guardando usuario ${userId}: ${e.message}`);
      }
    }, 3000),
  );
}

// Compatibilidad con el sistema antiguo — saveUsers recibe el objeto completo
async function saveUsers(data) {
  usersCache = data;
  // Guardar todos los usuarios modificados
  for (const [userId, userData] of Object.entries(data)) {
    await saveUser(userId, userData);
  }
}

// ─── SESIONES DE STREAM ───────────────────────────────────────────────────────

let currentSessionId = null;

async function startStreamSession(game) {
  const db = getClient();
  if (!db) return null;

  try {
    const { data, error } = await db
      .from('stream_sessions')
      .insert({
        started_at: new Date().toISOString(),
        game: game || null,
      })
      .select()
      .single();

    if (error) throw error;
    currentSessionId = data.id;
    logger.info(`📺 Sesión de stream iniciada: ID ${currentSessionId}`);
    return currentSessionId;
  } catch (e) {
    logger.error(`Error iniciando sesión: ${e.message}`);
    return null;
  }
}

async function endStreamSession(stats) {
  const db = getClient();
  if (!db || !currentSessionId) return;

  try {
    const { error } = await db
      .from('stream_sessions')
      .update({
        ended_at: new Date().toISOString(),
        duration_minutes: stats.durationMinutes || 0,
        game: stats.game || null,
        peak_viewers: stats.peakViewers || 0,
        total_messages: stats.totalMessages || 0,
        death_count: stats.deathCount || 0,
        top_commands: stats.topCommands || {},
      })
      .eq('id', currentSessionId);

    if (error) throw error;
    logger.info(`📺 Sesión de stream cerrada: ID ${currentSessionId}`);
  } catch (e) {
    logger.error(`Error cerrando sesión: ${e.message}`);
  }
}

function getCurrentSessionId() {
  return currentSessionId;
}

// ─── MUERTES DE LA SESIÓN ─────────────────────────────────────────────────────
// Usa stream_sessions.death_count (ya existe): se escribe con retardo y se lee al arrancar.

const DEATHS_SAVE_DELAY_MS = 3000;
const SESSION_MATCH_TOLERANCE_MS = 10 * 60 * 1000;
let _deathsTimer = null;

function saveSessionDeaths(count) {
  clearTimeout(_deathsTimer);
  _deathsTimer = setTimeout(async () => {
    const db = getClient();
    if (!db || !currentSessionId) return;
    try {
      const { error } = await db.from('stream_sessions').update({ death_count: count }).eq('id', currentSessionId);
      if (error) throw error;
    } catch (e) {
      logger.warn(`Muertes no persistidas: ${e.message}`);
    }
  }, DEATHS_SAVE_DELAY_MS);
  _deathsTimer.unref?.();
}

// Jefes de la sesión: columna stream_sessions.boss_count (migración 008), mismo guardado diferido
let _bossTimer = null;
let _bossWarned = false;

function saveSessionBosses(count) {
  clearTimeout(_bossTimer);
  _bossTimer = setTimeout(async () => {
    const db = getClient();
    if (!db || !currentSessionId) return;
    try {
      const { error } = await db.from('stream_sessions').update({ boss_count: count }).eq('id', currentSessionId);
      if (error) throw error;
    } catch (e) {
      if (!_bossWarned) {
        _bossWarned = true;
        logger.warn(`Jefes no persistidos (¿falta la migración 008?): ${e.message}`);
      }
    }
  }, DEATHS_SAVE_DELAY_MS);
  _bossTimer.unref?.();
}

// Tras restoreOpenSession(): jefes de la sesión recuperada (0 si no hay)
async function restoreSessionBosses() {
  const db = getClient();
  if (!db || !currentSessionId) return 0;
  try {
    const { data, error } = await db.from('stream_sessions').select('boss_count').eq('id', currentSessionId).single();
    if (error) throw error;
    return data?.boss_count || 0;
  } catch (e) {
    logger.warn(`Jefes no recuperados: ${e.message}`);
    return 0;
  }
}

// Juego y jefes de las sesiones con jefes anotados (base de !boss <juego>)
async function getSessionsBossesByGame() {
  const db = getClient();
  if (!db) return [];
  try {
    const { data, error } = await db
      .from('stream_sessions')
      .select('id, game, boss_count')
      .not('game', 'is', null)
      .gt('boss_count', 0)
      .limit(1000);
    if (error) throw error;
    return data || [];
  } catch (e) {
    logger.error(`Error obteniendo jefes por juego: ${e.message}`);
    return [];
  }
}

// Sesión abierta (sin ended_at) más reciente que empezó con el stream en curso
function pickOpenSession(rows, streamStartedAtMs) {
  if (!Number.isFinite(streamStartedAtMs)) return null;
  return (
    (rows || [])
      .filter((r) => !r.ended_at && new Date(r.started_at).getTime() >= streamStartedAtMs - SESSION_MATCH_TOLERANCE_MS)
      .sort((a, b) => new Date(b.started_at) - new Date(a.started_at))[0] || null
  );
}

// Al arrancar con el stream en directo: recupera la sesión abierta y devuelve sus muertes (o null)
async function restoreOpenSession(streamStartedAtMs) {
  const db = getClient();
  if (!db) return null;
  try {
    const { data, error } = await db
      .from('stream_sessions')
      .select('id, started_at, ended_at, death_count')
      .is('ended_at', null)
      .order('started_at', { ascending: false })
      .limit(5);
    if (error) throw error;
    const row = pickOpenSession(data, streamStartedAtMs);
    if (!row) return null;
    currentSessionId = row.id;
    logger.info(`📺 Sesión de stream recuperada: ID ${row.id} (${row.death_count || 0} muertes)`);
    return row.death_count || 0;
  } catch (e) {
    logger.warn(`Sesión abierta no recuperada: ${e.message}`);
    return null;
  }
}

// ─── NARRATIVA DE LA SESIÓN ───────────────────────────────────────────────────
// Columna stream_sessions.narrative (jsonb). Misma escritura diferida que las muertes.

const NARRATIVE_SAVE_DELAY_MS = 3000;
let _narrativeTimer = null;
let _narrativeWarned = false;

function saveSessionNarrative(events) {
  clearTimeout(_narrativeTimer);
  _narrativeTimer = setTimeout(async () => {
    const db = getClient();
    if (!db || !currentSessionId) return;
    try {
      const { error } = await db.from('stream_sessions').update({ narrative: events }).eq('id', currentSessionId);
      if (error) throw error;
    } catch (e) {
      if (!_narrativeWarned) {
        _narrativeWarned = true;
        logger.warn(`Narrativa no persistida (¿falta la columna narrative?): ${e.message}`);
      }
    }
  }, NARRATIVE_SAVE_DELAY_MS);
  _narrativeTimer.unref?.();
}

// Tras restoreOpenSession(): lee la narrativa de la sesión recuperada ([] si no hay)
async function restoreSessionNarrative() {
  const db = getClient();
  if (!db || !currentSessionId) return [];
  try {
    const { data, error } = await db.from('stream_sessions').select('narrative').eq('id', currentSessionId).single();
    if (error) throw error;
    return Array.isArray(data?.narrative) ? data.narrative : [];
  } catch (e) {
    logger.warn(`Narrativa no recuperada: ${e.message}`);
    return [];
  }
}

// Juego y muertes de todas las sesiones con muertes anotadas (base de !muertes <juego>)
async function getSessionsDeathsByGame() {
  const db = getClient();
  if (!db) return [];
  try {
    const { data, error } = await db
      .from('stream_sessions')
      .select('id, game, death_count')
      .not('game', 'is', null)
      .gt('death_count', 0)
      .limit(1000);
    if (error) throw error;
    return data || [];
  } catch (e) {
    logger.error(`Error obteniendo muertes por juego: ${e.message}`);
    return [];
  }
}

// Número de sesiones de stream de un juego (la actual incluida); null si no hay base de datos o falla
async function countSessionsOfGame(game) {
  const db = getClient();
  if (!db || !game) return null;
  try {
    const { count, error } = await db
      .from('stream_sessions')
      .select('id', { count: 'exact', head: true })
      .eq('game', game);
    if (error) throw error;
    return Number.isInteger(count) ? count : null;
  } catch (e) {
    logger.warn(`Sesiones del juego no consultadas: ${e.message}`);
    return null;
  }
}

// Muertes y juego de las últimas sesiones cerradas (base del récord de muertes)
async function getRecentSessionDeaths(limit = 10) {
  const db = getClient();
  if (!db) return [];

  try {
    const { data, error } = await db
      .from('stream_sessions')
      .select('game, death_count')
      .not('ended_at', 'is', null)
      .order('started_at', { ascending: false })
      .limit(limit);

    if (error) throw error;
    return data || [];
  } catch (e) {
    logger.error(`Error obteniendo muertes previas: ${e.message}`);
    return [];
  }
}

// ─── MEMORIA DEL CANAL ────────────────────────────────────────────────────────

async function saveStreamMemory(memoryData) {
  const db = getClient();
  if (!db) return;

  try {
    const { error } = await db.from('stream_memory').insert({
      session_id: currentSessionId,
      stream_date: memoryData.streamDate || madridDateKey(),
      game: memoryData.game || null,
      summary: memoryData.summary || null,
      highlights: memoryData.highlights || [],
      recurring_phrases: memoryData.recurringPhrases || [],
      active_users: [], // privacidad: ya no se guardan nicks (nunca se leían)
    });

    if (error) throw error;
    logger.info(`🧠 Memoria del stream guardada`);
  } catch (e) {
    logger.error(`Error guardando memoria: ${e.message}`);
  }
}

// Obtener los últimos N streams para inyectar en el prompt de la IA
async function getRecentStreamMemory(limit = 5) {
  const db = getClient();
  if (!db) return [];

  try {
    const { data, error } = await db
      .from('stream_memory')
      .select('*')
      .order('created_at', { ascending: false }) // varios directos el mismo día: el más reciente primero
      .limit(limit);

    if (error) throw error;
    return data || [];
  } catch (e) {
    logger.error(`Error obteniendo memoria: ${e.message}`);
    return [];
  }
}

// ─── HIGHLIGHTS ───────────────────────────────────────────────────────────────

async function saveHighlight(triggerMessages, markerId, description) {
  const db = getClient();
  if (!db) return null;

  try {
    const { error } = await db.from('stream_highlights').insert({
      session_id: currentSessionId,
      trigger_messages: [], // privacidad: ya no se guardan mensajes literales del chat
      marker_id: markerId || null,
      description: description || null,
    });
    return { error: error || null };
  } catch (e) {
    return { error: e };
  }
}

// ─── ESTADÍSTICAS DEL CANAL ──────────────────────────────────────────────────

let channelStatsCache = null;

async function getChannelStats() {
  const db = getClient();
  if (!db) return null;
  try {
    const { data, error } = await db.from('channel_stats').select('*').eq('id', 1).single();
    if (error) throw error;
    channelStatsCache = data;
    return data;
  } catch (e) {
    logger.error(`Error obteniendo channel_stats: ${e.message}`);
    return channelStatsCache;
  }
}

async function incrementChannelStat(field, delta = 1) {
  const db = getClient();
  if (!db) return;
  try {
    const current = channelStatsCache || (await getChannelStats()) || { total_wins: 0, total_losses: 0 };
    const updated = {
      id: 1,
      total_wins: current.total_wins || 0,
      total_losses: current.total_losses || 0,
      updated_at: new Date().toISOString(),
    };
    updated[field] = Math.max(0, (updated[field] || 0) + delta);
    channelStatsCache = { ...updated };
    const { error } = await db.from('channel_stats').upsert(updated, { onConflict: 'id' });
    if (error) throw error;
  } catch (e) {
    logger.error(`Error incrementando ${field}: ${e.message}`);
  }
}

// ─── TOKENS ──────────────────────────────────────────────────────────────────

// Los campos undefined no se serializan, así que el upsert solo toca las columnas recibidas.
async function saveTokens({ broadcaster_token, broadcaster_refresh_token, bot_token, bot_refresh_token }) {
  const db = getClient();
  if (!db) return;
  try {
    const { error } = await db.from('channel_config').upsert(
      {
        id: 'broadcaster',
        broadcaster_token,
        broadcaster_refresh_token,
        bot_token,
        bot_refresh_token,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'id' },
    );
    if (error) throw error;
    logger.info('💾 Tokens persistidos en Supabase');
  } catch (e) {
    logger.error(`Error guardando tokens: ${e.message}`);
  }
}

async function loadTokens() {
  const db = getClient();
  if (!db) return null;
  try {
    const { data, error } = await db
      .from('channel_config')
      .select('broadcaster_token, broadcaster_refresh_token, bot_token, bot_refresh_token')
      .eq('id', 'broadcaster')
      .single();
    if (error) return null;
    return data;
  } catch (e) {
    logger.error(`Error cargando tokens: ${e.message}`);
    return null;
  }
}

// ─── MIGRACIÓN DESDE NPOINT ───────────────────────────────────────────────────

/**
 * Si hay datos en npoint.io y Supabase está vacío, migra automáticamente.
 * Se ejecuta una sola vez al arrancar.
 */
async function migrateFromNpoint() {
  const NPOINT_ID = process.env.NPOINT_BIN_ID;
  if (!NPOINT_ID) return;

  const db = getClient();
  if (!db) return;

  try {
    // Comprobar si ya hay usuarios en Supabase
    const { count, error: countError } = await db.from('users').select('*', { count: 'exact', head: true });

    if (countError) throw countError;
    if (count > 0) {
      logger.info(`💾 Supabase ya tiene ${count} usuarios. Migracion no necesaria.`);
      return;
    }

    // Cargar desde npoint
    logger.info('🔄 Migrando usuarios desde npoint.io a Supabase...');
    const res = await fetch(`https://api.npoint.io/${NPOINT_ID}`);
    const data = await res.json();

    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      logger.warn('npoint vacio o formato invalido, nada que migrar.');
      return;
    }

    const rows = Object.entries(data).map(([userId, userData]) => ({
      user_id: userId,
      username: userData.username || 'unknown',
      first_seen: userData.firstSeen || new Date().toISOString(),
      last_seen: userData.lastSeen || new Date().toISOString(),
      message_count: userData.messageCount || 0,
      achievements: userData.achievements || [],
    }));

    if (rows.length === 0) return;

    const { error } = await db.from('users').insert(rows);
    if (error) throw error;

    logger.info(`✅ Migracion completada: ${rows.length} usuarios movidos a Supabase`);
    // Invalidar cache para que se carguen desde Supabase
    usersCache = null;
    cacheLastLoaded = 0;
  } catch (e) {
    logger.error(`Error en migracion npoint→Supabase: ${e.message}`);
  }
}

// ─── COOLDOWNS PERSISTENTES ───────────────────────────────────────────────────

async function loadActiveCooldowns() {
  const db = getClient();
  if (!db) return {};
  try {
    const { data, error } = await db
      .from('cooldowns')
      .select('key, expires_at')
      .gt('expires_at', new Date().toISOString());
    if (error) throw error;
    const result = {};
    for (const row of data || []) {
      result[row.key] = new Date(row.expires_at).getTime();
    }
    return result;
  } catch (e) {
    logger.error(`loadActiveCooldowns: ${e.message}`);
    return {};
  }
}

function persistCooldown(key, expiresAt) {
  const db = getClient();
  if (!db) return;
  db.from('cooldowns')
    .upsert({ key, expires_at: new Date(expiresAt).toISOString() }, { onConflict: 'key' })
    .then(({ error }) => {
      if (error) logger.warn(`persistCooldown ${key}: ${error.message}`);
    })
    .catch(() => {});
}

function deleteCooldown(key) {
  const db = getClient();
  if (!db) return;
  db.from('cooldowns')
    .delete()
    .eq('key', key)
    .then(({ error }) => {
      if (error) logger.warn(`deleteCooldown ${key}: ${error.message}`);
    })
    .catch(() => {});
}

// ─── MEMORIA FACTUAL DE USUARIOS ─────────────────────────────────────────────
// Identificada por user_id de Twitch (nunca por nick). El nick vive solo en users.username.

const FACT_CONFLICT = 'user_id,channel,fact_type';

function saveUserFact(userId, factType, value) {
  const db = getClient();
  if (!db || !userId) return;
  db.from('user_facts')
    .upsert(
      {
        user_id: String(userId),
        channel: CHANNEL_NAME,
        fact_type: factType,
        value: String(value),
        updated_at: new Date().toISOString(),
      },
      { onConflict: FACT_CONFLICT },
    )
    .then(({ error }) => {
      if (error) logger.warn(`saveUserFact ${factType}: ${error.message}`);
    })
    .catch(() => {});
}

async function getUserFacts(userId) {
  const db = getClient();
  if (!db || !userId) return [];
  try {
    const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await db
      .from('user_facts')
      .select('fact_type, value')
      .eq('user_id', String(userId))
      .eq('channel', CHANNEL_NAME)
      .gte('updated_at', cutoff);
    if (error) throw error;
    return data || [];
  } catch (e) {
    logger.error(`getUserFacts: ${e.message}`);
    return [];
  }
}

// Contador acumulado (sin la caducidad de 30 días de getUserFacts). Devuelve el nuevo total o null sin Supabase/error.
// Lectura+escritura sin atomicidad: seguro porque solo hay una trivia activa a la vez.
async function incrementUserCounter(userId, factType) {
  const db = getClient();
  if (!db || !userId) return null;
  try {
    const id = String(userId);
    const { data, error } = await db
      .from('user_facts')
      .select('value')
      .eq('user_id', id)
      .eq('channel', CHANNEL_NAME)
      .eq('fact_type', factType)
      .maybeSingle();
    if (error) throw error;
    const next = (parseInt(data?.value, 10) || 0) + 1;
    const { error: upErr } = await db.from('user_facts').upsert(
      {
        user_id: id,
        channel: CHANNEL_NAME,
        fact_type: factType,
        value: String(next),
        updated_at: new Date().toISOString(),
      },
      { onConflict: FACT_CONFLICT },
    );
    if (upErr) throw upErr;
    return next;
  } catch (e) {
    logger.warn(`incrementUserCounter ${factType}: ${e.message}`);
    return null;
  }
}

// Lee un contador acumulado sin la caducidad de 30 días de getUserFacts. 0 sin Supabase/error.
async function getUserCounter(userId, factType) {
  const db = getClient();
  if (!db || !userId) return 0;
  try {
    const { data, error } = await db
      .from('user_facts')
      .select('value')
      .eq('user_id', String(userId))
      .eq('channel', CHANNEL_NAME)
      .eq('fact_type', factType)
      .maybeSingle();
    if (error) throw error;
    return parseInt(data?.value, 10) || 0;
  } catch (e) {
    logger.warn(`getUserCounter ${factType}: ${e.message}`);
    return 0;
  }
}

// Top N por contador (value es texto: se ordena en JS). [{ userId, username, count }]; el nick sale de users
async function getCounterLeaderboard(factType, limit) {
  const db = getClient();
  if (!db) return [];
  try {
    const { data, error } = await db
      .from('user_facts')
      .select('user_id, value')
      .eq('channel', CHANNEL_NAME)
      .eq('fact_type', factType);
    if (error) throw error;
    const top = (data || [])
      .filter((r) => r.user_id)
      .map((r) => ({ userId: r.user_id, count: parseInt(r.value, 10) || 0 }))
      .filter((r) => r.count > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, limit);
    if (!top.length) return [];
    const { data: users, error: uErr } = await db
      .from('users')
      .select('user_id, username')
      .in(
        'user_id',
        top.map((r) => r.userId),
      );
    if (uErr) throw uErr;
    const names = new Map((users || []).map((u) => [u.user_id, u.username]));
    return top
      .filter((r) => names.get(r.userId))
      .map((r) => ({ ...r, username: String(names.get(r.userId)).toLowerCase() }));
  } catch (e) {
    logger.warn(`getCounterLeaderboard ${factType}: ${e.message}`);
    return [];
  }
}

// ─── CADUCIDAD DE DATOS (la llama privacy/retention.js) ───────────────────────

const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

// Usuarios sin actividad desde usersBefore: se borran con todos sus hechos y contadores.
// Hechos que no son contadores: se borran al pasar factsBefore. Devuelve { users, facts }.
async function purgeInactiveUsers({ usersBefore, factsBefore }) {
  const db = getClient();
  if (!db) return { users: 0, facts: 0 };
  let users = 0;
  let facts = 0;
  const { data, error } = await db.from('users').select('user_id').lt('last_seen', usersBefore);
  if (error) throw error;
  const ids = (data || []).map((r) => r.user_id);
  for (const part of chunk(ids, 100)) {
    const f = await db.from('user_facts').delete({ count: 'exact' }).in('user_id', part);
    if (f.error) throw f.error;
    facts += f.count || 0;
    const u = await db.from('users').delete({ count: 'exact' }).in('user_id', part);
    if (u.error) throw u.error;
    users += u.count || 0;
    if (usersCache) for (const id of part) delete usersCache[id];
  }
  const stale = await db
    .from('user_facts')
    .delete({ count: 'exact' })
    .neq('fact_type', 'trivia_wins')
    .lt('updated_at', factsBefore);
  if (stale.error) throw stale.error;
  facts += stale.count || 0;
  const orphan = await db
    .from('user_facts')
    .delete({ count: 'exact' })
    .eq('fact_type', 'trivia_wins')
    .lt('updated_at', usersBefore);
  if (orphan.error) throw orphan.error;
  facts += orphan.count || 0;
  return { users, facts };
}

async function deleteQualityLogBefore(isoDate) {
  const db = getClient();
  if (!db) return 0;
  const { error, count } = await db.from('quality_log').delete({ count: 'exact' }).lt('created_at', isoDate);
  if (error) throw error;
  return count || 0;
}

async function deleteExpiredCooldowns(isoDate) {
  const db = getClient();
  if (!db) return 0;
  const { error, count } = await db.from('cooldowns').delete({ count: 'exact' }).lt('expires_at', isoDate);
  if (error) throw error;
  return count || 0;
}

// ─── LORE APRENDIDO ──────────────────────────────────────────────────────────

async function getLoreRows(statuses) {
  const db = getClient();
  if (!db) return [];
  try {
    let q = db.from('channel_lore').select('*').eq('channel', CHANNEL_NAME);
    if (statuses?.length) q = q.in('status', statuses);
    const { data, error } = await q.order('id', { ascending: true });
    if (error) throw error;
    return data || [];
  } catch (e) {
    logger.error(`getLoreRows: ${e.message}`);
    return [];
  }
}

// rows sin id: el conflicto (channel, term_key) decide si inserta o actualiza
async function upsertLoreRows(rows) {
  const db = getClient();
  if (!db || !rows.length) return false;
  try {
    const { error } = await db.from('channel_lore').upsert(
      rows.map((r) => ({ ...r, channel: CHANNEL_NAME })),
      { onConflict: 'channel,term_key' },
    );
    if (error) throw error;
    return true;
  } catch (e) {
    logger.error(`upsertLoreRows: ${e.message}`);
    return false;
  }
}

// Devuelve la fila actualizada, null si no existe o no estaba en un estado permitido
async function updateLoreStatus(id, status, fromStatuses, approver = null) {
  const db = getClient();
  if (!db) return null;
  const patch = { status };
  if (status === 'active') {
    patch.missed_streams = 0;
    patch.needs_approval = false;
    patch.approved_by = approver ? String(approver).slice(0, 50) : 'mod';
    patch.approved_at = new Date().toISOString();
  }
  const { data, error } = await db
    .from('channel_lore')
    .update(patch)
    .eq('id', id)
    .eq('channel', CHANNEL_NAME)
    .in('status', fromStatuses)
    .select()
    .maybeSingle();
  if (error) throw error;
  return data;
}

// ─── REGISTRO DE CHAT ─────────────────────────────────────────────────────────
// Lanzan si falla: chatlog.js decide qué hacer (reencolar, avisar); nunca llegan al bot.

async function insertChatLog(rows) {
  const db = getClient();
  if (!db) throw new Error('Supabase no configurado');
  let { error } = await db.from('chat_log').insert(rows);
  // Migraciones 006/010/012 sin aplicar: guardar el chat sin las columnas nuevas antes que perderlo
  for (const col of ['threaded', 'reply_parent_login', 'user_id']) {
    if (error && new RegExp(col).test(error.message || '')) {
      rows = rows.map(({ [col]: _omit, ...rest }) => rest);
      ({ error } = await db.from('chat_log').insert(rows));
    }
  }
  if (error) throw error;
}

// Todas las filas de una sesión por orden de hora (páginas de 1000)
async function getSessionChatLog(sessionId) {
  const db = getClient();
  if (!db || !sessionId) return [];
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db
      .from('chat_log')
      .select('*')
      .eq('session_id', sessionId)
      .order('created_at', { ascending: true })
      .range(from, from + 999);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// ─── REGISTRO DE CALIDAD (30 días; ver privacy/quality-log.js) ───────────────

async function insertQualityLog(rows) {
  const db = getClient();
  if (!db) throw new Error('Supabase no configurado');
  const { error } = await db.from('quality_log').insert(rows);
  if (error) throw error;
}

// Sesiones con chat guardado de antes de olderThan y sin resumen en quality_log
async function getSessionsWithoutQualityLog(olderThan) {
  const db = getClient();
  if (!db) return [];
  const { data, error } = await db
    .from('chat_log')
    .select('session_id')
    .lt('created_at', olderThan)
    .not('session_id', 'is', null)
    .limit(5000);
  if (error) throw error;
  const ids = [...new Set((data || []).map((r) => r.session_id))];
  if (!ids.length) return [];
  const done = await db.from('quality_log').select('session_id').eq('kind', 'summary').in('session_id', ids);
  if (done.error) throw done.error;
  const have = new Set((done.data || []).map((r) => r.session_id));
  return ids.filter((id) => !have.has(id));
}

// Devuelve cuántas filas borró
async function deleteChatLogBefore(isoDate) {
  const db = getClient();
  if (!db) return 0;
  const { error, count } = await db.from('chat_log').delete({ count: 'exact' }).lt('created_at', isoDate);
  if (error) throw error;
  return count || 0;
}

// ─── REGISTRO DE MODERACIÓN (30 días; ver moderation/bot-detector.js) ────────

async function insertModerationLog(row) {
  const db = getClient();
  if (!db) return false;
  const { error } = await db.from('moderation_log').insert(row);
  if (error) throw error;
  return true;
}

// Últimas entradas (más recientes primero); kinds opcional
async function getModerationLog({ limit = 10, kinds = null, sinceIso = null } = {}) {
  const db = getClient();
  if (!db) return [];
  let q = db.from('moderation_log').select('*');
  if (kinds) q = q.in('kind', kinds);
  if (sinceIso) q = q.gte('created_at', sinceIso);
  const { data, error } = await q.order('created_at', { ascending: false }).limit(limit);
  if (error) throw error;
  return data || [];
}

async function deleteModerationLogBefore(isoDate) {
  const db = getClient();
  if (!db) return 0;
  const { error, count } = await db.from('moderation_log').delete({ count: 'exact' }).lt('created_at', isoDate);
  if (error) throw error;
  return count || 0;
}

// ─── ESTADO DEL BOT (silencio, BRB, contadores) ──────────────────────────────

// Sin tabla (migración 009 sin aplicar) o sin Supabase: devuelve null / no guarda, nunca lanza
async function saveBotState(value) {
  const db = getClient();
  if (!db) return false;
  try {
    const { error } = await db
      .from('bot_state')
      .upsert({ key: 'main', value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
    if (error) throw error;
    return true;
  } catch (e) {
    logger.warn(`Estado del bot no guardado: ${e.message}`);
    return false;
  }
}

async function loadBotState() {
  const db = getClient();
  if (!db) return null;
  try {
    const { data, error } = await db.from('bot_state').select('value').eq('key', 'main').maybeSingle();
    if (error) throw error;
    return data?.value || null;
  } catch (e) {
    logger.warn(`Estado del bot no cargado: ${e.message}`);
    return null;
  }
}

module.exports = {
  saveBotState,
  loadBotState,
  countSessionsOfGame,
  insertChatLog,
  getSessionChatLog,
  insertQualityLog,
  getSessionsWithoutQualityLog,
  deleteChatLogBefore,
  insertModerationLog,
  getModerationLog,
  deleteModerationLogBefore,
  getLoreRows,
  upsertLoreRows,
  updateLoreStatus,
  getClient,
  loadUsers,
  saveUsers,
  saveUser,
  startStreamSession,
  endStreamSession,
  getCurrentSessionId,
  saveSessionDeaths,
  saveSessionBosses,
  restoreSessionBosses,
  getSessionsBossesByGame,
  restoreOpenSession,
  saveSessionNarrative,
  restoreSessionNarrative,
  getSessionsDeathsByGame,
  pickOpenSession,
  getRecentSessionDeaths,
  saveStreamMemory,
  getRecentStreamMemory,
  saveHighlight,
  migrateFromNpoint,
  getChannelStats,
  incrementChannelStat,
  saveTokens,
  loadTokens,
  loadActiveCooldowns,
  persistCooldown,
  deleteCooldown,
  saveUserFact,
  getUserFacts,
  incrementUserCounter,
  getUserCounter,
  getCounterLeaderboard,
  purgeInactiveUsers,
  deleteQualityLogBefore,
  deleteExpiredCooldowns,
  forgetUserInCache,
  setClientForTests,
};
