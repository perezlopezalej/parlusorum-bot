// Cohost: comentarios de eventos en cola y comentarios libres por reloj.
const channelConfig = require('../../config/channel.json');
const { getCurrentGame, lookupGameInfo, onGameChange } = require('../twitch/api');
const {
  getPlayer,
  isFreeCohostPaused,
  isTriviaActive,
  isSilenced,
  isReactive,
  isRaidActive,
  getRaidUsername,
  isBrb,
  getStreamNarrative,
  getBotHistory,
  addBotMessage,
  recordCohostAttempt,
  recordCohostSent,
  recordPlaceShadow,
  getDeathCount,
  getBossCount,
  markStructure,
  getUsedStructures,
  getStreamStartedAt,
  recordCohost,
  recordCohostDiscard,
  getLastCohostTime,
  getCohostTimes,
  markNamed,
  getNamedUsers,
  onNarrativeEvent,
  addNarrativeEvent,
  addCohostText,
  getCohostTexts,
  markFactUse,
  getFactUse,
  markSummaryTry,
  getSummaryTries,
} = require('../utils/state');
const { mergeBossMoments, bossInBatch, BOSS_SETTLE_MS, gameChangeDescription } = require('../utils/narrative');
const {
  classifyCohostMoment,
  eventCohostAllowed,
  eventExpired,
  freeCohostDue,
  reserveDue,
  pruneHourly,
  EVENT_COHOST_MAX_PER_HOUR,
  EVENT_QUEUE_TTL_MS,
  FREE_COHOST_INTERVAL_MS,
  FREE_COHOST_ACTIVITY_WINDOW_MS,
  FREE_COHOST_MIN_MESSAGES,
  FREE_COHOST_MAX_PER_HOUR,
  streakAllowed,
  STREAK_COHOST_GAP_MS,
  hourlyCapReached,
} = require('../utils/narrative');
const factcheck = require('./factcheck');
const { cachedSummaryEs, summarizeGameEs } = require('./game-sheet');
const {
  buildMomentFacts,
  blockedChatTopics,
  factDue,
  GAME_FACT_TURN,
  summaryRetryAllowed,
  gameFactKey,
  gameFactOffer,
  gameFactDue,
  gameVocabulary,
  properNouns,
  renderFacts,
} = require('./moment-facts');
const { pickBest } = require('./pick-best');
const quality = require('./quality');
const { canMakeRequest } = require('../utils/ratelimit');
const {
  dayLine,
  pickCohostForm,
  buildCohostSystem,
  loadExamples,
  parseCandidates,
  rankCandidates,
  retryNote,
} = require('./style');
const { getRecentSessionDeaths } = require('../utils/supabase');
const logger = require('../utils/logger');
const chatlog = require('../utils/chatlog');
const { truncate, TWITCH_MAX_LENGTH } = require('../utils/groq-utils');
const { aiChat, aiRequestsLeft } = require('../utils/ai-router');
const { persistCounters } = require('../utils/bot-state');
const { chatHistory } = require('./chat-memory');
const { getEventSubLiveStatus, isDirectedElsewhere } = require('./common');
const { emoteLineFor, getLoreBlock, getModeConfig, refreshMode } = require('./prompt-context');

// Cohost: los eventos (jefe, muerte, sub...) se comentan siempre y esperan en cola hasta EVENT_TTL_MS; los comentarios libres
// van por reloj (FREE_INTERVAL_MS, con chat activo). MAX_PER_HOUR / FREE_MAX_PER_HOUR son solo frenos de seguridad.
// NAME_WINDOW = tiempo sin volver a nombrar al mismo usuario. Los silencios los cubre el hook, no el cohost.
const COHOST_EVENT_TTL = parseInt(process.env.COHOST_EVENT_TTL_MS || String(EVENT_QUEUE_TTL_MS), 10);

const COHOST_FREE_INTERVAL = parseInt(process.env.COHOST_FREE_INTERVAL_MS || String(FREE_COHOST_INTERVAL_MS), 10);

const COHOST_STREAK_GAP = parseInt(process.env.COHOST_STREAK_GAP_MS || String(STREAK_COHOST_GAP_MS), 10);

const COHOST_FREE_MAX_PER_HOUR = parseInt(process.env.COHOST_FREE_MAX_PER_HOUR || String(FREE_COHOST_MAX_PER_HOUR), 10);

const COHOST_MAX_PER_HOUR = parseInt(process.env.COHOST_MAX_PER_HOUR || String(EVENT_COHOST_MAX_PER_HOUR), 10);

const COHOST_NAME_WINDOW = parseInt(process.env.COHOST_NAME_WINDOW_MS || '900000', 10);

