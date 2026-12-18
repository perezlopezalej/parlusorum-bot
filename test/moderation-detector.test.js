process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-1234';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { createDetector } = require('../src/moderation/bot-detector');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const D = 24 * 3600_000;
const tag = (id, login, extra = {}) => ({ 'user-id': id, username: login, badges: {}, ...extra });

let entries;
let users;
let created;
let mode;
let fetchCalls;
function make() {
  return createDetector({
    mode: () => mode,
    fetchCreatedAt: async (ids) => {
      fetchCalls.push([...ids]);
      return created === null ? null : new Map(ids.filter((i) => created[i]).map((i) => [i, new Date(created[i])]));
    },
    loadUsers: async () => users,
    loadForgiven: async () => [],
    record: async (e) => entries.push(e),
    now: () => NOW,
    batchDelayMs: 10_000,
  });
}
beforeEach(() => {
  entries = [];
  users = {};
  created = {};
  mode = 'registro';
  fetchCalls = [];
});

describe('detector de spam (solo registro)', () => {
  test('primer mensaje con enlace de cuenta nueva: aviso con dos señales y solo el dominio', async () => {
    created = { 1: NOW - 2 * D };
    const d = make();
    await d.checkMessage(tag('1', 'spambot1'), 'Best viewers on https://bit.ly/xyz');
    await d.flush();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'aviso');
    assert.deepEqual(entries[0].signals, ['cuenta_nueva', 'enlace_primer_mensaje', 'promo']);
    assert.equal(entries[0].detail, 'enlace: bit.ly');
    assert.equal(JSON.stringify(entries[0]).includes('Best viewers'), false, 'no se guarda el texto');
  });

  test('enlace de una cuenta antigua: una señal, nivel registro', async () => {
    created = { 1: NOW - 400 * D };
    const d = make();
    await d.checkMessage(tag('1', 'alguien'), 'mira mi canal otro.top');
    await d.flush();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'registro');
    assert.deepEqual(entries[0].signals, ['enlace_primer_mensaje']);
  });

  test('cuenta nueva sin enlace ni texto repetido: no se guarda nada', async () => {
    created = { 1: NOW - 1 * D };
    const d = make();
    await d.checkMessage(tag('1', 'nuevo'), 'hola, primera vez por aquí');
    await d.flush();
    assert.deepEqual(entries, []);
  });

  test('protegidos: no se les consulta ni se les registra (lista, insignia, habitual)', async () => {
    users = { 3: { messageCount: 250, firstSeen: new Date(NOW - 90 * D).toISOString() } };
    created = { 1: NOW - D, 2: NOW - D, 3: NOW - D };
    const d = make();
    await d.checkMessage(tag('1', 'streamelements'), 'https://spam.xyz');
    await d.checkMessage(tag('2', 'vip_user', { badges: { vip: '1' } }), 'https://spam.xyz');
    await d.checkMessage(tag('3', 'habitual'), 'https://spam.xyz');
    await d.flush();
    assert.deepEqual(entries, []);
    assert.deepEqual(fetchCalls, []);
  });

  test('quien lleva más de 7 días en el canal no se consulta', async () => {
    users = { 5: { messageCount: 4, firstSeen: new Date(NOW - 20 * D).toISOString() } };
    const d = make();
    await d.checkMessage(tag('5', 'conocido'), 'https://spam.xyz');
    await d.flush();
    assert.deepEqual(fetchCalls, []);
    assert.deepEqual(entries, []);
  });

  test('enlace solo en el primer mensaje del usuario', async () => {
    users = { 6: { messageCount: 8, firstSeen: new Date(NOW - 2 * D).toISOString() } };
    created = { 6: NOW - 3 * D };
    const d = make();
    await d.checkMessage(tag('6', 'ya_hablo'), 'mira https://clip.xyz');
    await d.flush();
    assert.deepEqual(entries, []);
  });

  test('mismo texto en 3 cuentas nuevas: las tres quedan registradas, cada una una vez', async () => {
    created = { 1: NOW - D, 2: NOW - D, 3: NOW - D };
    const d = make();
    const text = 'Gana seguidores gratis y mas visitas hoy';
    await d.checkMessage(tag('1', 'a'), text);
    await d.checkMessage(tag('2', 'b'), text);
    await d.checkMessage(tag('3', 'c'), text);
    await d.flush();
    const repeated = entries.filter((e) => e.signals.includes('texto_repetido'));
    assert.deepEqual(repeated.map((e) => e.user_id).sort(), ['1', '2', '3']);
    assert.equal(
      repeated.every((e) => e.kind === 'aviso'),
      true,
    );
    assert.equal(fetchCalls.length, 1, 'una sola consulta a Twitch para el lote');
  });

  test('una cuarta cuenta nueva con el mismo texto después también se registra', async () => {
    created = { 1: NOW - D, 2: NOW - D, 3: NOW - D, 4: NOW - D };
    const d = make();
    const text = 'Gana seguidores gratis y mas visitas hoy';
    for (const [id, n] of [
      ['1', 'a'],
      ['2', 'b'],
      ['3', 'c'],
    ])
      await d.checkMessage(tag(id, n), text);
    await d.flush();
    entries.length = 0;
    await d.checkMessage(tag('4', 'd'), text);
    await d.flush();
    created = { 4: NOW - D };
    assert.deepEqual(
      entries.map((e) => e.user_id),
      ['4'],
    );
  });

  test('modo off y mensajes sin user-id: no hace nada', async () => {
    mode = 'off';
    const d = make();
    await d.checkMessage(tag('1', 'x'), 'https://spam.xyz');
    await d.flush();
    mode = 'registro';
    await d.checkMessage({ username: 'sinid' }, 'https://spam.xyz');
    await d.flush();
    assert.deepEqual(entries, []);
    assert.deepEqual(fetchCalls, []);
  });

  test('si Twitch no responde, sigue registrando el enlace sin la señal de cuenta nueva', async () => {
    created = null;
    const d = make();
    await d.checkMessage(tag('1', 'x'), 'https://spam.xyz');
    await d.flush();
    assert.deepEqual(entries[0].signals, ['enlace_primer_mensaje']);
  });
});
