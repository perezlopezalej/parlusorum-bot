process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-123';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  buildMomentFacts,
  gameFactKey,
  gameFactOffer,
  gameFactDue,
  GAME_FACT_TURN,
  summaryRetryAllowed,
} = require('../src/ai/moment-facts');
const style = require('../src/ai/style');
const { reserveDue, FREE_COHOST_RESERVE_AFTER_MS } = require('../src/utils/narrative');

const GAME = 'Gears of War: Reloaded';
const SHEET = { name: GAME, description: 'desc' };
const PREMISE = 'Un soldado lidera a su escuadra contra una horda subterránea';
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);

// getUse como el de state: { at, count } por clave
const usesOf =
  (done = {}) =>
  (key) => ({ at: 0, count: done[key] || 0 });

describe('hechos del juego: dato y pregunta, una vez por juego', () => {
  test('la clave distingue el juego sin mirar mayúsculas', () => {
    assert.equal(gameFactKey('dato', ' Gears Of War '), 'dato:gears of war');
    assert.notEqual(gameFactKey('dato', 'Sackboy'), gameFactKey('dato', 'Gears of War'));
  });

  test('un hecho por juego, y el tipo alterna entre dato y pregunta', () => {
    const offer = (done, game = GAME) => gameFactOffer(SHEET, { game, premise: PREMISE, getUse: usesOf(done) });
    assert.equal(offer({}).tipo, 'dato');
    assert.equal(offer({ [GAME_FACT_TURN]: 1 }).tipo, 'pregunta');
    assert.equal(offer({ [GAME_FACT_TURN]: 2 }).tipo, 'dato');
    assert.equal(offer({ [gameFactKey('hecho', GAME)]: 1 }), null, 'ya salió en este juego');
  });

  test('un juego nuevo vuelve a tener su hecho aunque el anterior ya lo gastara', () => {
    const done = { [gameFactKey('hecho', 'Sackboy: A Big Adventure')]: 1, [GAME_FACT_TURN]: 1 };
    assert.equal(gameFactOffer(SHEET, { game: GAME, premise: PREMISE, getUse: usesOf(done) }).tipo, 'pregunta');
    assert.equal(gameFactDue(GAME, usesOf(done)), true);
  });

  test('sin resumen no hay hecho (no se inventa) y gameFactDue solo mira lo gastado', () => {
    assert.equal(gameFactOffer(SHEET, { game: GAME, premise: '', getUse: usesOf() }), null);
    assert.equal(gameFactOffer(SHEET, { game: GAME, premise: PREMISE }), null, 'sin getUse tampoco');
    assert.equal(gameFactDue('', usesOf()), false);
    const spent = { [gameFactKey('hecho', GAME)]: 1 };
    assert.equal(gameFactDue(GAME, usesOf(spent)), false);
  });

  test('el dato entra en los hechos solo sin sucesos ni charla', () => {
    const offer = gameFactOffer(SHEET, { game: GAME, premise: PREMISE, getUse: usesOf() });
    const calm = buildMomentFacts({ game: GAME, player: 'Manu', now: NOW, datum: offer.texto });
    const dato = calm.find((f) => f.tipo === 'dato');
    assert.ok(dato);
    assert.equal(dato.texto, `Dato del juego para comentar: ${GAME} va de esto: ${PREMISE}`);
    assert.ok(!calm.some((f) => f.tipo === 'pregunta'));
    const withDeaths = buildMomentFacts({ game: GAME, player: 'Manu', now: NOW, deathCount: 3, datum: offer.texto });
    assert.ok(!withDeaths.some((f) => f.tipo === 'dato'));
  });

  test('con el estado y el tiempo ya gastados, el dato es el hecho que se comenta (no se calla)', () => {
    const offer = gameFactOffer(SHEET, { game: GAME, premise: PREMISE, getUse: usesOf() });
    const facts = buildMomentFacts({
      game: GAME,
      minutes: 150,
      player: 'Manu',
      now: NOW,
      offerTime: false,
      offerState: false,
      datum: offer.texto,
    });
    assert.deepEqual(
      facts.map((f) => f.tipo),
      ['dato'],
    );
  });

  test('el prompt pide contar el dato con humor, sin pedir una pregunta', () => {
    const t = /<tarea>([\s\S]*)<\/tarea>/.exec(
      style.buildCohostSystem({ form: style.COHOST_FORMS[0], facts: [{ id: 'h1', tipo: 'dato' }] }),
    )[1];
    assert.match(t, /El comentario del hecho h1 cuenta con humor la idea del dato\./);
    assert.doesNotMatch(t, /pregunta al chat/);
  });
});