// Candidatos por llamada del cohost (2-5, 5 por defecto). Se gastan tokens (sobran: 200.000/día) para ahorrar peticiones (100/día):
// con más candidatos es más probable que uno pase los filtros del código sin reintentar.
const COHOST_CANDIDATES = Math.min(5, Math.max(2, parseInt(process.env.COHOST_CANDIDATES || '5', 10) || 5));
const COHOST_MAX_TOKENS = { 2: 320, 3: 450, 4: 560, 5: 650 }; // cada candidato es un objeto { hecho, giro, frase }
// Arreglos deterministas antes de validar (el 10-12 se descartaron por esto 3 de 10 candidatos): título del juego completo y
// mayúsculas raras en minúscula
function repairCandidate(text, game) {
  let fixed = quality.completeGameTitle(text, game);
  const caps = quality.oddCaps(fixed);
  if (caps) fixed = fixed.split(caps).join(caps.toLowerCase());
  return fixed;
}

// Un segundo intento solo si lo ha fallado el código y es arreglable, y si al modelo le quedan peticiones de sobra
const RETRY_MIN_REQUESTS_LEFT = 30;
// reason: 'quality:<regla>' (lo tumbó el código), 'vacio' o 'error' (sin respuesta aprovechable) → vale reintentar; 'selector',
// 'sentido', 'factcheck' o un fallo de cupo no se arreglan con otra generación
const retryWorthwhile = (reason, left) =>
  left > RETRY_MIN_REQUESTS_LEFT && (/^quality:/.test(reason) || ['vacio', 'error'].includes(reason));

// Regla de lugares («cruzar el desierto» sin que salga de los hechos): en modo SOMBRA no descarta nada y deja el aviso en bot.log
// («se habría descartado por lugar: …») y en quality_log (kind place_shadow), solo del comentario enviado. Se activa con COHOST_PLACE_RULE=on cuando los avisos de un par de directos cuadren.
const PLACE_RULE_ACTIVE = String(process.env.COHOST_PLACE_RULE || '').toLowerCase() === 'on';

// --- Co-host ---
let cohostRunning = false;

function detectChatMood(messages) {
  const text = messages.join(' ').toLowerCase();
  const hype = [
    'jaja',
    'lol',
    'gg',
    'pog',
    'hype',
    'vamo',
    'goat',
    'omg',
    'wow',
    'ez',
    'pepehype',
    'pogchamp',
    'pepega',
    'luego',
    'siuu',
  ];
  const frustracion = [
    'oof',
    'no',
    'mal',
    'wtf',
    'otra vez',
    'siempre',
    'muerto',
    'nooo',
    'noooo',
    'rip',
    'gg ez',
    'mentira',
    'dios mio',
  ];
  const hypeCount = hype.filter((w) => text.includes(w)).length;
  const frustCount = frustracion.filter((w) => text.includes(w)).length;
  if (hypeCount >= 2) return 'HYPE';
  if (frustCount >= 2) return 'FRUSTRACIÓN';
  return 'NEUTRO';
}

// Cohost: habla cuando pasa algo destacado (`moment`, siempre, en cola) y, por reloj, sobre un hecho del momento.
// El modelo no recibe líneas del chat: recibe <hechos> escritos por el código (moment-facts.js) y cada candidato declara
// de qué hecho parte ({ hecho, giro, frase }). El selector y el revisor reciben esos mismos hechos.
// runCohost devuelve 'sent' | 'dropped' | 'retry' (retry = ahora no puede; se reintenta mientras el evento no caduque).
// La respuesta se valida en código: lo grave (inventos del juego, muertes, latam, robot) se descarta tras un reintento; lo leve
// (nombre repetido, fórmula, parecido, ambiente) se reintenta una vez y si persiste se envía igual. Después, la comprobación
// SÍ/NO del modelo rápido, solo si el mensaje habla del juego.
let freeCohostTimes = []; // cupo compartido: comentarios libres + rachas de muertes ENVIADOS en la última hora (máx. COHOST_FREE_MAX_PER_HOUR)

let freeAttemptTimes = []; // intentos de comentario libre (enviados o no): solo freno de seguridad para los reintentos

const FREE_ATTEMPTS_MAX_PER_HOUR = 8;

let lastCohostForm = ''; // id de la última forma del cohost (rota, no se repite seguida)

let recentFactTypes = []; // tipos de hecho de los últimos comentarios libres, del más antiguo al más reciente (rotan)

let lastSharedAt = 0; // último comentario enviado del cupo compartido (libre o racha)

let deathRecordCache = { at: 0, max: 0 };

// Máximo de muertes de los streams anteriores (para detectar el récord); caché de 30 min
async function getDeathRecord() {
  const now = Date.now();
  if (now - deathRecordCache.at < 30 * 60 * 1000) return deathRecordCache.max;
  const rows = await getRecentSessionDeaths(30).catch(() => []);
  deathRecordCache = {
    at: now,
    max: rows.reduce((m, r) => Math.max(m, Number.isFinite(r.death_count) ? r.death_count : 0), 0),
  };
  return deathRecordCache.max;
}

