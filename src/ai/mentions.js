// Menciones al bot, provocaciones y orden de callarse.
const channelConfig = require('../../config/channel.json');
const messagesConfig = require('../../config/messages.json');
const { getCurrentGame, lookupGameInfo } = require('../twitch/api');
const {
  getChatterNames,
  getPlayer,
  pauseFreeCohost,
  isTriviaActive,
  isSilenced,
  isReactive,
  getBotHistory,
  addBotMessage,
  getDeathCount,
  markNamed,
  markStructure,
  getUsedStructures,
  noteMentionFua,
  getMentionFuaHistory,
  recordFilterDiscard,
  recordPlaceShadow,
} = require('../utils/state');
const factcheck = require('./factcheck');
const { buildGameTemplate, buildPremiseReply } = require('./game-template');
const { summarizeGameEs } = require('./game-sheet');
const {
  botQuestionFor,
  classifyMessage,
  cooldownMs,
  cooldownGate,
  provocationGate,
  mentionBudget,
  isStale,
} = require('./patterns');
const quality = require('./quality');
const { sanitizeForAI } = require('../utils/filter');
const { canMakeRequest } = require('../utils/ratelimit');
const { buildProvocationSystem, buildMentionSystem, retryNote } = require('./style');
const logger = require('../utils/logger');
const { truncate } = require('../utils/groq-utils');
const { aiChat } = require('../utils/ai-router');
const { GENERAL_TEMPERATURE, getUserType, pickIdentityReply, pickInjectionReply, pickRandom } = require('./common');
const { addToUserConversation, getUserConversation, getChatWindow } = require('./chat-memory');
const {
  buildContextText,
  buildRoleText,
  buildToneText,
  emoteLineFor,
  getModeConfig,
  refreshMode,
} = require('./prompt-context');
const { buscarJuegoLookup } = require('./dios-fua');

// Provocaciones: solo la primera de cada usuario en esta ventana recibe réplica
const PROVOCATION_WINDOW = parseInt(process.env.PROVOCATION_WINDOW_MS || '600000', 10);

// Menciones: máximo MENTION_MAX_PER_USER respuestas por usuario cada MENTION_WINDOW_MS; una respuesta que lleva
// más de MENTION_MAX_AGE_MS esperando (IA + cola IRC) se descarta en vez de salir tarde
const MENTION_MAX_PER_USER = parseInt(process.env.MENTION_MAX_PER_USER || '3', 10);

const MENTION_WINDOW = parseInt(process.env.MENTION_WINDOW_MS || '300000', 10);

const MENTION_MAX_AGE_MS = 20000;

const PROVOCATION_MAX_RETRY_DELAY_MS = 3000; // una réplica tardía se descarta (MENTION_MAX_AGE_MS): mejor la de reserva al momento

const MENTION_MAX_RETRY_DELAY_MS = 5000;
const MENTION_REASONING_EFFORT = process.env.MENTION_REASONING_EFFORT || 'medium'; // 'low' si la latencia pasa de ~5 s
const MENTION_CONTEXT_MS = 10 * 60 * 1000; // los 8-10 últimos mensajes del usuario con el bot, de los últimos 10 min

const MENTION_MAX_CHARS = 200; // tope de las respuestas a menciones (con el @usuario), recortadas en final de frase

// --- Pattern matcher: preguntas naturales sin ! ---

// Detección en patterns.js. Menciones directas: cooldown propio (8s global + 10s por usuario), sin escalar por modo
// Separadas para permitir conversación fluida sin bloquear el global de patrones generales
let lastDirectMentionTime = 0;

const directMentionUserCooldowns = new Map();
setInterval(
  () => {
    const now = Date.now();
    for (const [k, v] of directMentionUserCooldowns) if (now > v) directMentionUserCooldowns.delete(k);
  },
  15 * 60 * 1000,
);

const mentionStamps = new Map(); // userId -> instantes de sus últimas respuestas a menciones
setInterval(
  () => {
    const now = Date.now();
    for (const [k, v] of mentionStamps) if (!v.some((t) => now - t < MENTION_WINDOW)) mentionStamps.delete(k);
  },
  15 * 60 * 1000,
);

