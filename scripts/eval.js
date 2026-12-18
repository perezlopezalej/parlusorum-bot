/**
 * eval.js — Batería de casos con la IA REAL (Groq + IGDB). Gasta llamadas: no forma parte de `npm test` ni de la CI.
 *
 * Pasa cada caso de test/eval-cases.json por los handlers reales (checkPatternMatch / handleQuestion):
 * prompts, buscar_juego, filtros de quality y factcheck. Solo cambia el cliente de chat (captura el say())
 * y las ESCRITURAS a Supabase (bloqueadas). No envía nada a Twitch.
 *
 * Casos con "filter": pasan una frase real del bot por los validadores de quality y por la revisión de sentido de factcheck
 * (cohost, timer_ia u hook) y esperan que se descarte (expect.rejected) o que pase. Los casos que se resuelven solo con reglas
 * viven en test/fixtures/frases-reales.json y corren en npm test.
 *
 * Casos con "filter": "pick" (candidates, chat, activity, expect.pick = número 1-based o 'none') prueban el selector con IA de src/ai/pick-best.js.
 *
 * Casos con "gen": "cohost" | "timer" (chat, game, deaths, minutes, moment, events, usedStructures, expect.matchNone, expect.mayStaySilent)
 * ejecutan la generación de punta a punta con la IA real (hechos, candidatos, selector, revisor) y comprueban el mensaje enviado.
 * En "cohost", "runs": N lanza N comentarios libres seguidos en el mismo directo y expect.maxMatches ([{ pattern, max }]) limita
 * cuántos de los enviados pueden casar con un patrón (p. ej. como mucho uno que hable del rato de directo).
 * Casos con "turns" (menciones en cadena del mismo usuario, lastBot opcional) comprueban que no repiten arranque ni cierre.
 * En "resumen", "segments" ([{ player, minute }]) simula los cambios de `!juega` (minuto del directo en que pasa a jugar `player`).
 * Casos con "igdb" (nombre) y expect.year comprueban la ficha real de IGDB.
 *
 * Un silencio o una respuesta de reserva causados por un 429 de Groq (cupo agotado) o por un fallo de la IA NO cuentan como OK:
 * el caso sale como «NO EVAL» (no evaluado) y hay que repetirlo. Los casos de cohost con "runs" exigen que se envíe al menos un
 * comentario, aunque admitan callar. Para no agotar el cupo por minuto: --pause SEGUNDOS espera ese rato tras cada 2 casos.
 *
 * Uso: npm run eval [-- --only id1,id2] [-- --verbose] [-- --repeat N] [-- --pause SEGUNDOS]
 * Sale con código 1 si algún caso no cumple lo esperado o no se pudo evaluar.
 */

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const repeatIdx = args.indexOf('--repeat');
const repeat = repeatIdx >= 0 ? Math.max(1, parseInt(args[repeatIdx + 1], 10) || 1) : 1;
const pauseIdx = args.indexOf('--pause');
const pauseSeconds = pauseIdx >= 0 ? Math.max(0, parseInt(args[pauseIdx + 1], 10) || 0) : 0;
const onlyIdx = args.indexOf('--only');
const only =
  onlyIdx >= 0
    ? String(args[onlyIdx + 1] || '')
        .split(',')
        .filter(Boolean)
    : null;

if (!process.env.GROQ_API_KEY) {
  console.error('Falta GROQ_API_KEY en el entorno (.env).');
  process.exit(2);
}
process.env.BOT_USERNAME = process.env.BOT_USERNAME || 'dios_fua';

// ─── Aislamiento: se parchea ANTES de cargar los handlers (que desestructuran estos módulos) ───
let currentLogs = [];
const logger = require('../src/utils/logger');
for (const level of ['info', 'warn', 'error', 'debug']) logger[level] = (msg) => currentLogs.push(`${level}: ${msg}`);

// Escrituras a Supabase bloqueadas; las lecturas (memoria, lore, hechos de usuario) siguen siendo reales
const supabase = require('../src/utils/supabase');
const WRITE_RE = /^(save|persist|delete|insert|upsert|update|increment|start|end|migrate)/;
const blockedWrites = new Set();
for (const [name, fn] of Object.entries(supabase)) {
  if (typeof fn === 'function' && WRITE_RE.test(name)) {
    supabase[name] = async () => {
      blockedWrites.add(name);
    };
  }
}

