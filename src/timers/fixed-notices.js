// Avisos fijos del canal (recordatorio del follow, redes y «¡Llevamos X de stream!»): un solo reloj los reparte.
// 17-11: en 3,5 horas salieron 12 y el follow y el tiempo coincidieron con un minuto de diferencia. 10-12: 14 avisos en 6 h 20
// (uno cada 20 min) y un hook seis segundos después del aviso del tiempo. Ahora, como mucho uno cada 30 minutos (los hooks
// cuentan: marcan `aviso:ultimo` igual que los avisos), nunca el mismo aviso dos veces seguidas y cada tipo con su propio
// intervalo (follow 90 min, redes 120, tiempo 120).
// Módulo puro: sin estado ni I/O. El último envío de cada aviso lo guarda el llamador (state.markFactUse, clave `aviso:<tipo>`).

const MIN_GAP_MS =
  Number.isFinite(Number(process.env.NOTICE_MIN_GAP_MS ?? '')) && process.env.NOTICE_MIN_GAP_MS !== undefined
    ? Number(process.env.NOTICE_MIN_GAP_MS)
    : 30 * 60 * 1000; // entre dos avisos fijos o hooks cualesquiera (NOTICE_MIN_GAP_MS solo para pruebas)
const TIME_INTERVAL_MS = 120 * 60 * 1000; // «¡Llevamos X de stream!»
const LAST_KEY = 'aviso:ultimo'; // state.markFactUse: último aviso fijo O hook enviado
const CHECK_INTERVAL_MS = 60 * 1000; // cada cuánto se comprueba si toca alguno

const useKey = (kind) => `aviso:${kind}`;

// notices: [{ kind, intervalMs }] en orden de preferencia; lastAt: kind → ms del último envío (0 = nunca en este stream);
// startedAt: inicio del directo (un aviso que no ha salido aún cuenta desde ahí: el primero sale tras su intervalo completo).
// → kind a enviar ahora, o null
// lastAnyAt: último envío de cualquier aviso o hook (un hook cuenta para el hueco, pero no para «nunca el mismo dos veces»)
function nextFixedNotice({
  now = Date.now(),
  notices = [],
  lastAt = () => 0,
  startedAt = 0,
  gapMs = MIN_GAP_MS,
  lastAnyAt = 0,
} = {}) {
  if (!notices.length || !startedAt) return null;
  const sentAt = (kind) => lastAt(kind) || 0;
  let lastAny = 0;
  let lastKind = null;
  for (const { kind } of notices) {
    if (sentAt(kind) > lastAny) {
      lastAny = sentAt(kind);
      lastKind = kind;
    }
  }
  if (lastAnyAt && now - lastAnyAt < gapMs) return null;
  if (lastAny && now - lastAny < gapMs) return null;

  let best = null;
  for (const n of notices) {
    if (notices.length > 1 && n.kind === lastKind) continue; // nunca el mismo aviso dos veces seguidas
    const since = Math.max(sentAt(n.kind), startedAt);
    const overdue = (now - since) / n.intervalMs;
    if (overdue < 1) continue;
    if (!best || overdue > best.overdue) best = { kind: n.kind, overdue };
  }
  return best ? best.kind : null;
}

// ¿Puede salir ya un hook? Exige el hueco desde el último aviso fijo o hook (lastAnyAt = 0: ninguno en este directo)
function gapElapsed(lastAnyAt, now = Date.now(), gapMs = MIN_GAP_MS) {
  return !lastAnyAt || now - lastAnyAt >= gapMs;
}

module.exports = { nextFixedNotice, gapElapsed, useKey, MIN_GAP_MS, TIME_INTERVAL_MS, CHECK_INTERVAL_MS, LAST_KEY };
