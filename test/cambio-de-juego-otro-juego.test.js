process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-123';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const quality = require('../src/ai/quality');
const { buildMomentFacts } = require('../src/ai/moment-facts');
const { gameChangeDescription } = require('../src/utils/narrative');

const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
const CHANNEL_GAMES = ['Black Myth: Wukong', 'Ghost of Yōtei', 'It Takes Two'];

describe('«otro juego»: el juego anterior de un cambio de juego está permitido', () => {
  test('gameChangeGames saca los juegos del hecho', () => {
    assert.deepEqual(quality.gameChangeGames(['Han cambiado de juego: de Sackboy: A Big Adventure a Gears of War']), [
      'Sackboy: A Big Adventure',
      'Gears of War',
    ]);
    assert.deepEqual(quality.gameChangeGames(['Han cambiado de juego: ahora juegan a Control']), ['Control']);
    assert.deepEqual(quality.gameChangeGames(['Manu lleva tres caídas hoy', '', null]), []);
  });

  test('mentionsOtherGame sigue rechazando otros juegos y deja pasar los del cambio', () => {
    const text = 'De Ghost of Yōtei a Control, ¡menudo salto, Manu!';
    assert.equal(quality.mentionsOtherGame(text, 'Control', CHANNEL_GAMES), 'Ghost of Yōtei');
    assert.equal(quality.mentionsOtherGame(text, 'Control', CHANNEL_GAMES, ['Ghost of Yōtei', 'Control']), null);
    // un tercer juego no queda permitido por el cambio
    assert.equal(
      quality.mentionsOtherGame('Más duro que Elden Ring, Manu.', 'Control', CHANNEL_GAMES, ['Ghost of Yōtei']),
      'elden ring',
    );
  });

  test('cohost: la frase del cambio pasa con el juego anterior en la lista del canal, y sin cambio se rechaza', () => {
    const description = gameChangeDescription({ from: 'Ghost of Yōtei', to: 'Control' });
    const facts = buildMomentFacts({
      game: 'Control',
      player: 'Manu',
      now: NOW,
      moment: { kind: 'game_change', description },
    });
    const text = 'Adiós a Ghost of Yōtei y hola a Control, Manu, ¡qué giro de tarde!';
    const ctx = { deathCount: 0, facts, hecho: 'h1', game: 'Control', channelGames: CHANNEL_GAMES, player: 'manu' };
    assert.equal(quality.validateCohost(text, ctx).ok, true, quality.validateCohost(text, ctx).reason);
    const noChange = buildMomentFacts({
      game: 'Control',
      player: 'Manu',
      now: NOW,
      moment: { description: 'Sub nueva' },
    });
    assert.equal(quality.validateCohost(text, { ...ctx, facts: noChange }).rule, 'otro_juego');
  });

  test('timer: lo mismo con el resumen de media hora', () => {
    const base = { deathCount: 0, currentGame: 'Control', channelGames: CHANNEL_GAMES, player: 'manu' };
    const text = 'Adiós a Ghost of Yōtei y hola a Control, ¡qué giro de tarde en el directo!';
    assert.match(quality.validateTimerIA(text, base).reason, /otro videojuego/);
    const allowedGames = quality.gameChangeGames([gameChangeDescription({ from: 'Ghost of Yōtei', to: 'Control' })]);
    assert.equal(quality.validateTimerIA(text, { ...base, allowedGames }).ok, true);
  });
});
