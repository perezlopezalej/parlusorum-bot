'use strict';

/**
 * moderation/signals.js — Señales de spam (puras, sin red ni estado salvo RepeatTracker). Solo se registran.
 *
 *   cuenta_nueva           cuenta de menos de 7 días
 *   enlace_primer_mensaje  primer mensaje del usuario con un enlace (se guarda solo el dominio)
 *   promo                  palabras de promoción de spam («followers», «viewers», «primo»…)
 *   texto_repetido         mismo texto en 3 o más cuentas nuevas en 60 s
 */

const NEW_ACCOUNT_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const TLDS =
  'com|net|org|tv|gg|ly|io|me|xyz|co|es|ru|to|cc|live|shop|club|site|online|link|top|info|bio|store|vip|ws|app|click';
const LINK_RE = new RegExp(
  `(?:https?:\\/\\/|www\\.)[^\\s]+|\\b[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})\\b(?:\\/[^\\s]*)?`,
  'gi',
);
// Enlaces normales del chat: no cuentan
const SAFE_HOSTS = ['twitch.tv', 'youtube.com', 'youtu.be'];
const PROMO_RE =
  /(?<![\p{L}\p{N}_])(?:followers?|viewers?|primo|seguidores gratis|viewers gratis|bigfollows)(?![\p{L}\p{N}_])/iu;

function hostOf(raw) {
  return String(raw)
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split(/[/?#]/)[0]
    .replace(/[.,;:!?)]+$/, '');
}

// Dominios de los enlaces del mensaje (sin repetir, sin los de Twitch/YouTube)
function findLinks(text) {
  const hosts = new Set();
  for (const m of String(text || '').matchAll(LINK_RE)) {
    const host = hostOf(m[0]);
    if (!host || SAFE_HOSTS.some((s) => host === s || host.endsWith(`.${s}`))) continue;
    hosts.add(host);
  }
  return [...hosts].slice(0, 3);
}

const hasPromo = (text) => PROMO_RE.test(String(text || ''));

// createdAt: Date, ISO o ms. Sin dato o fecha futura/ilegible → false
function isNewAccount(createdAt, now = Date.now(), days = NEW_ACCOUNT_DAYS) {
  const t = createdAt instanceof Date ? createdAt.getTime() : Date.parse(createdAt);
  if (!Number.isFinite(t) || t > now + 60_000) return false;
  return now - t < days * DAY_MS;
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .trim();
}

// Mismo texto en `minAccounts` o más cuentas distintas dentro de `windowMs`
class RepeatTracker {
  constructor({ windowMs = 60_000, minAccounts = 3, minLength = 15, maxKeys = 500 } = {}) {
    this.windowMs = windowMs;
    this.minAccounts = minAccounts;
    this.minLength = minLength;
    this.maxKeys = maxKeys;
    this.groups = new Map(); // texto normalizado → [{ id, login, at, flagged }]
  }

  // Devuelve las cuentas que acaban de entrar en el grupo repetido ([] si no hay grupo o ya estaban marcadas)
  add({ text, id, login, at = Date.now() }) {
    const key = normalizeText(text);
    if (key.length < this.minLength || !id) return [];
    this.prune(at);
    const group = this.groups.get(key) || [];
    if (!group.some((g) => g.id === id)) group.push({ id, login, at, flagged: false });
    this.groups.set(key, group);
    if (this.groups.size > this.maxKeys) this.groups.delete(this.groups.keys().next().value);
    if (group.length < this.minAccounts) return [];
    const fresh = group.filter((g) => !g.flagged);
    for (const g of fresh) g.flagged = true;
    return fresh.map(({ id: gid, login: glogin }) => ({ id: gid, login: glogin }));
  }

  prune(now = Date.now()) {
    for (const [key, group] of this.groups) {
      const kept = group.filter((g) => now - g.at <= this.windowMs);
      if (kept.length) this.groups.set(key, kept);
      else this.groups.delete(key);
    }
  }
}

module.exports = { findLinks, hasPromo, isNewAccount, normalizeText, RepeatTracker, NEW_ACCOUNT_DAYS };