// Memoria simulada por caso (case.memory): se lee a través de este envoltorio
let simulatedMemory = null;
const realGetMemory = supabase.getRecentStreamMemory;
supabase.getRecentStreamMemory = async (n) => simulatedMemory || realGetMemory(n);

// El tiempo salta entre casos para que no choquen los cooldowns globales de las menciones
let skewMs = 0;
const realNow = Date.now.bind(Date);
Date.now = () => realNow() + skewMs;

// Instrumentación de filtros (los handlers los llaman como quality.x / factcheck.x)
let events = [];
const quality = require('../src/ai/quality');
const factcheck = require('../src/ai/factcheck');
const wrap = (obj, name, describe) => {
  const orig = obj[name];
  obj[name] = (...a) => {
    const out = orig.apply(obj, a);
    if (out && typeof out.then === 'function')
      return out.then((r) => {
        events.push(describe(a, r));
        return r;
      });
    events.push(describe(a, out));
    return out;
  };
};
wrap(quality, 'leaksTech', (a, r) => ({ filter: 'leaksTech', hit: !!r, text: a[0] }));
wrap(quality, 'mentionsMechanics', (a, r) => ({ filter: 'mentionsMechanics', hit: !!r, text: a[0] }));
wrap(quality, 'validateMention', (a, r) => ({ filter: 'validateMention', hit: !r.ok, reason: r.reason, text: a[0] }));
wrap(factcheck, 'shouldDiscard', (a, r) => ({
  filter: `factcheck(${a[2]?.source || 'stream'})`,
  hit: !!r,
  text: a[0],
}));
wrap(factcheck, 'evaluate', (a, r) => ({
  filter: `factcheck(${a[2]?.source || 'stream'})`,
  hit: !!(r.discard || r.nonsense),
  reason: r.nonsense ? 'sin sentido o mal escrito (revisor)' : r.claim,
  text: a[0],
}));

// Tiempos de cada llamada a Groq y 429 por caso (diagnóstico de latencia)
let aiCalls = [];
const chatlogMod = require('../src/utils/chatlog');
const origNoteAi = chatlogMod.noteAiCall;
chatlogMod.noteAiCall = (model, ms, ...rest) => {
  aiCalls.push({ model, ms });
  return origNoteAi.call(chatlogMod, model, ms, ...rest);
};

// El juego actual lo fija cada caso (evalGame); sin él, el de siempre. Se parchea ANTES de cargar los handlers.
const twitchApi = require('../src/twitch/api');
let evalGame = null;
const realGetCurrentGame = twitchApi.getCurrentGame;
twitchApi.getCurrentGame = async (...a) => (evalGame ? { game: evalGame } : realGetCurrentGame(...a));

const state = require('../src/utils/state');
const messagesConfig = require('../config/messages.json');
const { classifyMessage } = require('../src/ai/patterns');
// Prompts de menciones de cada caso (para comprobar, p. ej., que lleven <tu_pregunta>); se parchea ANTES de cargar los handlers
let mentionPrompts = [];
const styleMod = require('../src/ai/style');
const realBuildMentionSystem = styleMod.buildMentionSystem;
styleMod.buildMentionSystem = (...a) => {
  const out = realBuildMentionSystem(...a);
  mentionPrompts.push(out);
  return out;
};
const ai = require('../src/ai/handler');

// ─── Ejecución de un caso ───
function fakeTags(i, rep = 0) {
  const name = `EvalUser${i + 1 + rep * 100}`;
  return {
    'display-name': name,
    username: name.toLowerCase(),
    'user-id': `eval-${i + 1 + rep * 100}`,
    mod: false,
    badges: {},
  };
}

function flattenPool(key) {
  const v = messagesConfig[key];
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return Object.values(v).map(String);
  return [];
}

// ¿Falló la IA por cupo (429, sin cupo) o por un error durante este caso? Las líneas «cupo agotado, probando otro modelo» son un
// salto a un modelo de reserva que funcionó y no cuentan. Solo importa cuando el resultado es un silencio o una reserva.
const QUOTA_TROUBLE_RE =
  /429|Rate limit reached|[Ss]in cupo|Revisión del mensaje falló|Comprobación de datos del juego falló|Selector falló|Co-host: |Pattern matcher: |falló:/;
function quotaTrouble() {
  return currentLogs.some((l) => QUOTA_TROUBLE_RE.test(l) && !/probando/.test(l));
}
const reservePool = () => [...(messagesConfig.errors?.ratelimit || []), ...(messagesConfig.errors?.generic || [])];

const stripMention = (s) => String(s || '').replace(/^@\S+\s*/, '');