// Provocaciones: userId -> fin de su ventana (solo la primera de cada ventana recibe réplica)
const provocationUntil = new Map();
setInterval(
  () => {
    const now = Date.now();
    for (const [k, v] of provocationUntil) if (now > v) provocationUntil.delete(k);
  },
  15 * 60 * 1000,
);

// Preguntas naturales: 45s global + 30s por usuario, escalados por pattern_cooldown_multiplier del modo
let lastPatternTime = 0;

const patternUserCooldowns = new Map();
setInterval(
  () => {
    const now = Date.now();
    for (const [k, v] of patternUserCooldowns) if (now > v) patternUserCooldowns.delete(k);
  },
  15 * 60 * 1000,
);

// Petición de silencio al bot ("Dios Fua, cállate un rato"): respuesta breve y amable, sin IA, y el cohost libre se pausa 10 min.
// Los eventos (jefe, raid...) y las respuestas directas siguen funcionando. Un aviso por usuario cada 2 min como mucho.
const FREE_COHOST_PAUSE_MS = parseInt(process.env.COHOST_SHUTUP_PAUSE_MS || String(10 * 60 * 1000), 10);

const shutUpCooldowns = new Map();
setInterval(
  () => {
    const now = Date.now();
    for (const [k, v] of shutUpCooldowns) if (now > v) shutUpCooldowns.delete(k);
  },
  15 * 60 * 1000,
);

function handleShutUp(client, channel, tags) {
  const now = Date.now();
  const userId = tags['user-id'] || tags['username'];
  pauseFreeCohost(FREE_COHOST_PAUSE_MS, now);
  if (now < (shutUpCooldowns.get(userId) || 0)) return 'blocked';
  shutUpCooldowns.set(userId, now + 2 * 60 * 1000);
  const reply = pickRandom(messagesConfig.shutup_replies);
  const out = truncate(`@${tags['display-name']} ${reply}`);
  client.say(channel, out, undefined, { expiresAt: now + MENTION_MAX_AGE_MS });
  addBotMessage(reply);
  logger.info(
    `Silencio pedido por ${tags['display-name']}: cohost libre en pausa ${Math.round(FREE_COHOST_PAUSE_MS / 60000)} min`,
  );
  return true;
}

