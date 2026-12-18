// 10-12, punto 10: cupo real de Groq (10 RPM, 100 RPD por modelo), menos llamadas del cohost.
process.env.GROQ_API_KEY = process.env.GROQ_API_KEY || 'test';
process.env.EVENTSUB_SECRET = process.env.EVENTSUB_SECRET || 'secreto-de-pruebas-123';

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const cohost = require('../src/ai/cohost');
const router = require('../src/utils/ai-router');
const state = require('../src/utils/state');
const { buildCohostSystem } = require('../src/ai/style');

describe('cohost: menos peticiones por mensaje', () => {
  test('5 candidatos por defecto', () => {
    assert.equal(cohost.COHOST_CANDIDATES, 5);
  });
  test('el prompt pide hasta 5 comentarios, uno por hecho, con ordinales para todos', () => {
    const facts = ['h1', 'h2', 'h3', 'h4', 'h5'].map((id) => ({ id, tipo: 'estado' }));
    const sys = buildCohostSystem({ form: { text: '' }, candidates: 5, facts });
    assert.match(sys, /Escribe 5 comentarios/);
    assert.match(sys, /el cuarto parte del hecho h4 y el quinto parte del hecho h5/);
    assert.doesNotMatch(sys, /undefined/);
  });
  test('un solo hecho: 3 comentarios con 5 candidatos, el de tiempo uno', () => {
    const one = buildCohostSystem({ form: { text: '' }, candidates: 5, facts: [{ id: 'h1', tipo: 'estado' }] });
    assert.match(one, /3 comentarios con giros distintos/);
    const time = buildCohostSystem({ form: { text: '' }, candidates: 5, facts: [{ id: 'h1', tipo: 'tiempo' }] });
    assert.match(time, /1 comentario sobre el hecho h1/);
  });
  test('solo se reintenta si lo tumbó el código y quedan más de 30 peticiones', () => {
    assert.equal(cohost.retryWorthwhile('quality:mayusculas', 80), true);
    assert.equal(cohost.retryWorthwhile('vacio', 80), true);
    assert.equal(cohost.retryWorthwhile('error', 80), true);
    assert.equal(cohost.retryWorthwhile('selector', 80), false);
    assert.equal(cohost.retryWorthwhile('sentido', 80), false);
    assert.equal(cohost.retryWorthwhile('factcheck', 80), false);
    assert.equal(cohost.retryWorthwhile('quality:hecho', 30), false);
    assert.equal(cohost.retryWorthwhile('quality:hecho', 31), true);
  });
  test('se repara lo determinista: mayúsculas raras y título incompleto', () => {
    assert.equal(
      cohost.repairCandidate('Menuda ChurrasCada de caída, Manu.', 'Control'),
      'Menuda churrascada de caída, Manu.',
    );
    assert.equal(
      cohost.repairCandidate('Manu sigue en Horizon.', 'Horizon Forbidden West'),
      'Manu sigue en Horizon Forbidden West.',
    );
    assert.equal(
      cohost.repairCandidate('Cinco caídas y Manu sigue, FUA.', 'Control'),
      'Cinco caídas y Manu sigue, FUA.',
    );
  });
});

describe('peticiones que quedan', () => {
  beforeEach(() => state.resetAiUsage());
  test('aiRequestsLeft descuenta las del día del modelo principal', () => {
    assert.equal(router.aiRequestsLeft('cohost'), 100);
    for (let i = 0; i < 70; i++) state.startAiRequest('groq', 'openai/gpt-oss-120b', 0, Date.now() - 120000);
    assert.equal(router.aiRequestsLeft('cohost'), 30);
    assert.equal(router.aiRequestsLeft('review'), 100, 'el 20b tiene su propio cupo');
  });
});

describe('menciones: contexto de conversación y razonamiento', () => {
  const chat = require('../src/ai/chat-memory');
  const { buildRequest } = router;
  test('los mensajes del usuario en el chat entran en su conversación; los dirigidos al bot, no', () => {
    process.env.BOT_USERNAME = 'dios_fua';
    chat.addToHistory('lola', 'qué juegazo', 'u-lola');
    chat.addToHistory('lola', '@dios_fua hola', 'u-lola');
    chat.addToHistory('lola', 'dios fua tú qué dices', 'u-lola');
    chat.addToUserConversation('u-lola', 'user', 'lola: pregunta', 'mention');
    chat.addToUserConversation('u-lola', 'assistant', 'respuesta', 'mention');
    chat.addToUserConversation('u-lola', 'user', 'lola: cosa del !dios_fua', 'diosfua');
    const conv = chat.getUserConversation('u-lola', { origins: ['mention', 'chat'], maxAgeMs: 600000 });
    assert.deepEqual(
      conv.map((m) => m.content),
      ['lola: qué juegazo', 'lola: pregunta', 'respuesta'],
    );
  });
  test('la antigüedad máxima se respeta', () => {
    chat.addToUserConversation('u-vieja', 'user', 'vieja: hola', 'chat');
    assert.equal(chat.getUserConversation('u-vieja', { origins: ['chat'], maxAgeMs: -1 }).length, 0);
  });
  test('un usuario guarda como mucho 10 mensajes', () => {
    for (let i = 0; i < 14; i++) chat.addToUserConversation('u-charla', 'user', `x: ${i}`, 'chat');
    assert.equal(chat.getUserConversation('u-charla', { origins: ['chat'] }).length, 10);
  });
  test('con razonamiento medium el router da más holgura de tokens que con low', () => {
    const l = { provider: 'groq', model: 'openai/gpt-oss-120b' };
    const low = buildRequest(l, { max_tokens: 100, messages: [] });
    const medium = buildRequest(l, { max_tokens: 100, messages: [], reasoning_effort: 'medium' });
    assert.equal(low.reasoning_effort, 'low');
    assert.equal(medium.reasoning_effort, 'medium');
    assert.ok(medium.max_tokens > low.max_tokens);
    assert.equal(
      buildRequest({ provider: 'groq', model: 'qwen/qwen3.8-27b' }, { reasoning_effort: 'medium' }).reasoning_effort,
      undefined,
    );
  });
});