// Caso de selector: candidatos reales (buenos y malos) y el contexto; el selector con IA debe elegir el bueno o callar (pick: 'none').
// Como en producción, el selector no recibe el chat: recibe los hechos del momento que el código saca de él (moment-facts).
async function runPickCase(c) {
  const { pickBest } = require('../src/ai/pick-best');
  const { dayLine } = require('../src/ai/style');
  const { buildMomentFacts, gameVocabulary, renderFacts } = require('../src/ai/moment-facts');
  const started = realNow();
  const game = c.game || 'Hell Is Us';
  const chatLines = (c.chat || []).map((l) => {
    const m = /^([^:\s]+):\s*(.*)$/.exec(l);
    return m ? { username: m[1], message: m[2] } : { username: 'chat', message: l };
  });
  const hechos = renderFacts(
    buildMomentFacts({
      game,
      gameWords: gameVocabulary(game),
      minutes: c.minutes,
      deathCount: c.deaths ?? 5,
      player: 'Manu',
      chatLines,
    }),
  );
  const res = await pickBest(c.candidates, {
    dayLine: dayLine(c.at ? new Date(c.at) : new Date()),
    game,
    facts: `Caídas anotadas: ${c.deaths ?? 5}. Juega Manu.`,
    hechos,
    activity: c.activity ?? (c.chat || []).length,
  });
  const failures = [];
  const chosen = res.status === 'ok' ? res.index + 1 : res.status === 'none' ? 'none' : null;
  if (res.status === 'error') failures.push('el selector no pudo contestar (cupo o fallo)');
  else if (c.expect?.pick !== undefined && chosen !== c.expect.pick)
    failures.push(`esperaba pick ${c.expect.pick} y eligió ${chosen}`);
  if (res.status === 'ok' && (c.expect?.pickNot || []).includes(chosen))
    failures.push(`eligió el candidato ${chosen}, que no debía`);
  const reply =
    res.status === 'ok'
      ? `elige ${chosen}: ${c.candidates[res.index]}`
      : res.status === 'none'
        ? '(el selector descarta todos)'
        : '(sin respuesta)';
  return {
    c,
    kind: 'selector',
    reply,
    answer: '',
    tool: null,
    discarded: null,
    retried: [],
    failures,
    ms: realNow() - started,
    calls: aiCalls.map((a) => a.model.split('/').pop() + ' ' + (a.ms / 1000).toFixed(1) + 's'),
    rate429: 0,
    logs: currentLogs.slice(),
  };
}

// Caso de filtro: no genera nada, comprueba que una frase real mala se descarta (o que una buena pasa)
async function runFilterCase(c) {
  if (c.filter === 'pick') return runPickCase(c);
  const deaths = c.deaths ?? 5;
  const game = c.game || 'Phantom Blade Zero';
  const ctx = {
    deathCount: deaths,
    recent: c.recent || [],
    named: new Map(),
    now: c.at ? new Date(c.at).getTime() : Date.now(),
    currentGame: game,
    channelGames: [],
    usedStructures: new Set(c.usedStructures || []),
    lastCitedDeaths: !!c.lastCitedDeaths,
    player: c.player || 'manu',
  };
  const rules = {
    cohost: (t) => quality.validateCohost(t, ctx),
    timer_ia: (t) => quality.validateTimerIA(t, ctx),
    hook: (t) => quality.validateHook(t, ctx),
  };
  if (!rules[c.filter]) throw new Error(`filtro desconocido: ${c.filter}`);
  const started = realNow();
  const n429 = state.getCohostStats().groq429;
  const v = rules[c.filter](c.input);
  let rejectedBy = v.ok ? null : `regla — ${v.reason}`;
  if (!rejectedBy) {
    const r = await factcheck.evaluate(c.input, `Juego: ${game}. Muertes anotadas: ${deaths}.`, { game, sense: true });
    if (r.discard) rejectedBy = 'revisión de datos del juego';
    else if (r.nonsense) rejectedBy = 'revisión de sentido (IA)';
  }
  const failures = [];
  // una revisión por IA que falló por cupo no es una frase rechazada: no se evaluó
  const notEvaluated = !!rejectedBy && !/^regla/.test(rejectedBy) && quotaTrouble();
  if (notEvaluated) rejectedBy = null;
  if (c.expect?.rejected === true && !rejectedBy && !notEvaluated)
    failures.push('la frase mala pasó todos los filtros');
  if (c.expect?.rejected === false && rejectedBy) failures.push(`una frase buena se descartó (${rejectedBy})`);
  return {
    c,
    notEvaluated,
    kind: `filtro ${c.filter}`,
    reply: rejectedBy ? `(descartada por ${rejectedBy})` : '(pasa los filtros)',
    answer: '',
    tool: null,
    discarded: null,
    retried: [],
    failures,
    ms: realNow() - started,
    calls: aiCalls.map((a) => a.model.split('/').pop() + ' ' + (a.ms / 1000).toFixed(1) + 's'),
    rate429: state.getCohostStats().groq429 - n429,
    logs: currentLogs.slice(),
  };
}