// Chat reciente sin las conversaciones privadas entre usuarios (para los comentarios libres)
function publicChatContext(n = 5) {
  const cutoff = Date.now() - 10 * 60 * 1000;
  return chatHistory
    .filter((m) => m.ts > cutoff && !isDirectedElsewhere(m.message))
    .slice(-n)
    .map((m) => `${m.username}: ${quality.cleanChatNoise(m.message)}`)
    .join('\n');
}

// Si la mayoría de los últimos mensajes son charla entre dos usuarios, el cohost libre no entra
function isPrivateExchange(now = Date.now(), window = 6, min = 3) {
  const last = chatHistory.filter((m) => m.ts > now - 5 * 60 * 1000).slice(-window);
  return last.filter((m) => isDirectedElsewhere(m.message)).length >= min;
}

async function runCohost(client, channel, moment = null) {
  const kind = moment ? 'event' : 'free';
  const kindKey = moment ? moment.kind : 'free';
  if (!getEventSubLiveStatus()) return 'dropped';
  const blocked = isSilenced()
    ? 'silencio'
    : isReactive()
      ? 'reactivo'
      : isBrb()
        ? 'brb'
        : isTriviaActive()
          ? 'trivia'
          : null;
  if (blocked) {
    if (moment) {
      recordCohostAttempt(kind);
      recordCohostDiscard(blocked);
    }
    return 'dropped';
  }
  if (cohostRunning) return moment ? 'retry' : 'dropped';
  const now = Date.now();
  if (!moment && isFreeCohostPaused(now)) return 'dropped';
  if (
    moment &&
    !eventCohostAllowed({ now, lastAt: getLastCohostTime(), stamps: getCohostTimes(), max: COHOST_MAX_PER_HOUR })
  )
    return 'retry';
  // Las rachas de muertes comparten cupo con los comentarios libres (~4/h como máximo): fuera de cupo se descartan, no esperan en cola
  const isStreak = moment?.kind === 'streak';
  if (
    isStreak &&
    !streakAllowed({
      now,
      lastSharedAt,
      sharedStamps: freeCohostTimes,
      gapMs: COHOST_STREAK_GAP,
      max: COHOST_FREE_MAX_PER_HOUR,
    })
  ) {
    recordCohostAttempt(kind);
    recordCohostDiscard('racha_cupo');
    logger.info('Co-host: racha de muertes sin comentar (cupo compartido con los libres)');
    return 'dropped';
  }
  if (!canMakeRequest()) {
    if (moment) return 'retry';
    recordCohostAttempt(kind);
    recordCohostDiscard('ratelimit');
    return 'dropped';
  }
  const recentContext = moment ? '' : publicChatContext(5); // solo para saber si hay chat: no entra en el prompt
  if (!moment && !recentContext) return 'dropped';
  // Alguien dice que está mal o de bajón: el cohost libre no bromea con eso (calla)
  if (!moment && quality.hasPersonalDistress(recentContext)) {
    logger.info('Co-host libre: calla (alguien comenta que está mal)');
    return 'dropped';
  }
  if (!moment && isPrivateExchange(now)) {
    recordCohostAttempt(kind);
    recordCohostDiscard('privado');
    return 'dropped';
  }

  recordCohostAttempt(kind);
  if (!moment) freeAttemptTimes = pruneHourly([...freeAttemptTimes, now]);
  refreshMode();
  const modeConfig = getModeConfig();
  const recentBot = getBotHistory().map((e) => e.msg);
  const emotes = channelConfig.channel_emotes || [];
  const allowEmote = quality.emoteAllowed(recentBot, emotes);
  const deathCount = getDeathCount();
  const named = getNamedUsers();
  const namesAllowed = !!moment && (moment.kind === 'sub' || moment.kind === 'raid');

  cohostRunning = true;
  let reason = 'error';

  try {
    const gameInfo = await getCurrentGame();
    const game = gameInfo?.game || '';
    const mood = detectChatMood(chatHistory.slice(-10).map((m) => m.message || ''));
    const startedAt = getStreamStartedAt();
    const minutes = startedAt ? Math.floor((now - startedAt) / 60000) : null;
    const baseDeathLine =
      deathCount === 0
        ? 'Aún sin caídas anotadas: el tema es la partida, el chat o el FUA.'
        : `${deathCount} ${deathCount === 1 ? 'caída anotada' : 'caídas anotadas'}.`;
    const raidLine = isRaidActive()
      ? ` Acaba de llegar una raid de @${getRaidUsername()}: los raiders son visitantes de otro canal, no los espectadores del directo.`
      : '';
    const nameLine = namesAllowed
      ? 'Puedes nombrar a quien aparece en el suceso.'
      : 'Dirígete a Manu o al chat en general.';
    const emoteLine = emoteLineFor(allowEmote, emotes, recentBot);
    const loreBlock = await getLoreBlock();
    const maxChars = modeConfig.max_chars ?? TWITCH_MAX_LENGTH;
    // Ficha del juego actual (caché de IGDB): el revisor reconoce como respaldados el año, el estudio o el género, y sus
    // nombres propios cuentan como vocabulario del juego
    const sheet = game ? (await lookupGameInfo(game, { detail: true }).catch(() => ({}))).info : null;
    const gameFacts = factcheck.gameFactsText(sheet);
    const gameWords = [...new Set([...gameVocabulary(game), ...properNouns(sheet?.description)])];

    // El número de muertes no se cita en dos mensajes seguidos del bot (salvo en la primera muerte y el récord, que son el dato)
    const countIsTheNews = moment && ['first_death', 'record'].includes(moment.kind);
    const lastCitedDeaths =
      !countIsTheNews && quality.citesDeathCount(recentBot[recentBot.length - 1] || '', deathCount);
    // Caídas: una nueva se comenta una sola vez; el total (sin caídas nuevas), como mucho una vez por hora
    const deathCommentedAt = getFactUse('muerte_nueva').at;
    const offerDeathTotal = factDue(getFactUse('muertes_total').at, now);

    // Hechos del momento: lo único que el modelo, el selector y el revisor saben del directo. El primero (h1) es el que se
    // comenta: el suceso en cola o, en los libres, un tipo de hecho distinto al de los últimos comentarios.
    const playerName = { pao: 'Pao', ambos: 'Manu y Pao' }[getPlayer()] || 'Manu';
    const chatLines = chatHistory
      .filter((m) => m.ts > now - 5 * 60 * 1000 && !isDirectedElsewhere(m.message))
      .slice(-25)
      .map((m) => ({ username: m.username, message: m.message, ts: m.ts }));
    // El rato de directo y la pregunta sobre el juego se ofrecen como mucho una vez por hora (13-11: 9 de 25 comentarios
    // hablaban del tiempo). La pregunta sale de la ficha de IGDB y solo entra si no hay sucesos ni charla que contar.
    // Reserva: si el cohost, que ya habló antes, lleva 35 min callado y los hechos de siempre no dan tema, el libre se ofrece solo
    // con los hechos nuevos (dato y pregunta del juego, cambio de juego), nunca con el tiempo, el estado ni las risas de relleno
    // (19-12: 11 de 16 intentos sin hechos que comentar).
    const reserveOpen = !moment && reserveDue({ now, lastSentAt: getLastCohostTime() });
    const offersFor = async (reserve) => {
      const offerTime = !reserve && factDue(getFactUse('tiempo').at, now);
      const offerState = !reserve && factDue(getFactUse('estado').at, now); // «Manu en Control y…»: como mucho una vez por hora
      // Del juego sale un hecho por juego y directo, que alterna entre un dato (la premisa de la ficha) y una pregunta al chat
      // (en la reserva, cada uno una vez por juego). El resumen en español se pide aquí si aún no está en caché (una llamada
      // por juego): antes solo existía si alguien usaba !dios_fua. Si falla, no se repite antes de 30 min ni más de 3 veces
      // por juego y directo; después sigue sin ese hecho.
      if (
        sheet?.description &&
        !cachedSummaryEs(game) &&
        gameFactDue(game, getFactUse, reserve) &&
        summaryRetryAllowed(getSummaryTries(game), now)
      ) {
        markSummaryTry(game, now);
        await summarizeGameEs(sheet).catch(() => '');
      }
      const gameFact = gameFactOffer(sheet, { game, premise: cachedSummaryEs(game), getUse: getFactUse, reserve });
      // Cada tema del chat (risas, consejos…) como mucho una vez por hora: 16-11, «terapia de risa» tres veces seguidas
      const skipChat = [...new Set([...blockedChatTopics(getFactUse, now), ...(reserve ? ['risas'] : [])])];
      // Cambio de juego no comentado aún (caducó en la cola o se descartó): solo en la reserva, y una vez
      const lastSwitch = reserve
        ? getStreamNarrative().findLast((e) => e.type === 'game_change' && now - e.ts <= 90 * 60 * 1000)
        : null;
      return {
        offerTime,
        offerState,
        skipChat,
        datum: gameFact?.tipo === 'dato' ? gameFact.texto : null,
        question: gameFact?.tipo === 'pregunta' ? gameFact.texto : null,
        switched: lastSwitch && getFactUse('cambio_juego').count === 0 ? lastSwitch.description : '',
      };
    };
    let offers = await offersFor(false);
    const factsAvoiding = (avoid) =>
      buildMomentFacts({
        game,
        gameWords,
        minutes,
        deathCount,
        bosses: getBossCount(),
        player: playerName,
        events: getStreamNarrative(),
        chatLines,
        now,
        avoid,
        moment,
        citeDeaths: !lastCitedDeaths,
        deathCommentedAt,
        offerDeathTotal,
        ...offers,
      });
    let momentFacts = factsAvoiding(recentFactTypes);
    if (!momentFacts.length && reserveOpen) {
      offers = await offersFor(true);
      momentFacts = factsAvoiding(recentFactTypes);
      if (momentFacts.length) logger.info('Co-host: comentario de reserva tras un rato callado');
    }
    if (!momentFacts.length) {
      recordCohostDiscard('sin_tema');
      logger.info('Co-host: sin hechos que comentar');
      return 'dropped';
    }
    // El modelo solo ve la cifra de caídas si hay un hecho de caídas entre los ofrecidos; si no, ni la cifra ni el tema
    const deathsOffered = () => momentFacts.some((f) => f.muertes);
    const deathLine = () =>
      `${deathsOffered() || deathCount === 0 ? baseDeathLine : 'Habla de la partida, del chat o del FUA.'}${lastCitedDeaths ? ' Esta vez deja fuera la cifra de caídas.' : ''}${raidLine}`;
    const reviewData = () =>
      `Juego: ${game || 'desconocido'}. Muertes anotadas: ${deathCount}. ${gameFacts} Hechos del momento: ${momentFacts.map((f) => f.texto).join('. ')}.`;
    const validateCtx = {
      minutes, // minutos reales de directo: el rato no se redondea hacia arriba («tres horas» con 2 h 41)
      player: getPlayer(),
      deathCount,
      recent: recentBot,
      sameKind: getCohostTexts(kindKey),
      named: namesAllowed ? new Map() : named,
      now,
      nameWindowMs: COHOST_NAME_WINDOW,
      usedStructures: getUsedStructures(),
      lastCitedDeaths,
      game,
      channelGames: channelConfig.games_played || [],
      chatLines,
      gameWords,
      examples: (loadExamples().cohost || []).map((e) => (typeof e === 'string' ? e : e.texto)).filter(Boolean),
    };
    // Revisión en una llamada: datos del juego (si habla de él) y sentido/redacción
    let generatorModel; // modelo que escribió los candidatos: el selector es de otra familia
    const reviewText = async (text, { sense = true } = {}) => {
      const review = await factcheck.evaluate(text, reviewData(), { game, sense });
      if (review.discard) {
        logger.info(`Co-host descartado (datos del juego sin respaldo): ${text.slice(0, 80)}`);
        return { ok: false, reason: 'factcheck' };
      }
      if (review.nonsense) {
        logger.info(`Co-host descartado (sin sentido o mal escrito): ${text.slice(0, 80)}`);
        return { ok: false, reason: 'sentido' };
      }
      return { ok: true };
    };
    // Un candidato listo para validar: recorte, política de emotes y, si abre con un nombre ya citado, sin él
    const prepare = (candidate) => {
      // lo determinista se arregla en vez de descartar: mayúsculas raras → minúscula; título del juego incompleto → completo
      const fixed = repairCandidate(candidate, game);
      let text = quality.applyEmotePolicy(truncate(fixed, maxChars), allowEmote, emotes, recentBot);
      if (!namesAllowed) {
        const repeated = quality.recentlyNamedIn(text, named, now, COHOST_NAME_WINDOW);
        const stripped = repeated.length ? quality.stripLeadingNames(text, repeated) : null;
        if (stripped) text = stripped;
      }
      return text;
    };

    let reply = '';
    let replyFact = ''; // id del hecho del que parte el comentario enviado
    let fixKey = ''; // regla fallida del intento anterior: el reintento recibe solo la corrección en positivo
    const form = pickCohostForm(lastCohostForm); // la forma cambia en cada comentario, sin repetir la anterior
    lastCohostForm = form.id;
    for (let attempt = 0; attempt < 2 && !reply; attempt++) {
      if (attempt > 0 && !canMakeRequest()) {
        reason = 'ratelimit';
        break;
      }
      // El segundo intento solo si el primero lo tumbó una regla del código (arreglable con la corrección) y quedan peticiones
      if (attempt > 0 && !retryWorthwhile(reason, aiRequestsLeft('cohost'))) break;
      const system =
        buildCohostSystem({
          deathLine: deathLine(),
          player: getPlayer(),
          mood,
          form,
          emoteLine,
          nameLine,
          loreBlock,
          candidates: COHOST_CANDIDATES,
          modeLine: modeConfig.prompt_extension,
          event: !!moment,
          weekday: !getUsedStructures().has('dia-semana'),
          plain: getUsedStructures().has('metafora'), // ya salió la metáfora del stream: frases directas
          facts: moment ? [] : momentFacts,
        }) + retryNote(fixKey);
      const user = `${renderFacts(momentFacts)}\n${
        moment
          ? 'Comenta el suceso, que es el hecho h1; los demás hechos son solo contexto.'
          : momentFacts.length > 1
            ? 'Cada comentario parte de un hecho distinto de la lista, en orden: h1, h2…'
            : 'Comenta el hecho h1.'
      }`;
      // Un suceso solo se comenta a sí mismo; lo que el modelo ha leído (prompt y hechos) no cuenta como copia del chat
      const attemptCtx = {
        ...validateCtx,
        facts: moment ? momentFacts.slice(0, 1) : momentFacts,
        allowedWords: [system, user, gameFacts],
        // el rato de directo solo se comenta si está entre los hechos ofrecidos (o si el propio suceso habla de él)
        timeOffered: momentFacts.some((f) => f.tipo === 'tiempo' || quality.talksStreamTime(f.texto)),
        // las caídas solo se comentan si están entre los hechos ofrecidos (regla `caidas`)
        deathsOffered: deathsOffered(),
        placeRule: PLACE_RULE_ACTIVE,
        placeAllowed: [gameFacts],
      };
      const response = await aiChat('cohost', {
        max_tokens: COHOST_MAX_TOKENS[COHOST_CANDIDATES],
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      });
      generatorModel = response._ai?.model;
      const raw = (response.choices[0].message.content || '').trim();
      const candidates = /^SKIP\b/i.test(raw) ? [] : parseCandidates(raw, COHOST_CANDIDATES);
      if (!candidates.length) {
        if (moment) {
          fixKey = 'vacio';
          reason = 'quality:vacio';
          continue;
        }
        recordCohostDiscard('skip'); // cuenta cada lista vacía del modelo (sale en el resumen de fin de stream)
        if (attempt === 0) {
          // segundo intento con otro hecho en cabeza
          momentFacts = factsAvoiding([...recentFactTypes, momentFacts[0].tipo]);
          logger.info(`Co-host: sin candidatos, reintento con otro hecho (${momentFacts[0].tipo})`);
          continue;
        }
        reason = 'sin_tema';
        logger.info('Co-host: sin tema tras el reintento');
        break;
      }
      // El código elige: pasa todos los filtros y es el que menos se parece a los últimos mensajes del bot
      const { ranked, failures } = rankCandidates(
        candidates.map((c) => ({ text: prepare(c.frase), hecho: c.hecho, giro: c.giro })),
        {
          validate: (t, c) => quality.validateCohost(t, { ...attemptCtx, hecho: c.hecho, giro: c.giro }),
          recent: recentBot,
          // comentario libre con varios hechos: como mucho un candidato por hecho, y uno solo que hable del rato de directo
          groupOf:
            moment || momentFacts.length < 2
              ? null
              : (c) => (quality.talksStreamTime(c.text) ? 'tiempo' : c.hecho || ''),
        },
      );
      for (const f of failures) logger.info(`Co-host descartado (${f.reason}): ${f.text.slice(0, 80)}`);
      if (ranked.length) {
        // Un modelo pequeño elige el mejor comparándolos con los mismos hechos, o dice que ninguno vale (entonces se calla)
        const pick = await pickBest(
          ranked.map((r) => ({ text: r.text, hecho: r.hecho })),
          {
            dayLine: dayLine(new Date(now)),
            game,
            facts: `Caídas anotadas: ${deathCount}. Juega ${playerName}.`,
            hechos: renderFacts(momentFacts),
            activity: chatHistory.filter((m) => m.ts > now - 5 * 60 * 1000).length,
            generator: generatorModel,
          },
        );
        if (pick.status === 'ok') {
          const chosen = ranked[pick.index].text;
          const review = await reviewText(chosen); // el 20b (otra familia que qwen y que el 120b) mira datos del juego y sentido
          if (review.ok) {
            reply = chosen;
            replyFact = ranked[pick.index].hecho;
          } else {
            fixKey = review.reason;
            reason = review.reason;
          }
        } else if (pick.status === 'none') {
          logger.info('Co-host: el selector no ve bueno ningún candidato');
          fixKey = 'selector';
          reason = 'selector';
        } else {
          // el selector no pudo (cupo o fallo): orden del código y la revisión de siempre
          for (const candidate of ranked.slice(0, 2)) {
            const review = await reviewText(candidate.text);
            if (review.ok) {
              reply = candidate.text;
              replyFact = candidate.hecho;
              break;
            }
            fixKey = review.reason;
            reason = review.reason;
          }
        }
      }
      if (!reply && !ranked.length) {
        const counts = {};
        for (const f of failures) counts[f.rule] = (counts[f.rule] || 0) + 1;
        fixKey = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0] || 'vacio';
        reason = `quality:${fixKey}`;
      }
    }

    if (!reply) {
      recordCohostDiscard(reason);
      return 'dropped';
    } // los candidatos fallaron: se calla
    const sentType = (quality.factFor(reply, momentFacts, replyFact) || momentFacts[0]).tipo;
    // el tipo de hecho comentado pasa al final de la rotación
    if (!moment) recentFactTypes = [...recentFactTypes.filter((t) => t !== sentType), sentType].slice(-3);
    if (sentType === 'tiempo' || quality.talksStreamTime(reply)) markFactUse('tiempo', now);
    const sentFact = quality.factFor(reply, momentFacts, replyFact);
    // La pregunta de la ficha cuenta como hecha si se ofreció y el comentario es una pregunta, aunque no se reconozca el hecho
    // El hecho del juego cuenta como hecho si se ofreció y el comentario lo es (la pregunta, aunque no se reconozca el hecho)
    const askedQuestion = momentFacts.some((f) => f.tipo === 'pregunta') && reply.includes('?');
    if (sentType === 'pregunta' || sentType === 'dato' || askedQuestion) {
      markFactUse(gameFactKey('hecho', game), now);
      markFactUse(gameFactKey(sentType === 'dato' ? 'dato' : 'pregunta', game), now);
      markFactUse(GAME_FACT_TURN, now);
    }
    if (sentType === 'cambio' || moment?.kind === 'game_change') markFactUse('cambio_juego', now);
    if (sentType === 'estado') markFactUse('estado', now);
    if (sentFact?.tipo === 'chat' && sentFact.categoria) markFactUse(`chat_${sentFact.categoria}`, now);
    if (sentFact?.muertes === 'nueva') markFactUse('muerte_nueva', now);
    if (sentFact?.muertes === 'total' || (sentFact?.muertes && quality.citesDeathCount(reply, deathCount)))
      markFactUse('muertes_total', now);
    client.say(channel, reply, { origin: 'cohost' });
    if (!PLACE_RULE_ACTIVE) {
      // modo sombra: solo el comentario enviado; avisa si nombra un lugar que no sale de los hechos, el juego ni la ficha
      const place = quality.unlistedPlace(reply, [
        ...(moment ? momentFacts.slice(0, 1) : momentFacts).map((f) => f.texto),
        game,
        gameFacts,
      ]);
      if (place) {
        logger.info(
          `Co-host: se habría descartado por lugar: «${place}» (enviado, juego: ${game || 'desconocido'}): ${reply}`,
        );
        recordPlaceShadow({ origin: 'cohost', place, text: reply, game, sent: true });
      }
    }
    addBotMessage(reply);
    addCohostText(kindKey, reply);
    for (const key of quality.streamMarks(reply, game)) markStructure(key);
    markNamed(quality.namesIn(reply, [...chatHistory.slice(-60).map((m) => m.username), 'pao']));
    recordCohost();
    recordCohostSent(kind);
    persistCounters();
    if (isStreak || !moment) {
      // cupo compartido: solo cuentan los enviados (un SKIP o un descarte no gasta cupo)
      lastSharedAt = Date.now();
      lastFreeAt = lastSharedAt; // el reloj de los libres vuelve a empezar
      freeCohostTimes = pruneHourly([...freeCohostTimes, lastSharedAt]);
    }
    return 'sent';
  } catch (err) {
    logger.error(`Co-host: ${err.message}`);
    recordCohostDiscard(err.code === 'NO_QUOTA' ? 'sin_cupo' : err.status === 429 ? 'groq429' : 'error');
    return 'dropped';
  } finally {
    cohostRunning = false;
  }
}

