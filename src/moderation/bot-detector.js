'use strict';

/**
 * moderation/bot-detector.js — Señales de spam, SOLO REGISTRO (Fase 1). No banea, no expulsa y no avisa en el chat.
 *
 * Con el primer mensaje de cada usuario (desde que arrancó el bot) que no esté protegido (whitelist.js) y sea nuevo en
 * el canal, consulta a Twitch la fecha de creación de la cuenta (lotes de hasta 100) y evalúa las señales de signals.js.
 * Se guarda una entrada en `moderation_log` si hay una señal de contenido (enlace, promo o texto repetido);
 * con dos o más señales el nivel es `aviso`. `cuenta_nueva` sola no se guarda: solo cuenta en el log.
 * Los mods las ven con `!bots`. Interruptor: `bot_moderacion_modo` en channel.json ("registro" | "off").
 * No se guarda el texto del mensaje, solo el dominio del enlace.
 */

const channelConfig = require('../../config/channel.json');
const logger = require('../utils/logger');
const state = require('../utils/state');
const { protectionReason, staticReason } = require('./whitelist');
const { findLinks, hasPromo, isNewAccount, RepeatTracker, NEW_ACCOUNT_DAYS } = require('./signals');

const BATCH_DELAY_MS = 5000;
const MAX_BATCH_SIZE = 100;
const MAX_VERIFIED = 5000;
const MAX_NEW_ACCOUNTS = 2000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CONTENT_SIGNALS = new Set(['enlace_primer_mensaje', 'promo', 'texto_repetido']);

function addCapped(set, value, max) {
  set.add(value);
  if (set.size > max) set.delete(set.values().next().value);
}

// Guarda la entrada: memoria (para !bots sin Supabase), Supabase y log. Nunca lanza.
async function defaultRecord(entry) {
  state.pushModerationEntry({ ...entry, created_at: new Date().toISOString() });
  logger.info(`🛡️ Moderación [${entry.kind}] ${entry.username} (${entry.user_id}): ${entry.signals.join(', ')}`);
  try {
    await require('../utils/supabase').insertModerationLog(entry);
  } catch (e) {
    logger.warn(`Registro de moderación no guardado: ${e.message}`);
  }
}

function createDetector({
  mode = () => channelConfig.bot_moderacion_modo || 'registro',
  fetchCreatedAt = (ids) => require('../twitch/api').getUsersCreatedAt(ids),
  loadUsers = () => require('../utils/storage').loadUsers(),
  loadForgiven = async () => {
    const rows = await require('../utils/supabase').getModerationLog({
      kinds: ['perdon'],
      limit: 500,
      sinceIso: new Date(Date.now() - 30 * DAY_MS).toISOString(),
    });
    return rows.map((r) => r.user_id);
  },
  record = defaultRecord,
  now = Date.now,
  batchDelayMs = BATCH_DELAY_MS,
} = {}) {
  const verified = new Set(); // user_id ya evaluados
  const newAccounts = new Set(); // user_id con cuenta de menos de 7 días
  const tracker = new RepeatTracker();
  let pending = new Map();
  let timer = null;
  let forgivenLoaded = false;
  let inFlight = Promise.resolve();

  async function ensureForgiven() {
    if (forgivenLoaded) return;
    forgivenLoaded = true;
    try {
      for (const id of await loadForgiven()) state.addForgivenBotId(id);
    } catch (e) {
      logger.warn(`Perdonados de moderación no cargados: ${e.message}`);
    }
  }

  const reasonOpts = () => ({ forgivenIds: state.getForgivenBotIds() });

  async function save({ id, login, signals, detail }) {
    const kind = signals.length >= 2 ? 'aviso' : 'registro';
    await record({ user_id: String(id), username: login, kind, signals, detail: detail || null });
  }

  async function processBatch(batch) {
    if (!batch.size) return;
    let created = null;
    try {
      created = await fetchCreatedAt([...batch.keys()]);
    } catch (e) {
      logger.warn(`Moderación: sin fecha de creación de cuentas (${e.message})`);
    }
    let fresh = 0;
    let saved = 0;
    for (const [id, p] of batch) {
      const isNew = created ? isNewAccount(created.get(id), now()) : false;
      if (isNew) {
        fresh++;
        addCapped(newAccounts, id, MAX_NEW_ACCOUNTS);
      }
      const signals = [];
      let detail = '';
      if (isNew) signals.push('cuenta_nueva');
      const hosts = p.first ? findLinks(p.text) : [];
      if (hosts.length) {
        signals.push('enlace_primer_mensaje');
        detail = `enlace: ${hosts.join(', ')}`;
      }
      if (p.first && hasPromo(p.text)) signals.push('promo');
      const repeated = isNew ? tracker.add({ text: p.text, id, login: p.login, at: p.at }) : [];
      const repeatedMe = repeated.some((r) => r.id === id);
      if (repeatedMe) signals.push('texto_repetido');
      if (signals.some((s) => CONTENT_SIGNALS.has(s))) {
        await save({ id, login: p.login, signals, detail });
        saved++;
      }
      // Los que se unieron al grupo antes de que este llegara a los tres
      for (const r of repeated)
        if (r.id !== id) await save({ id: r.id, login: r.login, signals: ['texto_repetido', 'cuenta_nueva'] });
    }
    logger.info(
      `🛡️ Moderación: ${batch.size} usuarios nuevos comprobados, ${fresh} con cuenta de menos de ${NEW_ACCOUNT_DAYS} días, ${saved} con señales (solo registro)`,
    );
  }

  function flush() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const batch = pending;
    pending = new Map();
    inFlight = inFlight.then(() => processBatch(batch)).catch((e) => logger.warn(`Moderación: ${e.message}`));
    return inFlight;
  }

  // Se llama con cada mensaje del chat
  async function checkMessage(tags, text) {
    if (mode() === 'off') return;
    const id = String(tags?.['user-id'] || '');
    if (!id) return;
    if (newAccounts.has(id)) {
      // Cuenta nueva ya conocida: sus mensajes siguientes también cuentan para el texto repetido
      const repeated = tracker.add({ text, id, login: tags.username, at: now() });
      for (const r of repeated) await save({ id: r.id, login: r.login, signals: ['texto_repetido', 'cuenta_nueva'] });
      return;
    }
    if (verified.has(id)) return;
    addCapped(verified, id, MAX_VERIFIED);
    await ensureForgiven();
    if (staticReason(tags, reasonOpts())) return;
    const userData = (await loadUsers().catch(() => ({})))?.[id];
    if (protectionReason(tags, userData, reasonOpts())) return;
    // Solo usuarios nuevos en el canal: quien ya llevaba más de 7 días con nosotros no tiene una cuenta nueva
    const firstSeen = Date.parse(userData?.firstSeen);
    if (userData && Number.isFinite(firstSeen) && now() - firstSeen >= NEW_ACCOUNT_DAYS * DAY_MS) return;
    const first = !userData || (Number(userData.messageCount) || 0) <= 1;
    pending.set(id, { login: tags.username || id, text: String(text || ''), at: now(), first });
    if (pending.size >= MAX_BATCH_SIZE) {
      await flush();
    } else if (!timer) {
      timer = setTimeout(flush, batchDelayMs);
      timer.unref?.();
    }
  }

  return { checkMessage, flush };
}

const detector = createDetector();

module.exports = { checkMessage: (tags, text) => detector.checkMessage(tags, text), createDetector };
