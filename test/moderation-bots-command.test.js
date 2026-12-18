process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-1234';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { handleBots, ago } = require('../src/moderation/commands');
const state = require('../src/utils/state');

const NOW = Date.parse('2026-12-18T12:00:00Z');
const tags = { 'display-name': 'Mod1', username: 'mod1' };
let said;
let inserted;
let rows;
const client = { say: (_c, t) => said.push(t) };
const db = {
  getModerationLog: async ({ kinds } = {}) => (kinds ? rows.filter((r) => kinds.includes(r.kind)) : rows),
  insertModerationLog: async (r) => inserted.push(r),
};
const api = { getUserIdByLogin: async (l) => (l === 'existe' ? '777' : null) };
const run = (args, isMod = true) => handleBots(client, '#c', tags, args, isMod, { db, api, now: NOW });

beforeEach(() => {
  said = [];
  inserted = [];
  rows = [];
});

describe('!bots', () => {
  test('solo mods', async () => {
    await run(['bots'], false);
    assert.match(said[0], /solo mods/);
  });

  test('sin señales', async () => {
    await run(['bots']);
    assert.match(said[0], /no hay señales/);
  });

  test('lista las últimas señales con su nivel y antigüedad', async () => {
    rows = [
      {
        user_id: '1',
        username: 'spam1',
        kind: 'aviso',
        signals: ['cuenta_nueva', 'enlace_primer_mensaje'],
        created_at: new Date(NOW - 5 * 60_000).toISOString(),
      },
      {
        user_id: '2',
        username: 'spam2',
        kind: 'registro',
        signals: ['texto_repetido'],
        created_at: new Date(NOW - 3 * 3600_000).toISOString(),
      },
    ];
    await run(['bots']);
    assert.match(said[0], /⚠️ spam1 \(cuenta nueva \+ enlace\) hace 5 min · spam2 \(texto repetido\) hace 3 h/);
    assert.ok(said[0].length <= 500);
  });

  test('perdonar: por el id de una entrada reciente, y se guarda', async () => {
    rows = [
      {
        user_id: '42',
        username: 'Falso_Positivo',
        kind: 'registro',
        signals: ['promo'],
        created_at: new Date(NOW).toISOString(),
      },
    ];
    await run(['bots', 'perdonar', '@falso_positivo']);
    assert.equal(state.getForgivenBotIds().has('42'), true);
    assert.equal(inserted[0].kind, 'perdon');
    assert.equal(inserted[0].user_id, '42');
    assert.match(said[0], /queda fuera/);
  });

  test('perdonar: por Helix si no está en el registro; nick inexistente o sin nick', async () => {
    await run(['bots', 'perdonar', 'existe']);
    assert.equal(state.getForgivenBotIds().has('777'), true);
    said.length = 0;
    await run(['bots', 'perdonar', 'nadie']);
    assert.match(said[0], /no encuentro/);
    said.length = 0;
    await run(['bots', 'perdonar']);
    assert.match(said[0], /uso:/);
  });

  test('ago', () => {
    assert.equal(ago(new Date(NOW - 20_000).toISOString(), NOW), 'ahora');
    assert.equal(ago(new Date(NOW - 50 * 3600_000).toISOString(), NOW), '2 d');
  });
});