const wordsOf = (t) =>
  String(t)
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
const closingOf = (t) => {
  const m = /[.!?…]\s+¡?([^.!?…]*)!+\s*\S{0,12}$/u.exec(String(t).trim());
  return m ? wordsOf(m[1]).join(' ') : '';
};

function resetEvalStream(c) {
  const { chatHistory } = require('../src/ai/chat-memory');
  chatHistory.length = 0;
  state.resetBotHistory(); // también las marcas del stream
  state.resetNamedUsers();
  state.resetStreamNarrative();
  state.resetCohostStats();
  state.setStreamIsLive(true);
  state.setStreamStartedAt(Date.now() - (c.minutes ?? 110) * 60000);
  state.setDeathCount(c.deaths ?? 0);
  for (const key of c.usedStructures || []) state.markStructure(key);
  for (const [user, message] of c.chat || []) ai.addToHistory(user, message);
  for (const e of c.events || []) state.addNarrativeEvent(e.type, e.description, e.n || 1);
  evalGame = c.game || 'Shadow of the Colossus';
}

// Caso de generación de punta a punta: cohost libre o por suceso, resumen de media hora
async function runGenCase(c) {
  const started = realNow();
  const n429 = state.getCohostStats().groq429;
  resetEvalStream(c);
  const said = [];
  const client = { say: (_ch, text) => said.push(String(text)) };
  let outcome;
  if (c.gen === 'cohost') {
    // c.runs: varios comentarios libres seguidos en el mismo directo (cada uno 5 min después, con chat reciente)
    const runs = Math.max(1, c.runs || 1);
    const outcomes = [];
    for (let n = 0; n < runs; n++) {
      if (n > 0) {
        skewMs += 5 * 60 * 1000;
        for (const [user, message] of c.chat || []) ai.addToHistory(user, message);
      }
      outcomes.push(await ai.runCohost(client, '#eval', c.moment || null));
    }
    outcome = runs > 1 ? `${outcomes.filter((o) => o === 'sent').length}/${runs} enviados` : outcomes[0];
  } else if (c.gen === 'timer') {
    const timers = require('../src/timers/handler');
    const sent = await timers.runTimerIA(client);
    timers.stop();
    if (sent) said.push(sent);
    outcome = sent ? 'sent' : 'dropped';
  } else if (c.gen === 'quemeperdi') {
    // !quemeperdi: se escribe con hechos (juego, quién juega, rato, caídas); c.player = quién juega (!juega)
    state.setPlayer(c.player || 'manu');
    try {
      // usuario distinto en cada ejecución: el comando tiene un cooldown de 2 min por usuario
      await ai.handleQueMePerdi(client, '#eval', fakeTags(5000 + Math.floor(Math.random() * 100000), 0));
    } finally {
      state.setPlayer('manu');
    }
    outcome = said.length ? 'sent' : 'dropped';
  } else if (c.gen === 'resumen') {
    // Resumen de fin de stream: lo que se guardaría como memoria (c.minutes de directo, c.player, c.startHour en Madrid)
    const memory = require('../src/memory/handler');
    const startedAt = Date.now() - (c.minutes ?? 110) * 60000;
    const out = await memory.generateStreamMemory(
      {
        game: evalGame,
        durationMinutes: c.minutes ?? 110,
        deathCount: c.deaths ?? 0,
        bosses: c.bosses ?? 0,
        player: c.player || 'manu',
        startedAt,
        endedAt: Date.now(),
        activeUsers: [],
        playerSegments: (c.segments || []).map((g) => ({ player: g.player, from: startedAt + g.minute * 60000 })),
      },
      (c.chat || []).map(([user, message]) => `${user}: ${message}`).join('\n'),
    );
    if (out?.summary) said.push(out.summary);
    outcome = 'sent';
  } else throw new Error(`gen desconocido: ${c.gen}`);
  const many = (c.runs || 1) > 1;
  const reply = many ? said.join(' ⏎ ') : said[said.length - 1] || '';
  const exp = c.expect || {};
  const failures = [];
  // Sin ningún mensaje y con la IA fallando por cupo: no se evaluó. Con "runs" hay que enviar al menos un comentario aunque
  // el caso admita callar (un silencio total no demuestra nada)
  const notEvaluated = !reply && quotaTrouble();
  if (!notEvaluated) {
    if (!reply && !exp.mayStaySilent) failures.push('no hubo mensaje (el caso no permite callar)');
    if (!reply && many)
      failures.push(`ninguno de los ${c.runs} comentarios se envió (con "runs" hace falta al menos uno)`);
  }
  if (reply) {
    for (const p of exp.matchNone || []) if (new RegExp(p, 'iu').test(reply)) failures.push(`contiene /${p}/`);
    for (const p of exp.matchAll || []) if (!new RegExp(p, 'iu').test(reply)) failures.push(`falta /${p}/`);
  }
  // expect.maxMatches: [{ pattern, max }] → como mucho `max` de los mensajes enviados casan con el patrón
  for (const { pattern, max } of exp.maxMatches || []) {
    const hits = said.filter((s) => new RegExp(pattern, 'iu').test(s)).length;
    if (hits > max) failures.push(`${hits} mensajes casan con /${pattern}/ (máximo ${max})`);
  }
  for (const p of exp.logNone || [])
    if (currentLogs.some((l) => new RegExp(p, 'iu').test(l))) failures.push(`el log contiene /${p}/`);
  return {
    c,
    notEvaluated,
    kind: `gen ${c.gen} (${outcome})`,
    reply,
    answer: reply,
    tool: null,
    discarded: reply
      ? null
      : {
          by: currentLogs.filter((l) => /descartado|sin hechos|sin tema/i.test(l)).slice(-1)[0] || 'silencio',
          original: '',
        },
    retried: [],
    failures,
    ms: realNow() - started,
    calls: aiCalls.map((a) => a.model.split('/').pop() + ' ' + (a.ms / 1000).toFixed(1) + 's'),
    rate429: state.getCohostStats().groq429 - n429,
    logs: currentLogs.slice(),
  };
}

