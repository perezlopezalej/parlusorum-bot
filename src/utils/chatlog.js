/**
 * chatlog.js — Registro del chat en Supabase (tabla chat_log)
 *
 * Los mensajes se acumulan en memoria (state.js) y se vuelcan por lotes cada
 * FLUSH_INTERVAL_MS o al llegar a FLUSH_BATCH. Un fallo de Supabase nunca
 * llega al bot: el lote vuelve a la cola (con tope) y se reintenta.
 *
 * El origen de cada mensaje del bot (dios_fua, cohost, hook...) viaja en un
 * AsyncLocalStorage: quien dispara la acción abre un contexto con runWithOrigin()
 * y client.say() lo recoge sin que cada llamada tenga que pasarlo.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const logger = require('./logger');
const { pushChatLog, takeChatLog, requeueChatLog, getChatLogSize } = require('./state');

const FLUSH_INTERVAL_MS = 10_000;
const FLUSH_BATCH = 50;
const RETENTION_MS = 24 * 60 * 60 * 1000; // el chat completo solo se conserva 24 h (ver docs/aviso-privacidad.md)
const MAX_MESSAGE_LEN = 500;

const als = new AsyncLocalStorage();

// ─── Contexto de origen ──────────────────────────────────────────────────────

// Ejecuta fn con un contexto nuevo; los say() hechos dentro (también tras await/timers) lo heredan
// opts.replyTo: { id, nick } del mensaje al que contesta el bot (respuestas en hilo, utils/reply-thread.js)
function runWithOrigin(origin, fn, opts = {}) {
  return als.run({ origin, model: null, usedTool: false, latencyMs: 0, aiCalls: 0, replyTo: opts.replyTo || null }, fn);
}

// Envuelve fn para que cada llamada (intervalos, callbacks) abra su propio contexto
function withOrigin(origin, fn) {
  return (...args) => runWithOrigin(origin, () => fn(...args));
}

// groq-utils anota cada petición: el modelo que respondió y la latencia acumulada
// kind: tipo de llamada del router. El modelo del registro es el que GENERÓ el texto: las llamadas de revisión y de selector
// ('review', 'pick') suman latencia pero no pisan el modelo (10-12: las menciones salían como 20b y el cohost como qwen).
const NON_GENERATOR_KINDS = new Set(['review', 'pick']);
function noteAiCall(model, latencyMs, kind) {
  const s = als.getStore();
  if (!s) return;
  if (!NON_GENERATOR_KINDS.has(kind)) s.model = model || s.model;
  s.latencyMs += Math.max(0, Math.round(latencyMs || 0));
  s.aiCalls++;
}

function noteTool(name) {
  const s = als.getStore();
  if (s && name === 'buscar_juego') s.usedTool = true;
}

// Metadatos del contexto actual, fusionados con los explícitos (estos ganan)
function currentMeta(explicit = {}) {
  const s = als.getStore();
  return {
    origin: explicit.origin || s?.origin || 'otro',
    model: explicit.model ?? s?.model ?? null,
    usedTool: explicit.usedTool ?? s?.usedTool ?? false,
    latencyMs: explicit.latencyMs ?? (s?.aiCalls ? s.latencyMs : null),
    replyTo: explicit.replyTo ?? s?.replyTo ?? null,
  };
}

// ─── Funciones puras ─────────────────────────────────────────────────────────

function buildRow({
  userId = null,
  username,
  message,
  isBot = false,
  origin = null,
  model = null,
  usedTool = false,
  latencyMs = null,
  sessionId = null,
  replyTo = null,
  threaded = false,
  at = new Date(),
}) {
  // Usuarios: login del autor del mensaje al que contestan. Bot: solo si salió en hilo (el texto ya no lleva la @arroba)
  const parent = replyTo && typeof replyTo === 'object' ? replyTo.nick : replyTo;
  const bothThreaded = isBot && threaded && !!parent;
  return {
    reply_parent_login: (!isBot || bothThreaded) && parent ? String(parent).toLowerCase().slice(0, 50) : null,
    threaded: bothThreaded,
    created_at: at.toISOString(),
    session_id: sessionId ?? null,
    user_id: !isBot && userId ? String(userId).slice(0, 30) : null,
    username: String(username || '?').slice(0, 50),
    message: String(message ?? '').slice(0, MAX_MESSAGE_LEN),
    is_bot: !!isBot,
    origin: isBot ? origin || 'otro' : null,
    model: isBot ? model || null : null,
    used_buscar_juego: isBot && !!usedTool,
    latency_ms: isBot && Number.isFinite(latencyMs) ? Math.round(latencyMs) : null,
  };
}

const pad2 = (n) => String(n).padStart(2, '0');

// Fecha local AAAA-MM-DD
function localDateStr(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// "HH:MM:SS  usuario: mensaje" y, si es del bot, "[origen]" tras el usuario
function formatLine(row) {
  const d = new Date(row.created_at);
  const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  // «↩» marca que el bot contestó en hilo (el texto ya no lleva la arroba)
  const tag = row.is_bot ? ` [${row.origin || 'otro'}${row.threaded ? ' ↩' : ''}]` : '';
  return `${time} ${row.username}${tag}: ${String(row.message).replace(/\r?\n/g, ' ')}`;
}

function formatChat(rows) {
  return rows.map(formatLine).join('\n') + (rows.length ? '\n' : '');
}

// Día local AAAA-MM-DD → [desde, hasta) en ISO; null si la fecha no es válida
function dayRange(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const from = new Date(y, mo - 1, d);
  if (from.getFullYear() !== y || from.getMonth() !== mo - 1 || from.getDate() !== d) return null;
  const to = new Date(y, mo - 1, d + 1);
  return { from: from.toISOString(), to: to.toISOString() };
}

function retentionCutoff(now = Date.now(), ms = RETENTION_MS) {
  return new Date(now - ms).toISOString();
}

// ¿Cae el día (AAAA-MM-DD, hora local) dentro de las últimas 24 h? Si sí, el chat completo aún existe.
function isWithinFullChatWindow(dateStr, now = Date.now()) {
  const range = dayRange(dateStr);
  return !!range && new Date(range.to).getTime() > now - RETENTION_MS;
}

// ¿Qué exportar? 'chat' (completo, solo existe 24 h) o 'quality' (registro de 30 días).
// Con fecha: según caiga en las últimas 24 h. Sin fecha (última sesión): según cuándo empezó.
function chooseExport({ dateStr = null, startedAt = null, now = Date.now() } = {}) {
  if (dateStr) return isWithinFullChatWindow(dateStr, now) ? 'chat' : 'quality';
  const t = new Date(startedAt).getTime();
  return Number.isFinite(t) && t > now - RETENTION_MS ? 'chat' : 'quality';
}

// ─── Escritura por lotes ─────────────────────────────────────────────────────

let timer = null;
let flushing = false;
let lastWarnAt = 0;

function isEnabled() {
  return !!(process.env.SUPABASE_URL && process.env.SUPABASE_KEY);
}

function currentSessionId() {
  try {
    return require('./supabase').getCurrentSessionId();
  } catch {
    return null;
  }
}

function enqueue(row) {
  if (!isEnabled()) return;
  try {
    if (pushChatLog(row) >= FLUSH_BATCH) flush().catch(() => {});
  } catch (e) {
    logger.warn(`chatlog: no se pudo encolar: ${e.message}`);
  }
}

// Nunca lanzan: el registro no puede afectar al flujo del chat
function logUserMessage(username, message, replyTo = null, userId = null) {
  try {
    enqueue(buildRow({ username, message, replyTo, userId, sessionId: currentSessionId() }));
  } catch {
    /* ignorado */
  }
}

