// 10-12: resumen de media hora sin caídas inventadas, risas del chat, rasgos inventados y menciones.
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-123';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const quality = require('../src/ai/quality');
const { buildTimerSummary, chatTopic, blockedChatTopics, LAUGH_GAP_MS } = require('../src/ai/moment-facts');
const { buildMentionSystem, buildTimerSystem } = require('../src/ai/style');
const { buildToneText } = require('../src/ai/prompt-context');

describe('resumen de media hora', () => {
  test('sin caídas ni jefes no habla de caídas ni lleva el total a cero', () => {
    const s = buildTimerSummary({ lines: [], topic: { texto: 'El chat comenta el juego' }, deathCount: 0 });
    assert.equal(s, 'Última media hora: El chat comenta el juego.');
    assert.doesNotMatch(s, /caída|Total/i);
  });
  test('con caídas las cuenta y añade el total', () => {
    const s = buildTimerSummary({ lines: ['3 caídas del streamer'], deathCount: 7 });
    assert.match(s, /3 caídas del streamer/);
    assert.match(s, /Total de caídas del directo hasta ahora: 7/);
  });
  test('sin nada que contar no hay resumen', () => {
    assert.equal(buildTimerSummary({}), '');
  });
  test('el prompt liga caídas y jefes a lo que traiga el resumen', () => {
    assert.match(buildTimerSystem({ game: 'GTA VI' }), /únicamente si el resumen los trae/);
  });
});

describe('risas del chat', () => {
  const NOW = Date.now();
  const L = (users, n, ts = NOW) =>
    Array.from({ length: n }, (_, i) => ({ username: users[i % users.length], message: 'jajajaja', ts }));
  test('dos usuarios riéndose no son «risas»', () => {
    assert.equal(chatTopic(L(['a', 'b'], 6), { now: NOW }), null);
  });
  test('tres usuarios pero solo tres líneas, tampoco', () => {
    assert.equal(chatTopic(L(['a', 'b', 'c'], 3), { now: NOW }), null);
  });
  test('tres usuarios y cuatro líneas sí', () => {
    assert.equal(chatTopic(L(['a', 'b', 'c'], 4), { now: NOW }).categoria, 'risas');
  });
  test('las risas de hace más de 3 minutos no cuentan', () => {
    assert.equal(chatTopic(L(['a', 'b', 'c'], 6, NOW - 4 * 60000), { now: NOW }), null);
  });
  test('tras comentarlas esperan 2 horas', () => {
    const use = (at) => (k) => (k === 'chat_risas' ? { at } : { at: 0 });
    assert.deepEqual(blockedChatTopics(use(NOW - 90 * 60000), NOW), ['risas']);
    assert.deepEqual(blockedChatTopics(use(NOW - LAUGH_GAP_MS - 1000), NOW), []);
  });
});

describe('filtros de redacción', () => {
  test('«partiendo de risa» se rechaza; «partiéndose» y «a partir de» pasan', () => {
    assert.ok(quality.partirWithoutSe('El chat está partiendo de risa con Manu'));
    assert.ok(!quality.partirWithoutSe('El chat está partiéndose con Manu'));
    assert.ok(!quality.partirWithoutSe('A partir de ahora, cuidado'));
  });
  test('rasgos inventados de Manu y Pao', () => {
    for (const t of [
      'Pao sin Wi-Fi, qué drama.',
      'Más lento que Manu un lunes.',
      'Manu es el más tranquilo del canal.',
    ])
      assert.ok(quality.streamerTrait(t), t);
    for (const t of ['Manu sin soltar el mando.', 'Manu sin parar de caer.', 'Pao con el mando.'])
      assert.ok(!quality.streamerTrait(t), t);
  });
  test('el cohost rechaza el rasgo inventado con su regla', () => {
    const r = quality.validateCohost('Pao sin Wi-Fi y aun así el chat se anima, qué grande.', {});
    assert.equal(r.ok, false);
    assert.equal(r.rule, 'rasgo_streamer');
  });
  test('risas del chat solo si el hecho de risas se ofreció', () => {
    const base = 'Menuda partida de juego, vibra la silla de risa con cada intento de Manu.';
    const sin = quality.validateCohost(base, {
      facts: [{ id: 'h1', tipo: 'estado', texto: 'Juegan a Control', claves: ['juego'] }],
    });
    assert.equal(sin.rule, 'risas_sin_hecho');
    const con = quality.validateCohost(base, {
      facts: [
        {
          id: 'h1',
          tipo: 'chat',
          categoria: 'risas',
          texto: 'El chat se está riendo bastante',
          claves: ['chat', 'parte'],
        },
      ],
    });
    assert.notEqual(con.rule, 'risas_sin_hecho');
  });
});

describe('menciones: broma y «contesta a»', () => {
  test('insulto de colegas', () => {
    assert.ok(quality.isPlayfulInsult('No sinverguenza tu majaron'));
    assert.ok(!quality.isPlayfulInsult('Contesta a usuario8 sin vergüenza'));
    assert.match(buildToneText('no sinvergüenza tu majarón'), /pulla cariñosa/);
    assert.doesNotMatch(buildToneText('Contesta a usuario8 sin vergüenza'), /pulla/);
  });
  test('a quién hay que contestar', () => {
    assert.equal(quality.replyTargetOf('Contesta a usuario8 sin vergüenza'), 'usuario8');
    assert.equal(quality.replyTargetOf('contéstale a @Pepe_22 lo que dijo'), 'Pepe_22');
    assert.equal(quality.replyTargetOf('qué tal el juego'), '');
  });
  test('el prompt lleva lo que escribió esa persona', () => {
    const sys = buildMentionSystem({ replyTo: { name: 'usuario8', lines: ['Ps one', 'qué juegazo'] } });
    assert.match(sys, /<contestar_a>[\s\S]*usuario8 escribió hace poco: «Ps one» «qué juegazo»/);
    assert.doesNotMatch(buildMentionSystem({}), /<contestar_a>/);
  });
});

// 18-12: frases, costumbres o gustos inventados de Manu y Pao en las menciones
test('streamerClaim: rechaza atribuciones inventadas salvo que las diga el usuario', () => {
  const quality = require('../src/ai/quality');
  for (const t of [
    'Manu siempre dice que le recuerda a los viernes de infancia.',
    'Pao suele pasarse horas con eso.',
    'A Manu le encanta ese juego.',
    'Manu nunca suelta el mando.',
  ])
    assert.ok(quality.streamerClaim(t, 'Ps one'), t);
  for (const t of ['Manu lleva dos horas con el mando.', 'Esa consola recuerda a los viernes de infancia.'])
    assert.ok(!quality.streamerClaim(t, 'Ps one'), t);
  assert.ok(!quality.streamerClaim('Pues sí, a Manu le encanta.', 'a Manu le encanta la ps one, ¿verdad?'));
  assert.equal(quality.validateMention('Manu siempre dice que sí.', { question: 'hola' }).rule, 'rasgo_streamer');
});
