process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-1234';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { protectionReason, protectedNames, protectedIds } = require('../src/moderation/whitelist');

const cfg = {
  bot_whitelist: ['Nightbot', 'StreamElements', 'Streamlabs', 'SoundAlerts', 'dios_fua'],
  bot_whitelist_ids: [123456],
  moderators: ['vlxj97'],
  streamer_username: 'parlusorum',
  creator_username: 'vlxj97',
};
const names = protectedNames(cfg, { BOT_USERNAME: 'Dios_Fua', CHANNEL: 'parlusorum' });
const ids = protectedIds(cfg);
const reason = (tags, userData, extra = {}) => protectionReason(tags, userData, { names, ids, ...extra });

describe('lista blanca de moderación', () => {
  test('bots de servicio, streamer, bot y mods por login (sin distinguir mayúsculas)', () => {
    for (const login of ['nightbot', 'StreamElements', 'streamlabs', 'SOUNDALERTS', 'dios_fua', 'parlusorum', 'vlxj97'])
      assert.equal(reason({ username: login, 'user-id': 'x' }), 'lista', login);
  });

  test('por id de la lista, aunque cambie el nick', () => {
    assert.equal(reason({ username: 'nombre_nuevo', 'user-id': '123456' }), 'id');
  });

  test('insignias: mod, VIP, suscriptor, founder y broadcaster', () => {
    for (const badges of [
      { moderator: '1' },
      { vip: '1' },
      { subscriber: '12' },
      { founder: '0' },
      { broadcaster: '1' },
    ])
      assert.equal(reason({ username: 'alguien', 'user-id': '9', badges }), 'insignia', JSON.stringify(badges));
    assert.equal(reason({ username: 'alguien', 'user-id': '9', mod: true }), 'insignia');
  });

  test('habituales por mensajes (≥100)', () => {
    const tags = { username: 'fiel', 'user-id': '7', badges: {} };
    assert.equal(reason(tags, { messageCount: 100 }), 'habitual');
    assert.equal(reason(tags, { messageCount: 99 }), null);
    assert.equal(reason(tags, undefined), null);
  });

  test('perdonados con !bots perdonar, por id', () => {
    const forgivenIds = new Set(['55']);
    assert.equal(reason({ username: 'x', 'user-id': '55' }, undefined, { forgivenIds }), 'perdonado');
    assert.equal(reason({ username: 'x', 'user-id': '56' }, undefined, { forgivenIds }), null);
  });

  test('un usuario normal no está protegido', () => {
    assert.equal(reason({ username: 'cuenta_cualquiera', 'user-id': '1', badges: {} }, { messageCount: 3 }), null);
  });
});
