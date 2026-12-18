// Quién ha jugado y cuánto: tramos { player, from } que se abren con cada `!juega`. Funciones puras.
const PLAYERS = ['manu', 'pao', 'ambos'];
const MIN_SHARE_MINUTES = 10; // menos de esto no cuenta como «jugó» (un cambio por error o de paso)
const NAME = { manu: 'Manu', pao: 'Pao', ambos: 'Manu y Pao' };

// Lista nueva con el cambio al jugador `player` en `at`. Sin cambio de jugador o con una marca anterior, no hace nada.
function addSegment(segments = [], player, at = Date.now()) {
  if (!PLAYERS.includes(player) || !Number.isFinite(at)) return segments;
  const last = segments[segments.length - 1];
  if (last && last.player === player) return segments;
  if (last && at < last.from) return segments;
  return [...segments, { player, from: at }];
}

// Solo tramos válidos y ordenados (lo que viene de bot_state)
function sanitizeSegments(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((s) => s && PLAYERS.includes(s.player) && Number.isFinite(s.from))
    .map((s) => ({ player: s.player, from: s.from }))
    .sort((a, b) => a.from - b.from)
    .slice(-50);
}

// Minutos por jugador entre startedAt y endedAt. Antes del primer cambio juega Manu (el valor por defecto de cada stream).
function playerMinutes(segments = [], startedAt, endedAt, initial = 'manu') {
  const out = { manu: 0, pao: 0, ambos: 0 };
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt <= startedAt) return out;
  const spans = [];
  let cur = initial;
  let from = startedAt;
  for (const s of sanitizeSegments(segments)) {
    if (s.from <= startedAt) {
      cur = s.player;
      continue;
    }
    if (s.from >= endedAt) break;
    spans.push([cur, from, s.from]);
    cur = s.player;
    from = s.from;
  }
  spans.push([cur, from, endedAt]);
  for (const [p, a, b] of spans) out[p] += (b - a) / 60000;
  return out;
}

// Jugador efectivo para el resumen y los tramos a contar: { player: 'manu'|'pao'|'ambos', shares: [{ name, minutes }] }.
// `shares` solo trae datos si jugaron varios (cada uno al menos MIN_SHARE_MINUTES); si no, un único jugador.
function recapPlayers(segments, startedAt, endedAt, fallback = 'manu') {
  const mins = playerMinutes(segments, startedAt, endedAt, 'manu');
  const present = PLAYERS.filter((p) => mins[p] >= MIN_SHARE_MINUTES);
  if (present.length <= 1) {
    const main = present[0] || PLAYERS.slice().sort((a, b) => mins[b] - mins[a])[0];
    return { player: mins[main] > 0 ? main : fallback, shares: [] };
  }
  const shares = present
    .sort((a, b) => mins[b] - mins[a])
    .map((p) => ({ name: NAME[p], minutes: Math.round(mins[p]) }));
  return { player: 'ambos', shares };
}

module.exports = { addSegment, sanitizeSegments, playerMinutes, recapPlayers, MIN_SHARE_MINUTES };
