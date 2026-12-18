// 17-11: 12 avisos fijos en 3,5 horas y el follow y el tiempo con un minuto de diferencia (12:29/12:30, 14:29/14:30).
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { nextFixedNotice, gapElapsed, MIN_GAP_MS, TIME_INTERVAL_MS } = require('../src/timers/fixed-notices');

const MIN = 60 * 1000;
const notices = [
  { kind: 'follow0', intervalMs: 90 * MIN },
  { kind: 'redes', intervalMs: 120 * MIN },
  { kind: 'tiempo', intervalMs: TIME_INTERVAL_MS },
];

// Simula un directo minuto a minuto y devuelve [{ minute, kind }]
function simulate(totalMin, list = notices) {
  const start = 1_000_000_000_000;
  const last = {};
  const sent = [];
  for (let m = 10; m <= totalMin; m++) {
    const now = start + m * MIN;
    const kind = nextFixedNotice({ now, notices: list, lastAt: (k) => last[k] || 0, startedAt: start });
    if (kind) {
      last[kind] = now;
      sent.push({ minute: m, kind });
    }
  }
  return sent;
}

describe('avisos fijos', () => {
  test('en 6 h 20 salen como mucho 8 (el 10-12 salieron 14; el 17-11, 12 en 3,5 h)', () => {
    const sent = simulate(380);
    assert.ok(sent.length <= 8 && sent.length >= 6, JSON.stringify(sent));
  });

  test('nunca dos avisos a menos de 30 minutos, aunque estén debidos a la vez', () => {
    for (const total of [120, 210, 400]) {
      const sent = simulate(total);
      for (let i = 1; i < sent.length; i++)
        assert.ok(sent[i].minute - sent[i - 1].minute >= MIN_GAP_MS / MIN, JSON.stringify(sent));
    }
  });

  test('nunca el mismo aviso dos veces seguidas', () => {
    const sent = simulate(600);
    for (let i = 1; i < sent.length; i++) assert.notEqual(sent[i].kind, sent[i - 1].kind, JSON.stringify(sent));
  });

  test('cada aviso respeta su intervalo: follow 90 min, redes y «Llevamos X» 120', () => {
    const sent = simulate(900);
    for (const n of notices) {
      const mine = sent.filter((s) => s.kind === n.kind);
      for (let i = 1; i < mine.length; i++)
        assert.ok(mine[i].minute - mine[i - 1].minute >= n.intervalMs / MIN, `${n.kind}: ${JSON.stringify(mine)}`);
    }
    const tiempo = sent.filter((s) => s.kind === 'tiempo');
    assert.ok(tiempo.length >= 2, JSON.stringify(sent));
  });

  test('el primero sale tras su intervalo completo desde el inicio del directo', () => {
    const sent = simulate(200);
    assert.ok(sent[0].minute >= 90, JSON.stringify(sent[0]));
  });

  test('sin inicio de directo no hay aviso', () => {
    assert.equal(nextFixedNotice({ now: Date.now(), notices, lastAt: () => 0, startedAt: 0 }), null);
  });

  test('de los debidos va primero el más atrasado respecto a su intervalo', () => {
    const T = 1_000_000_000_000;
    const at = (last) => (k) => (last[k] ? T + last[k] * MIN : 0);
    const pick = (last) => nextFixedNotice({ now: T + 240 * MIN, notices, lastAt: at(last), startedAt: T });
    // follow lleva 230 min (2,6 veces su intervalo) y redes 120 (1,0): el follow
    assert.equal(pick({ follow0: 10, redes: 120, tiempo: 130 }), 'follow0');
    // redes lleva 230 min (1,9) y el follow 130 (1,4): redes
    assert.equal(pick({ follow0: 110, redes: 10, tiempo: 180 }), 'redes');
  });

  test('con un solo aviso configurado se repite por su intervalo', () => {
    const one = [{ kind: 'solo', intervalMs: 60 * MIN }];
    const sent = simulate(200, one);
    assert.deepEqual(
      sent.map((s) => s.minute),
      [60, 120, 180],
    );
  });

  test('un hook reciente cuenta para el hueco (10-12: aviso a las 18:14:19 y hook a las 18:14:25)', () => {
    const T = 1_000_000_000_000;
    const base = { notices, lastAt: () => 0, startedAt: T };
    // el follow está debido (200 min), pero un hook salió hace 5 minutos
    assert.equal(nextFixedNotice({ ...base, now: T + 200 * MIN, lastAnyAt: T + 195 * MIN }), null);
    assert.equal(nextFixedNotice({ ...base, now: T + 200 * MIN, lastAnyAt: T + 165 * MIN }), 'follow0');
    assert.equal(gapElapsed(0, T), true);
    assert.equal(gapElapsed(T, T + 5 * MIN), false);
    assert.equal(gapElapsed(T, T + MIN_GAP_MS), true);
  });
});
