// 10-12: el resumen de fin cuenta quién jugó y cuánto (tramos de !juega).
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-123';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { addSegment, sanitizeSegments, playerMinutes, recapPlayers } = require('../src/utils/player-segments');
const { buildRecapFacts } = require('../src/ai/moment-facts');
const { buildSnapshot, restorableState } = require('../src/utils/bot-state');
const state = require('../src/utils/state');

const H = 3600000;
const T0 = Date.UTC(2026, 11, 10, 18, 0);

describe('tramos de jugador', () => {
  test('addSegment ignora el mismo jugador y las marcas anteriores', () => {
    let s = addSegment([], 'manu', T0);
    s = addSegment(s, 'manu', T0 + H);
    s = addSegment(s, 'pao', T0 + 4 * H);
    s = addSegment(s, 'pao', T0 + 5 * H);
    s = addSegment(s, 'ambos', T0);
    assert.deepEqual(s, [
      { player: 'manu', from: T0 },
      { player: 'pao', from: T0 + 4 * H },
    ]);
    assert.deepEqual(addSegment([], 'nadie', T0), []);
  });
  test('minutos por jugador; antes del primer cambio juega Manu', () => {
    const m = playerMinutes([{ player: 'pao', from: T0 + 4 * H }], T0, T0 + 6.33 * H);
    assert.equal(Math.round(m.manu), 240);
    assert.equal(Math.round(m.pao), 140);
  });
  test('un tramo anterior al inicio manda al empezar', () => {
    const m = playerMinutes([{ player: 'pao', from: T0 - H }], T0, T0 + H);
    assert.equal(Math.round(m.pao), 60);
    assert.equal(m.manu, 0);
  });
  test('recapPlayers: varios jugadores → ambos y reparto; uno solo → sin reparto', () => {
    const r = recapPlayers([{ player: 'pao', from: T0 + 4 * H }], T0, T0 + 6.33 * H);
    assert.equal(r.player, 'ambos');
    assert.deepEqual(
      r.shares.map((s) => s.name),
      ['Manu', 'Pao'],
    );
    const one = recapPlayers([{ player: 'pao', from: T0 }], T0, T0 + 3 * H);
    assert.deepEqual(one, { player: 'pao', shares: [] });
  });
  test('un cambio de menos de 10 minutos no cuenta', () => {
    const r = recapPlayers(
      [
        { player: 'pao', from: T0 + H },
        { player: 'manu', from: T0 + H + 5 * 60000 },
      ],
      T0,
      T0 + 3 * H,
    );
    assert.deepEqual(r, { player: 'manu', shares: [] });
  });
  test('sin datos usa el jugador de reserva', () => {
    assert.deepEqual(recapPlayers([], T0, T0, 'pao'), { player: 'pao', shares: [] });
  });
  test('sanitizeSegments descarta basura', () => {
    assert.deepEqual(sanitizeSegments([{ player: 'x', from: 1 }, null, { player: 'pao', from: 'a' }]), []);
    assert.deepEqual(sanitizeSegments('no'), []);
  });
});

describe('hechos del resumen', () => {
  const base = { game: 'Grand Theft Auto VI', minutes: 380, player: 'Manu y Pao', ended: true };
  test('con reparto, un hecho dice quién jugó y cuánto', () => {
    const f = buildRecapFacts({
      ...base,
      shares: [
        { name: 'Manu', minutes: 240 },
        { name: 'Pao', minutes: 140 },
      ],
    });
    const t = f.map((x) => x.texto).find((x) => /Manu jugó/.test(x));
    assert.equal(t, 'Manu jugó unas cuatro horas y Pao jugó dos horas y pico');
  });
  test('sin reparto no hay hecho de tramos', () => {
    assert.ok(!buildRecapFacts(base).some((x) => /jugó unas|jugó dos/.test(x.texto)));
  });
});

describe('estado del bot', () => {
  test('state.setPlayer abre tramos y resetPlayer los borra', () => {
    state.resetPlayer();
    state.setPlayer('pao', T0 + H);
    state.setPlayer('manu', T0 + 2 * H);
    assert.deepEqual(
      state.getPlayerSegments().map((s) => s.player),
      ['pao', 'manu'],
    );
    state.resetPlayer();
    assert.deepEqual(state.getPlayerSegments(), []);
  });
  test('los tramos viajan en bot_state y vuelven saneados', () => {
    const segs = [{ player: 'pao', from: T0 + H }];
    const snap = buildSnapshot({ live: true, streamStartedAt: T0, player: 'pao', playerSegments: segs }, T0 + 2 * H);
    assert.deepEqual(snap.playerSegments, segs);
    const r = restorableState(snap, { live: true, streamStartedAt: T0 }, T0 + 2 * H);
    assert.deepEqual(r.playerSegments, segs);
    const old = restorableState(
      { ...snap, playerSegments: undefined },
      { live: true, streamStartedAt: T0 },
      T0 + 2 * H,
    );
    assert.deepEqual(old.playerSegments, []);
  });
});

describe('validación de duraciones con reparto', () => {
  const { recapProblem, wrongHours } = require('../src/ai/quality');
  test('«cuatro horas» de Manu en un directo de seis y pico solo vale con reparto', () => {
    const t = 'Manu jugó cuatro horas y Pao el resto.';
    assert.ok(wrongHours(t, 380));
    assert.equal(wrongHours(t, 380, [240, 140]), '');
    assert.ok(wrongHours('Manu jugó nueve horas.', 380, [240, 140]));
  });
  test('recapProblem acepta shareMinutes', () => {
    const p = recapProblem('Manu jugó cuatro horas y Pao dos.', {
      minutes: 380,
      shareMinutes: [240, 140],
      player: 'ambos',
    });
    assert.ok(!p || p.rule !== 'duracion');
  });
});