// Cola de eventos: se comentan todos, de uno en uno; los que esperan más de COHOST_EVENT_TTL caducan
const EVENT_QUEUE_MAX = 6;

const EVENT_SETTLE_MS = 3000; // deja que salga antes el mensaje propio del evento (alerta, contador...)

const eventQueue = [];

let drainTimer = null;

let draining = false;

function scheduleDrain(ms) {
  if (drainTimer) return;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    drainEventQueue().catch((err) => logger.warn(`Cola de cohost: ${err.message}`));
  }, ms);
  drainTimer.unref?.();
}

// Jefes seguidos: varios !boss en ~2 min se comentan una sola vez (el primero espera BOSS_SETTLE_MS por si llegan más)
let lastBossAt = 0;

const BOSS_SETTLE = parseInt(process.env.COHOST_BOSS_SETTLE_MS || String(BOSS_SETTLE_MS), 10);

function enqueueCohostMoment(client, channel, moment, now = Date.now()) {
  if (moment.kind === 'boss') {
    const inBatch = bossInBatch(lastBossAt, now);
    lastBossAt = now;
    if (inBatch) {
      const pending = eventQueue.find((i) => i.moment.kind === 'boss' && !i.started);
      if (pending) {
        pending.moment = mergeBossMoments(pending.moment, moment, getBossCount());
        pending.notBefore = now + BOSS_SETTLE;
        scheduleDrain(BOSS_SETTLE);
      } else {
        recordCohostAttempt('event');
        recordCohostDiscard('jefe_seguido');
      } // la tanda ya se comentó
      return;
    }
    eventQueue.push({ client, channel, moment, queuedAt: now, notBefore: now + BOSS_SETTLE });
    scheduleDrain(BOSS_SETTLE);
    return;
  }
  eventQueue.push({ client, channel, moment, queuedAt: now, notBefore: now + EVENT_SETTLE_MS });
  if (eventQueue.length > EVENT_QUEUE_MAX) {
    eventQueue.shift();
    recordCohostAttempt('event');
    recordCohostDiscard('cola_llena');
  }
  scheduleDrain(EVENT_SETTLE_MS);
}

