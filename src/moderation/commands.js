'use strict';

/**
 * moderation/commands.js — !bots (solo mods): últimas señales de spam registradas y !bots perdonar <nick>.
 * Solo registro: nada se banea ni se expulsa solo. Textos en config/messages.json → "bots".
 */
const messages = require('../../config/messages.json').bots;
const { truncate } = require('../utils/groq-utils');
const logger = require('../utils/logger');
const state = require('../utils/state');

const DAY_MS = 24 * 60 * 60 * 1000;
const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');

const SIGNAL_NAMES = {
  cuenta_nueva: 'cuenta nueva',
  enlace_primer_mensaje: 'enlace',
  promo: 'promo',
  texto_repetido: 'texto repetido',
};

function ago(iso, now = Date.now()) {
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (min < 1) return 'ahora';
  if (min < 60) return `${min} min`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`;
}

function describe(entry, now) {
  const sig = (entry.signals || []).map((s) => SIGNAL_NAMES[s] || s).join(' + ');
  const mark = entry.kind === 'aviso' ? '⚠️ ' : '';
  return `${mark}${entry.username} (${sig}) hace ${ago(entry.created_at, now)}`;
}

// Últimas entradas: Supabase (30 días) y, si no hay, las de esta ejecución
async function recentEntries(limit, db) {
  try {
    const rows = await db.getModerationLog({ kinds: ['registro', 'aviso'], limit });
    if (rows.length) return rows;
  } catch (e) {
    logger.warn(`!bots: ${e.message}`);
  }
  return state.getModerationRecent().slice(0, limit);
}

// user_id del nick: entradas recientes y, si no, Helix
async function resolveId(login, { db, api }) {
  const mine = state.getModerationRecent().find((e) => String(e.username).toLowerCase() === login);
  if (mine) return String(mine.user_id);
  try {
    const rows = await db.getModerationLog({ limit: 200 });
    const row = rows.find((r) => String(r.username).toLowerCase() === login);
    if (row) return String(row.user_id);
  } catch {
    /* sin Supabase: se prueba Helix */
  }
  return api.getUserIdByLogin(login);
}

async function handleBots(
  client,
  channel,
  tags,
  args,
  isMod,
  { db = require('../utils/supabase'), api = require('../twitch/api'), now = Date.now() } = {},
) {
  const username = tags['display-name'] || tags.username;
  const say = (text) => client.say(channel, truncate(text));
  if (!isMod) return say(fill(messages.mods_only, { username }));

  const sub = String(args[1] || '').toLowerCase();
  if (sub === 'perdonar') {
    const login = String(args[2] || '')
      .replace(/^@/, '')
      .toLowerCase();
    if (!/^\w{1,25}$/.test(login)) return say(fill(messages.usage, { username }));
    const id = await resolveId(login, { db, api });
    if (!id) return say(fill(messages.not_found, { username, target: login }));
    state.addForgivenBotId(id);
    try {
      await db.insertModerationLog({ user_id: id, username: login, kind: 'perdon', signals: [], detail: null });
    } catch (e) {
      logger.warn(`!bots perdonar: ${e.message}`);
    }
    return say(fill(messages.forgiven, { username, target: login }));
  }
  if (sub) return say(fill(messages.usage, { username }));

  const rows = await recentEntries(5, db);
  if (!rows.length) return say(fill(messages.empty, { username }));
  return say(`${messages.title}${rows.map((r) => describe(r, now)).join(' · ')}`);
}

module.exports = { handleBots, describe, ago, DAY_MS };