describe('reintento del resumen del juego', () => {
  const T0 = NOW;
  const min = (n) => n * 60 * 1000;

  test('el primer intento siempre se permite', () => {
    assert.equal(summaryRetryAllowed({ at: 0, count: 0 }, T0), true);
    assert.equal(summaryRetryAllowed(undefined, T0), true);
  });

  test('tras un intento, no antes de 30 minutos', () => {
    assert.equal(summaryRetryAllowed({ at: T0, count: 1 }, T0 + min(29)), false);
    assert.equal(summaryRetryAllowed({ at: T0, count: 1 }, T0 + min(30)), true);
  });

  test('como mucho 3 intentos por juego y directo', () => {
    assert.equal(summaryRetryAllowed({ at: T0, count: 2 }, T0 + min(60)), true);
    assert.equal(summaryRetryAllowed({ at: T0, count: 3 }, T0 + min(600)), false);
  });
});

describe('comentario de reserva', () => {
  const min = (n) => n * 60 * 1000;

  test('solo si el cohost ya habló y lleva 35 min callado', () => {
    assert.equal(FREE_COHOST_RESERVE_AFTER_MS, min(35));
    assert.equal(reserveDue({ now: NOW, lastSentAt: 0 }), false, 'sin comentarios previos no hay reserva');
    assert.equal(reserveDue({ now: NOW, lastSentAt: NOW - min(34) }), false);
    assert.equal(reserveDue({ now: NOW, lastSentAt: NOW - min(35) }), true);
  });

  test('en la reserva cada tipo del juego sale una vez, rotando: tras el dato, la pregunta', () => {
    const base = { game: GAME, premise: PREMISE, reserve: true };
    const offer = (done) => gameFactOffer(SHEET, { ...base, getUse: usesOf(done) });
    assert.equal(offer({}).tipo, 'dato');
    assert.equal(
      offer({ [gameFactKey('hecho', GAME)]: 1, [gameFactKey('dato', GAME)]: 1, [GAME_FACT_TURN]: 1 }).tipo,
      'pregunta',
    );
    // turno de la pregunta pero ya dicha: cae al dato
    assert.equal(offer({ [gameFactKey('pregunta', GAME)]: 1, [GAME_FACT_TURN]: 1 }).tipo, 'dato');
    const both = { [gameFactKey('dato', GAME)]: 1, [gameFactKey('pregunta', GAME)]: 1 };
    assert.equal(offer(both), null);
    assert.equal(gameFactDue(GAME, usesOf(both), true), false);
    // fuera de la reserva, un solo hecho por juego
    assert.equal(
      gameFactOffer(SHEET, { ...base, reserve: false, getUse: usesOf({ [gameFactKey('hecho', GAME)]: 1 }) }),
      null,
    );
  });

  test('el cambio de juego pendiente entra como hecho y rota con los demás', () => {
    const facts = buildMomentFacts({
      game: GAME,
      player: 'Manu',
      now: NOW,
      offerTime: false,
      offerState: false,
      switched: 'Han cambiado de juego: de Sackboy a Gears of War',
    });
    assert.deepEqual(
      facts.map((f) => f.tipo),
      ['cambio'],
    );
    const withAll = buildMomentFacts({
      game: GAME,
      player: 'Manu',
      now: NOW,
      offerTime: false,
      offerState: false,
      switched: 'Han cambiado de juego: de Sackboy a Gears of War',
      datum: `${GAME} va de esto: ${PREMISE}`,
      avoid: ['cambio'],
    });
    assert.equal(withAll[0].tipo, 'dato', 'el tipo comentado en último lugar pasa al final');
  });
});
