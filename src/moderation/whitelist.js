'use strict';

/**
 * moderation/whitelist.js — Quién nunca entra en la moderación automática.
 *
 * Protegidos: el streamer, el bot, el creador, los mods de channel.json, los bots de servicio (bot_whitelist),
 * los ids de bot_whitelist_ids, cualquiera con insignia del canal (mod, VIP, suscriptor, founder, broadcaster),
 * los habituales (≥100 mensajes, ver alerts/lurker.js) y quien un mod haya perdonado con `!bots perdonar`.
 * Los nombres se comparan con el login (en minúsculas); la comparación por id es la que no se rompe con un cambio de nick.
 */
const channelConfig = require('../../config/channel.json');
const { isChannelRegular, hasChannelBadge } = require('../alerts/lurker');

const lower = (n) =>
  String(n || '')
    .trim()
    .toLowerCase();

function protectedNames(cfg = channelConfig, env = process.env) {
  return new Set(
    [
      ...(cfg.bot_whitelist || []),
      ...(cfg.moderators || []),
      env.BOT_USERNAME,
      env.CHANNEL,
      cfg.streamer_username,
      cfg.creator_username,
    ]
      .map(lower)
      .filter(Boolean),
  );
}

function protectedIds(cfg = channelConfig) {
  return new Set((cfg.bot_whitelist_ids || []).map((i) => String(i)).filter(Boolean));
}

// Protección que no necesita datos del usuario (lista, ids, insignias, perdonados). Devuelve el motivo o null.
function staticReason(tags = {}, { forgivenIds = new Set(), names = protectedNames(), ids = protectedIds() } = {}) {
  const id = String(tags['user-id'] || '');
  if (id && ids.has(id)) return 'id';
  if (id && forgivenIds.has(id)) return 'perdonado';
  if (names.has(lower(tags.username))) return 'lista';
  if (hasChannelBadge(tags)) return 'insignia';
  return null;
}

// Motivo de protección o null. userData = ficha de `users` (messageCount) si ya existe.
function protectionReason(tags, userData, opts = {}) {
  const fixed = staticReason(tags, opts);
  if (fixed) return fixed;
  if (isChannelRegular(tags, userData)) return 'habitual';
  return null;
}

module.exports = { protectionReason, staticReason, protectedNames, protectedIds };