async function drainEventQueue() {
  if (draining) return;
  draining = true;
  try {
    while (eventQueue.length) {
      const item = eventQueue[0];
      const now = Date.now();
      if (eventExpired(item.queuedAt, now, COHOST_EVENT_TTL)) {
        eventQueue.shift();
        recordCohostAttempt('event');
        recordCohostDiscard('caducado');
        logger.info(`Co-host: evento caducado en cola (${item.moment.kind})`);
        continue;
      }
      if (now < item.notBefore) {
        scheduleDrain(item.notBefore - now);
        return;
      }
      item.started = true; // un jefe nuevo ya no se suma a este comentario
      const outcome = await chatlog
        .runWithOrigin('cohost', () => runCohost(item.client, item.channel, item.moment))
        .catch((err) => {
          logger.warn(`Cohost por evento: ${err.message}`);
          return 'dropped';
        });
      if (outcome === 'retry') {
        item.started = false;
        scheduleDrain(5000);
        return;
      }
      eventQueue.shift();
    }
  } finally {
    draining = false;
  }
}

// Comentario libre por reloj: cada COHOST_FREE_INTERVAL, si el chat tiene actividad reciente. Tras un fallo reintenta en 3 min.
const FREE_RETRY_MS = 3 * 60 * 1000;

let lastFreeAt = 0;