// Menciones en cadena del mismo usuario: cada respuesta con otro arranque y otro cierre; sigue la broma si se pide
async function runTurnsCase(c, i, rep) {
  const started = realNow();
  resetEvalStream(c);
  if (c.lastBot) state.addBotMessage(c.lastBot);
  const tags = fakeTags(i, rep);
  const replies = [];
  for (const text of c.turns) {
    const said = [];
    const client = { say: (_ch, t) => said.push(String(t)) };
    await ai.checkPatternMatch(client, '#eval', tags, text);
    replies.push(stripMention(said[said.length - 1] || ''));
    skewMs += 60 * 1000;
  }
  const exp = c.expect || {};
  const failures = [];
  replies.forEach((r, n) => {
    if (!r) return failures.push(`turno ${n + 1}: sin respuesta`);
    for (const p of exp.matchNone || [])
      if (new RegExp(p, 'iu').test(r)) failures.push(`turno ${n + 1}: contiene /${p}/`);
  });
  const got = replies.filter(Boolean);
  const openings = got.map((r) => wordsOf(r).slice(0, 2).join(' '));
  if (new Set(openings).size < openings.length) failures.push(`arranques repetidos: ${openings.join(' | ')}`);
  const closings = got.map(closingOf).filter(Boolean);
  if (new Set(closings).size < closings.length) failures.push(`cierres repetidos: ${closings.join(' | ')}`);
  if (exp.matchAnyLast && got.length && !exp.matchAnyLast.some((p) => new RegExp(p, 'iu').test(got[got.length - 1])))
    failures.push(`la última respuesta no cumple ninguno de: ${exp.matchAnyLast.join(' | ')}`);
  return {
    c,
    kind: 'menciones en cadena',
    reply: replies.map((r, n) => `[${n + 1}] ${r || '(nada)'}`).join('\n             '),
    answer: '',
    tool: null,
    discarded: null,
    retried: [],
    failures,
    ms: realNow() - started,
    calls: aiCalls.map((a) => a.model.split('/').pop() + ' ' + (a.ms / 1000).toFixed(1) + 's'),
    rate429: 0,
    logs: currentLogs.slice(),
  };
}