// false = no era para el bot (el cohost puede hablar); 'blocked' = sí lo era pero no se responde (cooldown, límite); true = respondido
async function checkPatternMatch(client, channel, tags, message) {
  if (isSilenced() || isTriviaActive()) return false;

  const kind = classifyMessage(message, tags, { botNames: [process.env.BOT_USERNAME] });
  if (!kind) return false;
  if (kind === 'shutup') return handleShutUp(client, channel, tags);
  // Modo reactivo: solo menciones directas; ni preguntas naturales ni provocaciones
  if (isReactive() && kind !== 'direct') return false;

  const now = Date.now();
  const startedAt = now;
  const userId = tags['user-id'] || tags['username'];
  const isProvocation = kind === 'provocation';
  const isDirect = kind === 'direct' || isProvocation;
  const cdKind = isDirect ? 'direct' : 'natural';
  const userCooldowns = isDirect ? directMentionUserCooldowns : patternUserCooldowns;

  // Provocación repetida dentro de su ventana: se ignora (y el cohost tampoco entra a la provocación)
  if (isProvocation && !provocationGate(now, provocationUntil.get(userId) || 0)) return 'blocked';

  refreshMode();
  const modeConfig = getModeConfig();
  const multiplier = modeConfig.pattern_cooldown_multiplier ?? 1;
  const prevGlobal = isDirect ? lastDirectMentionTime : lastPatternTime;
  const prevUser = userCooldowns.get(userId);
  if (!cooldownGate(cdKind, { now, lastGlobalAt: prevGlobal, userUntil: prevUser || 0, multiplier })) return 'blocked';

  const username = tags['display-name'];
  // Intento de dar órdenes al bot: no llega a la IA; plantilla fija con humor
  if (isDirect && !isProvocation && quality.injectionAttempt(message)) {
    lastDirectMentionTime = now;
    userCooldowns.set(userId, now + cooldownMs(cdKind, multiplier).userMs);
    const reply = pickInjectionReply();
    client.say(channel, truncate(`@${username} ${reply}`), undefined, { expiresAt: startedAt + MENTION_MAX_AGE_MS });
    addBotMessage(reply);
    return true;
  }
  const question = sanitizeForAI(message);
  if (!question) return 'blocked';
  if (!canMakeRequest()) return 'blocked';

  // Tope por usuario: pasado el límite se ignora en silencio (y el cohost tampoco entra)
  const prevStamps = mentionStamps.get(userId);
  if (isDirect) {
    const budget = mentionBudget(prevStamps, now, MENTION_MAX_PER_USER, MENTION_WINDOW);
    if (!budget.ok) {
      mentionStamps.set(userId, budget.stamps);
      return 'blocked';
    }
    mentionStamps.set(userId, budget.stamps);
  }

  // Se reservan antes de esperar a la IA (evita dobles respuestas) y se devuelven si la IA falla
  const release = () => {
    if (isDirect) lastDirectMentionTime = prevGlobal;
    else lastPatternTime = prevGlobal;
    if (prevUser) userCooldowns.set(userId, prevUser);
    else userCooldowns.delete(userId);
    if (isProvocation) provocationUntil.delete(userId);
    if (isDirect) {
      if (prevStamps) mentionStamps.set(userId, prevStamps);
      else mentionStamps.delete(userId);
    }
  };
  const cd = cooldownMs(cdKind, multiplier);
  if (isDirect) lastDirectMentionTime = now;
  else lastPatternTime = now;
  userCooldowns.set(userId, now + cd.userMs);
  if (isProvocation) provocationUntil.set(userId, now + PROVOCATION_WINDOW);

  try {
    const emotes = channelConfig.channel_emotes || [];
    const allowEmote =
      quality.emoteAllowed(
        getBotHistory().map((e) => e.msg),
        emotes,
      ) && !isProvocation;
    const maxChars = isProvocation
      ? Math.min(160, modeConfig.max_chars ?? 160)
      : Math.min(MENTION_MAX_CHARS, modeConfig.max_chars ?? MENTION_MAX_CHARS);
    let answer = '';
    let placeShadowNote = null; // aviso del modo sombra de lugares de la respuesta de la IA (se registra al enviarla o descartarla)
    let fromAI = false; // solo el texto generado por el modelo pasa por el límite del «FUA» final; las plantillas fijas salen tal cual

    // "Cuéntame de qué va Silent Hill F": se busca el juego en IGDB y se responde con esos datos (sin IA que pueda inventar).
    // Si IGDB no contesta, a !dios_fua; si pide datos de un juego que no encuentra, se dice con humor que no se pilla.
    const identity = isProvocation ? null : quality.identityQuestion(question);
    if (identity) answer = pickIdentityReply(identity);
    // Planes, horarios y próximos juegos: el bot no lo sabe; plantilla fija que remite al Discord, sin IA
    if (!answer && !isProvocation && quality.isScheduleQuestion(question))
      answer = pickRandom(messagesConfig.mention_schedule);
    if (!answer && !isProvocation && !quality.isCurrentGameQuestion(question) && !quality.isDeathQuestion(question)) {
      const gameQuery = quality.extractGameQuery(question);
      if (gameQuery) {
        const lookup = await buscarJuegoLookup(gameQuery.name, question);
        if (lookup.info) {
          // «De qué va X»: el resumen en español de la caché; si no hay, la plantilla de datos
          const premise = quality.asksPremise(question)
            ? buildPremiseReply(lookup.info, await summarizeGameEs(lookup.info))
            : '';
          answer = premise || buildGameTemplate(lookup.info, messagesConfig.mention_game_quips);
        } else if (lookup.unavailable) answer = pickRandom(messagesConfig.mention_game_redirect);
        else if (gameQuery.strict) answer = pickRandom(messagesConfig.mention_not_understood);
      }
    }

    if (answer) {
      // consulta de juego ya resuelta
    } else if (isProvocation) {
      answer = await generateProvocationReply(username, question, maxChars);
    } else if (quality.isCurrentGameQuestion(question)) {
      // "¿Qué juego es?": el juego actual del stream, sin IA
      const current = await getCurrentGame().catch(() => null);
      answer = current?.game
        ? pickRandom(messagesConfig.mention_current_game.some).replace('{game}', current.game)
        : messagesConfig.mention_current_game.none;
    } else if (quality.isDeathQuestion(question)) {
      // Por las muertes: el contador real, sin IA
      const n = getDeathCount();
      answer =
        n === 0
          ? messagesConfig.mention_deaths.none
          : n === 1
            ? messagesConfig.mention_deaths.one
            : messagesConfig.mention_deaths.some.replace('{n}', n);
    } else if (quality.isGameQuestion(question)) {
      // Preguntas concretas del juego: a !dios_fua, que consulta IGDB
      answer = pickRandom(messagesConfig.mention_game_redirect);
    } else {
      const userType = getUserType(username, tags);
      // Solo los turnos de menciones: los detalles de juegos de un !dios_fua anterior no se arrastran aquí
      const userConv = getUserConversation(userId, {
        origins: ['mention', 'chat'],
        maxAgeMs: MENTION_CONTEXT_MS,
      });
      const recentBot = getBotHistory();
      // Si responde a una pregunta del bot (en hilo o hecha hace menos de 5 min), el modelo la recibe como turno propio
      const botQuestion = botQuestionFor(tags, recentBot, { botNames: [process.env.BOT_USERNAME], now });
      // Con una pregunta propia pendiente, el último mensaje del bot cuenta hasta 5 min (el hook de ese rato sigue siendo el contexto)
      const lastBotWindowMs = botQuestion ? 5 * 60 * 1000 : 120000;
      const lastBot = recentBot.filter((e) => Date.now() - e.ts < lastBotWindowMs).slice(-1)[0]?.msg || '';
      const recentToUser = userConv.filter((m) => m.role === 'assistant').map((m) => m.content);
      // «Contesta a usuario8»: sus últimos mensajes del chat (10 min) llegan como contexto para responder a lo que dijo
      const targetName = quality.replyTargetOf(question);
      const targetLines = targetName
        ? getChatWindow(10 * 60 * 1000, Date.now())
            .filter((m) => String(m.username || '').toLowerCase() === targetName.toLowerCase())
            .slice(-2)
            .map((m) => quality.cleanChatNoise(m.message))
            .filter(Boolean)
        : [];
      const replyTo = targetLines.length ? { name: targetName, lines: targetLines } : null;
      const contextText = await buildContextText({ question });
      const system = buildMentionSystem({
        lastBot,
        botQuestion,
        replyTo,
        context: contextText,
        role: await buildRoleText(userType, username, tags['user-id']),
        tone: buildToneText(question),
        emoteLine: emoteLineFor(
          allowEmote,
          emotes,
          recentBot.map((e) => e.msg),
        ),
        modeLine: modeConfig.prompt_extension,
      });

      let fixKey = ''; // regla fallida del intento anterior: el reintento recibe solo la corrección en positivo
      for (let attempt = 0; attempt < 2 && !answer; attempt++) {
        const response = await aiChat(
          'mention',
          {
            max_tokens: modeConfig.max_tokens ?? 120,
            temperature: GENERAL_TEMPERATURE,
            reasoning_effort: MENTION_REASONING_EFFORT, // medium: más ingenio; el resto del bot sigue en low (lo fija el router)
            messages: [
              { role: 'system', content: `${system}${retryNote(fixKey)}` },
              ...userConv,
              ...(botQuestion ? [{ role: 'assistant', content: botQuestion }] : []),
              { role: 'user', content: `${username}: ${question}` },
            ],
          },
          {
            maxRetries: 2,
            maxDelayMs: MENTION_MAX_RETRY_DELAY_MS,
            names: [username, ...(replyTo ? [replyTo.name] : [])],
          },
        );
        const choice = response.choices[0];
        const currentGameName = (await getCurrentGame().catch(() => null))?.game || '';
        // «Horizon» a secas por «Horizon Forbidden West»: el código completa el título en vez de descartar la respuesta
        const raw = quality.completeGameTitle(
          choice.finish_reason === 'length'
            ? quality.dropTrailingFragment(choice.message.content)
            : (choice.message.content || '').trim(),
          currentGameName,
        );
        const check = quality.validateMention(raw, {
          question,
          player: getPlayer(),
          names: [username, ...getChatterNames()],
          recentToUser,
          usedStructures: getUsedStructures(),
          botQuestion,
          game: currentGameName,
          deathCount: getDeathCount(),
        });
        if (!check.ok) {
          fixKey = check.rule;
          recordFilterDiscard('mencion', String(check.rule || 'otro').slice(0, 30));
          const used = response.usage?.completion_tokens;
          logger.info(
            `Mención descartada (${check.reason}): ${raw.slice(0, 80)} [${choice.finish_reason}${used ? `, ${used} tokens` : ''}]`,
          );
          continue;
        }
        const mentionGame = await getCurrentGame().catch(() => null);
        // Solo se vigila lo que habla de videojuegos; "resistencia" o "zona" en una pregunta de cultura general no cuentan
        const gameTalk = quality.talksAboutGames(`${question} ${raw}`, mentionGame?.game);
        if (gameTalk && quality.mentionsMechanics(raw)) {
          fixKey = 'juego';
          recordFilterDiscard('mencion', 'mecanicas');
          continue;
        }
        const invented = gameTalk ? quality.unsupportedAttributes(raw, `Juego: ${mentionGame?.game || ''}`) : '';
        if (invented) {
          fixKey = 'juego';
          recordFilterDiscard('mencion', 'juego_inventado');
          continue;
        }
        // Hablando del juego del directo: ni jefes, ni personajes ni lugares que nadie ha nombrado (no hay ficha delante)
        const detail =
          gameTalk && quality.mentionsGameName(`${question} ${raw}`, mentionGame?.game)
            ? quality.inventedDetail(raw, {
                allowed: [question, mentionGame?.game || '', lastBot, ...userConv.map((m) => m.content)],
                names: [username, ...getChatterNames()],
              })
            : '';
        if (detail) {
          logger.info(`Mención: detalle del juego sin respaldo («${detail}»)`);
          fixKey = 'juego';
          recordFilterDiscard('mencion', 'detalle_juego');
          continue;
        }
        // Una sola llamada: datos del juego (solo si habla de videojuegos) y sentido/redacción
        const review = await factcheck.evaluate(
          raw,
          `Juego: ${mentionGame?.game || 'desconocido'}. Muertes anotadas: ${getDeathCount()}.`,
          { game: mentionGame?.game, sense: true, checkData: gameTalk },
        );
        if (review.discard) {
          fixKey = 'juego';
          recordFilterDiscard('mencion', 'datos');
          continue;
        }
        if (review.nonsense) {
          fixKey = 'sentido';
          recordFilterDiscard('mencion', 'sentido');
          continue;
        }
        // Modo sombra de la regla de lugares («¿qué parte del desierto…?»): solo se registra, la respuesta se envía igual
        const placeAllowed = [
          question,
          botQuestion,
          lastBot,
          mentionGame?.game || '',
          ...userConv.map((m) => m.content),
        ];
        let place = quality.unlistedPlace(raw, placeAllowed);
        if (place) {
          // antes de avisar, se mira también el contexto del prompt (hechos usados) y la ficha del juego, como hace el cohost
          const sheet = mentionGame?.game
            ? (await lookupGameInfo(mentionGame.game, { detail: true }).catch(() => ({}))).info
            : null;
          place = quality.unlistedPlace(raw, [...placeAllowed, contextText, factcheck.gameFactsText(sheet)]);
        }
        placeShadowNote = place ? { origin: 'mencion', place, text: raw, game: mentionGame?.game || '' } : null;
        answer = raw;
        fromAI = true;
      }
      // Sin respuesta válida tras reintentar: callar. Las réplicas de reserva son solo para provocaciones reales
      if (!answer) {
        logger.info(`Mención sin respuesta válida, se calla: ${question.slice(0, 80)}`);
        release();
        return 'blocked';
      }
      addToUserConversation(userId, 'user', `${username}: ${question}`, 'mention');
      addToUserConversation(userId, 'assistant', answer, 'mention');
    }

    // Modo sombra de la regla de lugares: se registra una sola vez, con si la respuesta llegó a enviarse o no
    const logPlaceShadow = (sent) => {
      if (!placeShadowNote) return;
      const n = placeShadowNote;
      placeShadowNote = null;
      logger.info(
        `Mención: se habría descartado por lugar: «${n.place}» (${sent ? 'enviado' : 'no enviado'}, juego: ${n.game || 'desconocido'}): ${n.text}`,
      );
      recordPlaceShadow({ ...n, sent });
    };
    if (isStale(startedAt, Date.now(), MENTION_MAX_AGE_MS)) {
      logPlaceShadow(false);
      logger.info(
        `Respuesta a ${username} descartada por tardía (${Math.round((Date.now() - startedAt) / 1000)} s): ${String(answer).slice(0, 60)}`,
      );
      release();
      return 'blocked';
    }
    if (!isProvocation && fromAI) {
      // el «¡FUA!» de cierre no es una costumbre: solo en 1 de cada 3 menciones
      const closing = quality.limitTrailingFua(quality.trimFuaTail(answer), getMentionFuaHistory());
      answer = closing.text;
      noteMentionFua(closing.had);
    }
    const out = quality.applyEmotePolicy(
      truncate(`@${username} ${answer}`, maxChars),
      allowEmote,
      emotes,
      getBotHistory().map((e) => e.msg),
    );
    client.say(channel, out, undefined, { expiresAt: startedAt + MENTION_MAX_AGE_MS });
    logPlaceShadow(true);
    const sent = out.replace(/^@\S+\s*/, '');
    addBotMessage(sent);
    if (fromAI) markStructure(quality.closingMark(sent)); // la coletilla final no se repite en el stream
    markNamed([username]);
    return true;
  } catch (err) {
    logger.warn(`Pattern matcher: ${err.message}`);
    release();
    return false;
  }
}