async function freeCohostTick(client, channel) {
  if (!getEventSubLiveStatus()) {
    lastFreeAt = 0;
    return;
  }
  const now = Date.now();
  if (!lastFreeAt) {
    lastFreeAt = now;
    return;
  }
  if (cohostRunning || eventQueue.length) return;
  if (isFreeCohostPaused(now)) return; // alguien pidió silencio: los libres esperan
  const recentMessages = chatHistory.filter((m) => m.ts > now - FREE_COHOST_ACTIVITY_WINDOW_MS).length;
  if (hourlyCapReached(freeCohostTimes, COHOST_FREE_MAX_PER_HOUR, now)) return;
  if (
    !freeCohostDue({
      now,
      lastFreeAt,
      intervalMs: COHOST_FREE_INTERVAL,
      recentMessages,
      minMessages: FREE_COHOST_MIN_MESSAGES,
      lastAnyAt: getLastCohostTime(),
      freeStamps: freeAttemptTimes,
      maxFree: FREE_ATTEMPTS_MAX_PER_HOUR,
    })
  )
    return;
  const outcome = await chatlog.runWithOrigin('cohost', () => runCohost(client, channel, null));
  lastFreeAt = outcome === 'sent' ? Date.now() : Date.now() - COHOST_FREE_INTERVAL + FREE_RETRY_MS;
}