describe('latencia en el registro de calidad', () => {
  const { percentile, latencyByOrigin, formatQualityLog } = require('../src/privacy/quality-log');
  test('percentil por rango', () => {
    assert.equal(percentile([], 50), null);
    assert.equal(percentile([1000, 2000, 3000, 4000, 9000], 50), 3000);
    assert.equal(percentile([1000, 2000, 3000, 4000, 9000], 95), 9000);
  });
  test('latencia por origen y línea del informe', () => {
    const lines = [
      { who: 'bot', origin: 'mencion', latency_ms: 2000, text: 'a', t: '10:00:00' },
      { who: 'bot', origin: 'mencion', latency_ms: 6000, text: 'b', t: '10:01:00' },
      { who: 'bot', origin: 'cohost', text: 'c', t: '10:02:00' },
      { who: 'ana', text: 'hola', t: '10:03:00' },
    ];
    assert.deepEqual(latencyByOrigin(lines), { mencion: { n: 2, p50: 2000, p95: 6000 } });
    const text = formatQualityLog([{ kind: 'entry', payload: { lines } }]);
    assert.match(text, /mencion: n=2 p50=2000 p95=6000/);
    assert.match(text, /\[mencion 2\.0s\]/);
  });
});

describe('cupo diario: ventana deslizante de 24 h', () => {
  const l = { key: 'groq:openai/gpt-oss-120b', model: 'openai/gpt-oss-120b' };
  const H = 3600 * 1000;
  beforeEach(() => {
    state.resetAiUsage();
    state.resetGroqLimits();
  });
  test('las peticiones salen de la cuenta a las 24 h, no a medianoche UTC', () => {
    const t0 = Date.UTC(2026, 11, 18, 22, 0);
    for (let i = 0; i < 30; i++) state.startAiRequest('groq', 'openai/gpt-oss-120b', 0, t0);
    assert.equal(router.dayRequestsLeft(l, t0 + 3 * H), 70); // pasa la medianoche UTC y siguen contando
    assert.equal(router.dayRequestsLeft(l, t0 + 23 * H), 70);
    assert.equal(router.dayRequestsLeft(l, t0 + 24 * H + 1), 100);
  });
  test('guarda como mucho 100 horas por modelo', () => {
    const t0 = Date.UTC(2026, 11, 18, 10, 0);
    for (let i = 0; i < 130; i++) state.startAiRequest('groq', 'openai/gpt-oss-120b', 0, t0 + i);
    assert.equal(state.getAiWindowRequests(l.key, t0 + 1000), 100);
  });
  test('la cabecera de Groq manda sobre el contador propio mientras esté vigente', () => {
    const t0 = Date.UTC(2026, 11, 18, 10, 0);
    for (let i = 94; i >= 0; i--) state.startAiRequest('groq', 'openai/gpt-oss-120b', 0, t0 - i * 600000);
    assert.equal(router.overBudget(l, 0, t0 + 1000), true); // 5 de margen < reserva 10
    state.noteGroqLimits(l.key, { remainingRequests: 60, resetRequestsMs: 3600000 }, t0 + 1000);
    assert.equal(router.dayRequestsLeft(l, t0 + 2000), 60);
    assert.equal(router.overBudget(l, 0, t0 + 2000), false);
  });
  test('las horas se guardan en bot_state y se restauran sin duplicar, aunque cambie el día UTC', () => {
    const t0 = Date.UTC(2026, 11, 18, 22, 0);
    for (let i = 0; i < 12; i++) state.startAiRequest('groq', 'openai/gpt-oss-120b', 0, t0 + i * 1000);
    const saved = JSON.parse(JSON.stringify(state.exportGroqDay(t0 + 60000)));
    state.resetAiUsage();
    const later = t0 + 3 * H;
    state.mergeGroqDay(saved, later);
    state.mergeGroqDay(saved, later);
    assert.equal(state.getAiWindowRequests(l.key, later), 12);
  });
});