function logBotMessage(username, message, explicit) {
  try {
    enqueue(
      buildRow({
        username,
        message,
        isBot: true,
        ...currentMeta(explicit),
        threaded: !!explicit?.threaded,
        sessionId: currentSessionId(),
      }),
    );
  } catch {
    /* ignorado */
  }
}

async function flush() {
  if (flushing || getChatLogSize() === 0) return;
  flushing = true;
  try {
    while (getChatLogSize() > 0) {
      const batch = takeChatLog(FLUSH_BATCH);
      try {
        await require('./supabase').insertChatLog(batch);
      } catch (e) {
        requeueChatLog(batch);
        // Un aviso cada 5 min como mucho, para no inundar el log si Supabase cae
        if (Date.now() - lastWarnAt > 5 * 60 * 1000) {
          lastWarnAt = Date.now();
          logger.warn(`chatlog: lote no guardado (${batch.length} msgs, se reintentará): ${e.message}`);
        }
        return;
      }
    }
  } finally {
    flushing = false;
  }
}

function start() {
  if (timer || !isEnabled()) return;
  timer = setInterval(() => flush().catch(() => {}), FLUSH_INTERVAL_MS);
  timer.unref?.();
  logger.info(
    `📝 Registro de chat activo (lotes cada ${FLUSH_INTERVAL_MS / 1000}s o ${FLUSH_BATCH} msgs, retención 24 h, la purga va en privacy/retention)`,
  );
}

module.exports = {
  runWithOrigin,
  withOrigin,
  noteAiCall,
  noteTool,
  currentMeta,
  logUserMessage,
  logBotMessage,
  flush,
  start,
  buildRow,
  formatLine,
  formatChat,
  dayRange,
  retentionCutoff,
  localDateStr,
  isWithinFullChatWindow,
  chooseExport,
  FLUSH_BATCH,
  RETENTION_MS,
};
