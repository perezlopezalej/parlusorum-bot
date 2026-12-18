process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-1234';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { findLinks, hasPromo, isNewAccount, normalizeText, RepeatTracker } = require('../src/moderation/signals');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const D = 24 * 3600_000;

describe('señales de spam', () => {
  test('enlaces: con protocolo, www y dominio suelto; solo el dominio', () => {
    assert.deepEqual(findLinks('mira https://bit.ly/abc123 ya'), ['bit.ly']);
    assert.deepEqual(findLinks('WWW.Spam-Shop.com/oferta'), ['spam-shop.com']);
    assert.deepEqual(findLinks('entra en followers-gratis.xyz/x y en otro.top'), ['followers-gratis.xyz', 'otro.top']);
  });

  test('enlaces normales del chat y texto sin enlace no cuentan', () => {
    assert.deepEqual(
      findLinks('mirad https://clips.twitch.tv/abc y https://youtu.be/xyz https://www.youtube.com/watch'),
      [],
    );
    assert.deepEqual(findLinks('que buen directo, jajaja. Saludos a todos...'), []);
    assert.deepEqual(findLinks(''), []);
  });

  test('promoción de spam', () => {
    assert.equal(hasPromo('Best viewers and followers on bigfollows'), true);
    assert.equal(hasPromo('hey primo, quieres seguidores gratis?'), true);
    assert.equal(hasPromo('hola chat, qué tal el directo'), false);
    assert.equal(hasPromo('mi primordial favorito'), false);
  });

  test('cuenta nueva: menos de 7 días', () => {
    assert.equal(isNewAccount(new Date(NOW - 2 * D), NOW), true);
    assert.equal(isNewAccount(new Date(NOW - 6.9 * D).toISOString(), NOW), true);
    assert.equal(isNewAccount(new Date(NOW - 7 * D), NOW), false);
    assert.equal(isNewAccount(undefined, NOW), false);
    assert.equal(isNewAccount('basura', NOW), false);
    assert.equal(isNewAccount(new Date(NOW + 5 * D), NOW), false);
  });

  test('normalizeText ignora mayúsculas, tildes y signos', () => {
    assert.equal(normalizeText('¡COMPRA Aquí!!  Ya'), 'compra aqui ya');
  });

  describe('texto repetido', () => {
    const text = 'Compra followers baratos en mi-web.xyz ahora';
    test('salta a la tercera cuenta distinta dentro de 60 s y marca a las tres', () => {
      const t = new RepeatTracker();
      assert.deepEqual(t.add({ text, id: '1', login: 'a', at: 0 }), []);
      assert.deepEqual(t.add({ text: text.toUpperCase(), id: '2', login: 'b', at: 20_000 }), []);
      assert.deepEqual(
        t.add({ text, id: '3', login: 'c', at: 40_000 }).map((x) => x.id),
        ['1', '2', '3'],
      );
      // una cuarta cuenta solo marca a la nueva
      assert.deepEqual(
        t.add({ text, id: '4', login: 'd', at: 50_000 }).map((x) => x.id),
        ['4'],
      );
    });

    test('la misma cuenta repetida no cuenta, y fuera de 60 s tampoco', () => {
      const t = new RepeatTracker();
      t.add({ text, id: '1', login: 'a', at: 0 });
      t.add({ text, id: '1', login: 'a', at: 5_000 });
      t.add({ text, id: '2', login: 'b', at: 10_000 });
      assert.deepEqual(t.add({ text, id: '3', login: 'c', at: 70_000 }), []);
    });

    test('textos cortos («hola») no cuentan', () => {
      const t = new RepeatTracker();
      for (const id of ['1', '2', '3', '4'])
        assert.deepEqual(t.add({ text: 'hola a todos', id, login: id, at: 0 }), []);
    });
  });
});
