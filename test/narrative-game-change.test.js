const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { detectGameChange, gameChangeDescription, classifyCohostMoment } = require('../src/utils/narrative');

describe('cambio de categoría del directo', () => {
  const sackboy = { gameId: '1', name: 'Sackboy: A Big Adventure' };
  const gears = { gameId: '2', name: 'Gears of War: Reloaded' };

  test('un game_id distinto es un cambio', () => {
    assert.deepEqual(detectGameChange(sackboy, gears), {
      from: 'Sackboy: A Big Adventure',
      to: 'Gears of War: Reloaded',
      gameId: '2',
    });
  });

  test('primera lectura, mismo id, sin id o sin nombre no son cambio', () => {
    assert.equal(detectGameChange(null, gears), null);
    assert.equal(detectGameChange(gears, { ...gears, name: 'Gears of War Reloaded' }), null);
    assert.equal(detectGameChange(sackboy, { gameId: null, name: 'X' }), null);
    assert.equal(detectGameChange(sackboy, { gameId: '2', name: null }), null);
  });

  test('el id numérico y el texto cuentan igual', () => {
    assert.equal(detectGameChange({ gameId: 2, name: 'A' }, { gameId: '2', name: 'B' }), null);
  });

  test('la descripción nombra los dos juegos, o solo el nuevo si no había anterior', () => {
    assert.equal(gameChangeDescription({ from: 'Sackboy', to: 'Gears' }), 'Han cambiado de juego: de Sackboy a Gears');
    assert.equal(gameChangeDescription({ from: null, to: 'Gears' }), 'Han cambiado de juego: ahora juegan a Gears');
  });

  test('el cohost lo trata como un suceso', () => {
    const event = { type: 'game_change', description: 'Han cambiado de juego: de A a B', ts: Date.now() };
    assert.deepEqual(classifyCohostMoment(event), { kind: 'game_change', description: event.description });
  });
});
