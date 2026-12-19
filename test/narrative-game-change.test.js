const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const {
  detectGameChange,
  gameChangeDescription,
  classifyCohostMoment,
  windowFacts,
} = require('../src/utils/narrative');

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

describe('resumen de media hora con cambio de juego', () => {
  const NOW = Date.UTC(2026, 11, 19, 12, 0, 0);
  const min = (n) => n * 60 * 1000;
  const change = { type: 'game_change', description: 'Han cambiado de juego: de Sackboy a Gears', ts: NOW - min(10) };

  test('un directo sin caídas ni jefes, pero con cambio de juego en la ventana, ya tiene algo que contar', () => {
    const facts = windowFacts([change], NOW, min(30));
    assert.equal(facts.relevant, true);
    assert.deepEqual(facts.lines, [change.description]);
    assert.equal(facts.switched, change.description);
  });

  test('un cambio fuera de la ventana no cuenta, y sin nada la ventana sigue sin ser relevante', () => {
    const old = { ...change, ts: NOW - min(45) };
    assert.equal(windowFacts([old], NOW, min(30)).relevant, false);
    assert.equal(windowFacts([], NOW, min(30)).relevant, false);
  });

  test('el cambio se suma a las caídas sin sustituirlas', () => {
    const death = { type: 'death', description: 'Manu cae', ts: NOW - min(5) };
    assert.deepEqual(windowFacts([death, change], NOW, min(30)).lines, ['1 caída del streamer', change.description]);
  });
});