// Engancha el cohost a los eventos nuevos de la narrativa (muerte, boss, sub, raid, explosión del chat...) y arranca el reloj de los libres.
function startEventCohost(client, channel) {
  onNarrativeEvent(async (event, events) => {
    if (!getEventSubLiveStatus()) return;
    const deathCount = getDeathCount();
    const recordToBeat = event.type === 'death' ? await getDeathRecord() : 0;
    const moment = classifyCohostMoment(event, { events, deathCount, recordToBeat });
    if (moment) enqueueCohostMoment(client, channel, moment);
  });
  // El cambio de categoría es un suceso que se comenta una vez (solo en directo; la primera lectura no cuenta)
  onGameChange((change) => {
    if (getEventSubLiveStatus()) addNarrativeEvent('game_change', gameChangeDescription(change));
  });
  const clock = setInterval(() => {
    // Lectura de la categoría (cacheada 1-3 min): sin esto un cambio solo se notaría cuando alguien pidiera el juego
    if (getEventSubLiveStatus()) getCurrentGame().catch(() => {});
    freeCohostTick(client, channel).catch((err) => logger.warn(`Cohost libre: ${err.message}`));
  }, 30 * 1000);
  clock.unref?.();
}

module.exports = {
  runCohost,
  enqueueCohostMoment,
  startEventCohost,
  repairCandidate,
  retryWorthwhile,
  COHOST_CANDIDATES,
};