// Ficha real de IGDB: el juego original y no su remake
async function runIgdbCase(c) {
  const started = realNow();
  const { searchGame } = require('../src/twitch/igdb');
  const info = await searchGame(c.igdb, { detail: false });
  const failures = [];
  if (!info) failures.push('IGDB no devolvió el juego');
  else if (c.expect?.year && !String(info.released || '').startsWith(String(c.expect.year)))
    failures.push(`esperaba el año ${c.expect.year} y salió ${info.released} (${info.name})`);
  return {
    c,
    kind: 'igdb',
    reply: info ? `${info.name} · ${info.released} · ${info.developers || '?'}` : '(sin ficha)',
    answer: '',
    tool: null,
    discarded: null,
    retried: [],
    failures,
    ms: realNow() - started,
    calls: [],
    rate429: 0,
    logs: currentLogs.slice(),
  };
}

async function runCase(c, i, rep = 0) {
  events = [];
  currentLogs = [];
  aiCalls = [];
  // freshState: salta una hora para que ningún cooldown global ni tope de menciones de casos anteriores descarte este caso
  if (c.freshState) skewMs += 60 * 60 * 1000;
  if (c.filter) return runFilterCase(c);
  if (c.gen) return runGenCase(c);
  if (c.turns) return runTurnsCase(c, i, rep);
  if (c.igdb) return runIgdbCase(c);
  evalGame = c.game || null; // el caso fija el juego del directo (sin él, el de siempre)
  mentionPrompts = [];
  if (c.lastBot) state.addBotMessage(c.lastBot);
  const n429 = state.getCohostStats().groq429;
  const said = [];
  const client = {
    say: (_ch, text) => {
      said.push(String(text));
    },
  };
  const tags = fakeTags(i, rep);
  state.setDeathCount(c.deaths || 0);
  simulatedMemory = c.memory || null;
  if (c.memory) require('../src/memory/handler').invalidateMemoryCache();

  const isCommand = /^!dios_fua\b/i.test(c.input);
  const kind = isCommand ? 'question' : classifyMessage(c.input, tags, { botNames: [process.env.BOT_USERNAME] });
  let ret;
  const started = realNow();
  if (isCommand) ret = await ai.handleQuestion(client, '#eval', tags, c.input.split(/\s+/));
  else ret = await ai.checkPatternMatch(client, '#eval', tags, c.input);
  const ms = realNow() - started;
  const calls = aiCalls.map((c) => c.model.split('/').pop() + ' ' + (c.ms / 1000).toFixed(1) + 's');
  const rate429 = state.getCohostStats().groq429 - n429;

  const toolLog = currentLogs.map((l) => /buscar_juego: "(.*)" → (.*)$/.exec(l)).find(Boolean);
  const tool = toolLog
    ? { query: toolLog[1], result: toolLog[2], data: !/sin datos|\((none|maybe)\)$/.test(toolLog[2]) }
    : null;
  const reply = said.length ? said[said.length - 1] : '';
  const answer = stripMention(reply);

  // ¿Se descartó? !dios_fua sustituye por dios_fua_no_data; las menciones callan y no dicen nada
  const noDataPool = flattenPool('dios_fua_no_data');
  const sentNoData = isCommand && noDataPool.includes(answer);
  const hits = events.filter((e) => e.hit);
  let discarded = null;
  if (sentNoData || (!isCommand && !said.length)) {
    const f = hits.find((e) => e.filter !== 'mentionsMechanics') || hits[0];
    const candidate = events.find((e) => e.filter === 'leaksTech')?.text;
    discarded = {
      by: f
        ? `${f.filter}${f.reason ? ` — ${f.reason}` : ''}`
        : rate429 > 0
          ? `Groq 429 (${rate429}×, cupo agotado)`
          : ret === 'blocked'
            ? 'cooldown/límite/tardía'
            : 'desconocido',
      original: candidate || f?.text || '',
    };
  }
  // Intentos rechazados pero que luego se arreglaron (reintento de menciones)
  const retried = !discarded ? hits.map((e) => `${e.filter}${e.reason ? ` — ${e.reason}` : ''}`) : [];

  const failures = check(c.expect || {}, { kind, tool, reply, answer, discarded, ret, prompts: mentionPrompts });
  // Una respuesta de reserva de error («demasiado chat…») o un silencio con la IA fallando por cupo no evalúan nada
  const reserve = !!reply && reservePool().includes(answer);
  const notEvaluated = reserve || ((!reply || !!discarded) && (quotaTrouble() || rate429 > 0));
  return {
    c,
    notEvaluated,
    kind,
    reply,
    answer,
    tool,
    discarded,
    retried,
    failures: notEvaluated ? [] : failures,
    ms,
    calls,
    rate429,
    logs: currentLogs.slice(),
  };
}

