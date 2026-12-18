// 10-12: hooks ignorados, modelo del registro, raya de los chistes, «gang» y «qué rayos».
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-123';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const chatlog = require('../src/utils/chatlog');
const { speakable: speakableText, hasLatam, validateAuto, anglicism } = require('../src/ai/quality');
const { ignoredHookStreak, hookWaitMs, HOOK_REPLY_WINDOW_MS } = require('../src/ai/hooks');
const { botQuestionFor } = require('../src/ai/patterns');
const chistes = require('../data/chistes.json');

const MIN = 60 * 1000;

describe('modelo del registro (punto 9)', () => {
  test('el revisor y el selector suman latencia pero no pisan el modelo que generó', () => {
    chatlog.runWithOrigin('mencion', () => {
      chatlog.noteAiCall('openai/gpt-oss-120b', 800, 'mention');
      chatlog.noteAiCall('openai/gpt-oss-20b', 300, 'review');
      chatlog.noteAiCall('qwen/qwen3.8-27b', 400, 'pick');
      const meta = chatlog.currentMeta();
      assert.equal(meta.model, 'openai/gpt-oss-120b');
      assert.equal(meta.latencyMs, 1500);
    });
  });

  test('sin tipo (llamadas antiguas) sigue anotando el modelo', () => {
    chatlog.runWithOrigin('otro', () => {
      chatlog.noteAiCall('m1', 10);
      assert.equal(chatlog.currentMeta().model, 'm1');
    });
  });
});

describe('chistes con raya de diálogo (punto 7)', () => {
  test('con keepDashes la raya se queda; sin él pasa a coma', () => {
    const t = '😂 — Ayer llamé a la policía. — ¿Y los detuvo? — Sí, sí.';
    assert.equal(speakableText(t, { keepDashes: true }), t);
    assert.match(speakableText(t), /^😂, Ayer/);
  });

  test('ninguno de los chistes queda con «, ,» ni «.,» al pasar por el filtro de voz', () => {
    for (const c of chistes) {
      const out = speakableText(`😂 ${c}`, { keepDashes: true });
      assert.doesNotMatch(out, /,\s*,|\.,/, out);
    }
  });
});

describe('léxico', () => {
  test('«gang» es un anglicismo y un aviso automático con «gang» se rechaza', () => {
    assert.ok(anglicism('Bienvenido a la gang.'));
    assert.equal(validateAuto('@usuario7 aterriza con fuerza. Bienvenido a la gang.').ok, false);
    assert.equal(validateAuto('@usuario7 aterriza con fuerza. Bienvenido a la pandilla.').ok, true);
  });

  test('«qué rayos» es latinoamericano', () => {
    assert.ok(hasLatam('El chat está perdido, ¿qué rayos ocurre?'));
    assert.ok(!hasLatam('Cae un rayo y el chat se calla.'));
  });
});

describe('hooks ignorados (punto 1)', () => {
  const at = 1_000_000_000_000;
  const hooks = (...ms) => ms.map((m) => ({ at: at + m * MIN }));
  const talk = (...ms) => ms.map((m) => ({ ts: at + m * MIN }));

  test('cuenta los ignorados seguidos y un hook respondido corta la racha', () => {
    const now = at + 100 * MIN;
    assert.equal(ignoredHookStreak(hooks(0, 15, 30), [], now), 3);
    assert.equal(ignoredHookStreak(hooks(0, 15, 30), talk(16), now), 1); // el de 15 tuvo respuesta
    assert.equal(ignoredHookStreak(hooks(0, 15, 30), talk(31), now), 0);
  });

  test('un hook reciente (aún dentro de su ventana) no cuenta todavía', () => {
    const now = at + 2 * MIN;
    assert.equal(ignoredHookStreak(hooks(0), [], now), 0);
    assert.equal(ignoredHookStreak(hooks(0), [], at + HOOK_REPLY_WINDOW_MS + 1), 1);
  });

  test('espera: normal, ×6 con 2 ignorados, ninguno con 3 hasta que el chat reviva', () => {
    const base = 10 * MIN;
    assert.equal(hookWaitMs({ streak: 0, base }), base);
    assert.equal(hookWaitMs({ streak: 1, base }), base);
    assert.equal(hookWaitMs({ streak: 2, base }), 60 * MIN);
    assert.equal(hookWaitMs({ streak: 3, base, messagesSince: 4 }), Infinity);
    assert.equal(hookWaitMs({ streak: 3, base, messagesSince: 5 }), 60 * MIN);
  });
});

describe('pregunta del hook como <tu_pregunta> (punto 2)', () => {
  test('una pregunta de un hook está en el historial del bot y la mención la recibe', () => {
    const now = Date.now();
    const history = [{ msg: '¿Qué consola os marcó de pequeños? 📼', ts: now - 130 * 1000 }];
    assert.equal(botQuestionFor({}, history, { botNames: ['dios_fua'], now }), '¿Qué consola os marcó de pequeños? 📼');
  });
});