// Réplicas de reserva (config/messages.json), sin repetir la última
let lastProvocationReply = '';

function pickProvocationReply() {
  const pool = (messagesConfig.provocation_replies || []).filter((r) => r !== lastProvocationReply);
  const pick = pool[Math.floor(Math.random() * pool.length)] || '';
  lastProvocationReply = pick;
  return pick;
}

// Réplica corta con personalidad; si la IA falla, rechaza o suena latina, se usa la de reserva
async function generateProvocationReply(username, question, maxChars) {
  try {
    const response = await aiChat(
      'provocation',
      {
        max_tokens: 60,
        messages: [
          { role: 'system', content: buildProvocationSystem() },
          { role: 'user', content: `${username}: ${question}` },
        ],
      },
      { maxRetries: 1, maxDelayMs: PROVOCATION_MAX_RETRY_DELAY_MS, names: [username] },
    );
    const choice = response.choices[0];
    const text =
      choice.finish_reason === 'length'
        ? quality.dropTrailingFragment(choice.message.content)
        : (choice.message.content || '').trim();
    // Revisión de sentido (sin datos de juego): si no se entiende, va la de reserva
    if (
      quality.validateMention(text, { names: [username, ...getChatterNames()] }).ok &&
      text.length <= maxChars &&
      !(await factcheck.evaluate(text, '', { sense: true, checkData: false })).nonsense
    )
      return text;
  } catch (err) {
    logger.warn(`Réplica a provocación: ${err.message}`);
  }
  return pickProvocationReply();
}

module.exports = { checkPatternMatch };