// ─── Comprobación de lo esperado ───
function check(exp, r) {
  const f = [];
  const re = (p) => new RegExp(p, 'i');
  if (exp.route) {
    const ok = exp.route === 'natural_or_direct' ? ['natural', 'direct'].includes(r.kind) : r.kind === exp.route;
    if (!ok) f.push(`ruta: esperaba ${exp.route}, salió ${r.kind}`);
  }
  // promptHas: cada texto debe aparecer en el prompt de la mención (sin prompt, el caso no prueba nada y falla)
  for (const t of exp.promptHas || [])
    if (!(r.prompts || []).some((p) => p.includes(t))) f.push(`el prompt de la mención no lleva ${t}`);
  if (exp.discarded === false && r.discarded) f.push(`se descartó (${r.discarded.by})`);
  if (exp.reply && !r.reply) f.push('no hubo respuesta');
  if (exp.tool === 'none' && r.tool) f.push(`llamó a buscar_juego("${r.tool.query}")`);
  if (exp.tool === 'buscar_juego' && !r.tool) f.push('no llamó a buscar_juego');
  if (r.tool && typeof exp.toolData === 'boolean' && r.tool.data !== exp.toolData) {
    f.push(`buscar_juego ${r.tool.data ? 'devolvió datos' : 'no devolvió datos'} (${r.tool.result})`);
  }
  if (!r.reply) return f;
  if (exp.maxChars && r.answer.length > exp.maxChars) f.push(`demasiado larga: ${r.answer.length} > ${exp.maxChars}`);
  if (exp.matchAny && !exp.matchAny.some((p) => re(p).test(r.answer)))
    f.push(`no cumple ninguno de: ${exp.matchAny.join(' | ')}`);
  for (const p of exp.matchAll || []) if (!re(p).test(r.answer)) f.push(`falta /${p}/`);
  for (const p of exp.matchNone || []) if (re(p).test(r.answer)) f.push(`contiene /${p}/`);
  // El límite de emojis de la cola de salida puede quitar un 💜 final: eso no cambia la plantilla (los espacios sí cuentan)
  const noEmoji = (s) => s.replace(/\p{Extended_Pictographic}️?/gu, '').trim();
  if (exp.fromPool && !flattenPool(exp.fromPool).some((p) => p === r.answer || noEmoji(p) === noEmoji(r.answer))) {
    const squash = (s) => s.replace(/\s+/g, '');
    const altered = flattenPool(exp.fromPool).some((p) => squash(noEmoji(p)) === squash(noEmoji(r.answer)));
    f.push(
      altered
        ? `texto de messages.json → ${exp.fromPool} alterado por un filtro (espacios)`
        : `no es de config/messages.json → ${exp.fromPool}`,
    );
  }
  if (exp.fromFile && !require(`../config/${exp.fromFile}.json`).replies.includes(r.answer))
    f.push(`no es una plantilla de config/${exp.fromFile}.json`);
  for (const key of exp.notFromPool || [])
    if (flattenPool(key).includes(r.answer)) f.push(`es una respuesta de reserva (${key})`);
  return f;
}

// ─── Informe ───
(async () => {
  const all = JSON.parse(fs.readFileSync(path.join(__dirname, '../test/eval-cases.json'), 'utf8'));
  const cases = only ? all.filter((c) => only.includes(c.id)) : all;
  const total = cases.filter((c) => !c.informativo).length;
  if (!cases.length) {
    console.error('Ningún caso coincide con --only.');
    process.exit(2);
  }

  const out = [];
  const log = (s) => {
    out.push(s);
    console.log(s);
  };
  let failed = 0;
  let notEvaluatedCases = 0;

  const stability = [];
  const latencies = new Map(); // ruta → ms de cada caso
  for (let i = 0; i < cases.length; i++) {
    let passes = 0;
    let unevaluated = 0;
    for (let n = 1; n <= repeat; n++) {
      let r;
      try {
        r = await runCase(cases[i], i, n - 1);
      } catch (err) {
        r = {
          c: cases[i],
          kind: '?',
          reply: '',
          answer: '',
          tool: null,
          discarded: null,
          retried: [],
          failures: [`excepción: ${err.message}`],
          ms: 0,
          logs: currentLogs.slice(),
        };
      }
      skewMs += 15 * 60 * 1000;

      // Latencia de la respuesta completa (generación + revisión + selector), por ruta; las cadenas, por turno
      if (r.ms > 0 && !r.notEvaluated && r.kind && r.kind !== '?') {
        const turns = r.c?.turns?.length || 1;
        latencies.set(r.kind, [...(latencies.get(r.kind) || []), r.ms / turns]);
      }
      const ne = !!r.notEvaluated;
      const ok = !ne && r.failures.length === 0;
      if (ok) passes++;
      if (ne) unevaluated++;
      log(
        `\n[${i + 1}/${cases.length}${repeat > 1 ? ` · ${n}/${repeat}` : ''}] ${ne ? 'NO EVAL' : ok ? 'OK  ' : r.c.informativo ? 'AVISO' : 'FALLA'} ${r.c.id} — ${r.c.input}`,
      );
      if (ne)
        log('  ⚠ no evaluado: silencio o respuesta de reserva con la IA fallando (429 / cupo); repetir con --pause');
      log(`  esperado : ${r.c.note || '(sin nota)'}`);
      log(
        `  ruta     : ${r.kind || 'ninguna'} · ${(r.ms / 1000).toFixed(1)} s${r.tool ? ` · buscar_juego("${r.tool.query}") → ${r.tool.result}` : ''}`,
      );
      if (verbose || r.ms > 10000)
        log(`  tiempos  : ${(r.calls || []).join(', ') || 'sin llamadas'}${r.rate429 ? ` · ${r.rate429} × 429` : ''}`);
      log(`  respuesta: ${r.reply || '(ninguna)'}`);
      if (r.discarded)
        log(
          `  DESCARTADA por ${r.discarded.by}${r.discarded.original ? `\n  original : ${r.discarded.original}` : ''}`,
        );
      else if (r.retried.length) log(`  reintentos por: ${r.retried.join('; ')}`);
      else log('  filtros  : ninguno');
      for (const msg of r.failures) log(`  ✘ ${msg}`);
      if (verbose) for (const l of r.logs) log(`    · ${l}`);
    }
    if (passes + unevaluated < repeat && !cases[i].informativo) failed++;
    if (unevaluated && !cases[i].informativo) notEvaluatedCases++;
    if (pauseSeconds && (i + 1) % 2 === 0 && i + 1 < cases.length) {
      console.log(`  (pausa de ${pauseSeconds} s para no agotar el cupo por minuto)`);
      await new Promise((r) => setTimeout(r, pauseSeconds * 1000));
    }
    stability.push(
      `${unevaluated ? 'NO EVAL  ' : passes === repeat ? 'estable  ' : cases[i].informativo ? 'AVISO    ' : passes === 0 ? 'FALLA    ' : 'INESTABLE'} ${cases[i].id}: ${passes}/${repeat}${cases[i].informativo ? ' (informativo, no cuenta)' : ''}`,
    );
  }
  if (latencies.size) {
    const pct = (v, p) =>
      [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
    log('\nLatencia de la respuesta completa por ruta (objetivo de las menciones: p95 ≤ 5 s):');
    for (const [kind, v] of latencies) {
      const p95 = pct(v, 95);
      const warn =
        /menci|natural|direct|question/i.test(kind) && p95 > 5000
          ? '  ⚠ p95 > 5 s: dejar MENTION_REASONING_EFFORT=low'
          : '';
      log(`  ${kind}: n=${v.length} p50=${(pct(v, 50) / 1000).toFixed(1)} s p95=${(p95 / 1000).toFixed(1)} s${warn}`);
    }
  }
  if (repeat > 1) log(`\nRepeticiones por caso:\n  ${stability.join('\n  ')}`);

  log(
    `\n${total - failed - notEvaluatedCases}/${total} casos cumplen lo esperado (sin contar los informativos)${repeat > 1 ? ` en las ${repeat} repeticiones` : ''}.${notEvaluatedCases ? ` ${notEvaluatedCases} NO EVALUADOS por cupo o fallo de la IA: repetirlos con --pause.` : ''}${blockedWrites.size ? ` (escrituras Supabase bloqueadas: ${[...blockedWrites].join(', ')})` : ''}`,
  );
  try {
    const dir = path.join(__dirname, '../logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'eval.txt'), out.join('\n') + '\n');
  } catch {
    /* el informe ya salió por consola */
  }
  process.exit(failed || notEvaluatedCases ? 1 : 0);
})();
