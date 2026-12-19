// Hechos del momento para el cohost y el timer: frases neutras escritas por el código a partir del estado del stream.
// Así el modelo no recibe líneas literales del chat (jerga, nicks, chistes internos) y no puede copiarlas.
// Módulo puro: sin estado ni I/O. Lo usan el cohost (lista <hechos>) y el resumen de media hora (tema del chat).
const { approxDuration, mentionsEthnicTerms, personalMatch } = require('./quality');

const MAX_FACTS = 5;
const MIN_USERS = 2; // una categoría del chat necesita al menos 2 usuarios distintos
const RECENT_MS = 10 * 60 * 1000;
const MIN_MINUTES = 20; // antes de eso el rato de directo no es tema
const FACT_GAP_MS = 60 * 60 * 1000; // el rato de directo y la pregunta sobre el juego se ofrecen como mucho una vez por hora

const DEATH_MOMENTS = ['first_death', 'record', 'streak']; // sucesos de la cola del cohost que hablan de caídas

const strip = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');

const NUMBER_WORDS = [
  'cero',
  'una',
  'dos',
  'tres',
  'cuatro',
  'cinco',
  'seis',
  'siete',
  'ocho',
  'nueve',
  'diez',
  'once',
  'doce',
];
const num = (n) => NUMBER_WORDS[n] || String(n);
const plural = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
const bossCount = (n) => (n === 1 ? 'un jefe' : `${num(n)} jefes`);

// --- Categorías del chat (reglas; una línea cuenta para la primera que case) ---
const LAUGH_RE = /^(?:\W|\d)*(?:(?:j+[aeiou]+j*|ha+h[ah]*|he+h[eh]*|k+e+k+w*|lo+l+|xd+|lmao|rofl)\W*)+$/i;
const ADVICE_RE =
  /(?<!\p{L})(?:tienes que|tiene que|hay que|tenias que|tendrias que|deberias|tira|usa|mira|ve a|ve hacia|dale|sube|baja|cuidado|no vayas|no (?:le )?des|ataca|esquiva|corre|salta|agarrate|apunta|prueba|intenta|intentalo|por la (?:izquierda|derecha)|a la (?:izquierda|derecha)|hacia (?:arriba|abajo))(?!\p{L})/iu;
const CHEER_RE =
  /(?<!\p{L})(?:animo|vamos|tu puedes|puedes con|fuerza|crack|maquina|campeon|bien hecho|que bueno|genial|grande|lo conseguiste|lo lograste|eso es|asi se hace)(?!\p{L})/iu;
const GAME_TALK_RE =
  /(?<!\p{L})(?:el juego|el boss|el jefe|los jefes|el mapa|el nivel|la historia|los graficos|la banda sonora|la musica|el combate|el caballo|el escenario|la pelea|el combo)(?!\p{L})/iu;

// → 'risas' | 'consejos' | 'animos' | 'preguntas' | 'juego' | null (charla ajena al directo)
function classifyLine(text, gameWords = []) {
  const t = strip(text)
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/@\w+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t || t.startsWith('!')) return null;
  if (mentionsEthnicTerms(text) || personalMatch(text)) return null;
  if (LAUGH_RE.test(t)) return 'risas';
  if (ADVICE_RE.test(t)) return 'consejos';
  if (CHEER_RE.test(t)) return 'animos';
  if (GAME_TALK_RE.test(t) || gameWords.some((w) => new RegExp(`(?<!\\p{L})${w}(?!\\p{L})`, 'u').test(t)))
    return 'juego';
  if (/\?/.test(t) && t.length >= 12) return 'preguntas';
  return null;
}

const STOP = new Set(
  'para pero como esto esta este esos esas solo muy mas que los las del con una uno por sin sus han hay fue son ser the and of de la el en y a o'.split(
    ' ',
  ),
);

// Palabras del juego: las del nombre y las de la ficha, en minúsculas y sin acentos, de 4+ letras y sin palabras vacías
function gameVocabulary(...texts) {
  const out = new Set();
  for (const text of texts) {
    for (const w of strip(text).split(/[^a-z0-9ñ]+/)) {
      if (w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)) out.add(w);
    }
  }
  return [...out];
}

// Nombres propios de un texto (la ficha de IGDB viene en inglés: solo sirven sus nombres de personajes y lugares):
// palabras con mayúscula inicial que no abren frase, en minúsculas y sin acentos
function properNouns(text) {
  const out = new Set();
  for (const sentence of String(text || '').split(/[.!?:;]\s+/)) {
    const words = sentence.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    words.slice(1).forEach((w) => {
      const k = strip(w);
      if (/^\p{Lu}\p{Ll}/u.test(w) && k.length >= 4 && !STOP.has(k)) out.add(k);
    });
  }
  return [...out];
}

// Tema del chat en una frase neutra, o null si no hay un tema claro (charla ajena, pocos usuarios).
// Solo se nombra una palabra del vocabulario del juego, y solo si 2+ usuarios la usan.
// opts.minUsers: usuarios distintos que debe tener la categoría (2; el resumen de media hora pide más)
// opts.skip: categorías que no se ofrecen (ya salieron en la última hora); cae a la siguiente de la lista
const CHAT_CATEGORIES = ['consejos', 'juego', 'animos', 'risas', 'preguntas'];
// Las risas piden más que el resto: 3 usuarios distintos y 4 líneas de risa seguidas (en los últimos 3 min si las líneas
// traen `ts`). Con 2 usuarios riéndose el 10-12 se anunció «el chat se parte» sin que fuese cierto.
const LAUGH_MIN_USERS = 3;
const LAUGH_MIN_LINES = 4;
const LAUGH_WINDOW_MS = 3 * 60 * 1000;
function chatTopic(
  chatLines = [],
  { player = 'el streamer', gameWords = [], minUsers = MIN_USERS, skip = [], now = Date.now() } = {},
) {
  const byCat = new Map();
  const laughUsers = new Set();
  let laughLines = 0;
  const wordUsers = new Map();
  let total = 0;
  for (const { username, message, ts } of chatLines) {
    const user = String(username || '').toLowerCase();
    const cat = classifyLine(message, gameWords);
    total++;
    if (!cat) continue;
    if (cat === 'risas') {
      if (Number.isFinite(ts) && now - ts > LAUGH_WINDOW_MS) continue;
      laughUsers.add(user);
      laughLines++;
    }
    if (!byCat.has(cat)) byCat.set(cat, new Set());
    byCat.get(cat).add(user);
    for (const w of gameWords) {
      if (new RegExp(`(?<!\\p{L})${w}(?!\\p{L})`, 'u').test(strip(message))) {
        if (!wordUsers.has(w)) wordUsers.set(w, new Set());
        wordUsers.get(w).add(user);
      }
    }
  }
  if (total < 3) return null;
  // Prioridad: lo que más aporta al comentario primero
  const enough = (c) =>
    c === 'risas'
      ? laughUsers.size >= Math.max(minUsers, LAUGH_MIN_USERS) && laughLines >= LAUGH_MIN_LINES
      : (byCat.get(c)?.size || 0) >= minUsers;
  const cat = CHAT_CATEGORIES.find((c) => !skip.includes(c) && enough(c));
  if (!cat) return null;
  const topWord = [...wordUsers.entries()]
    .filter(([, u]) => u.size >= MIN_USERS)
    .sort((a, b) => b[1].size - a[1].size)[0]?.[0];
  const many = / y /.test(player);
  const text = {
    consejos: `El chat ${many ? 'les' : 'le'} está dando consejos a ${player}`,
    animos: `El chat está animando a ${player}`,
    risas: 'El chat se está riendo bastante',
    preguntas: 'El chat tiene dudas sobre lo que pasa en la partida',
    juego: topWord ? `El chat comenta el juego y habla mucho de ${topWord}` : 'El chat comenta el juego',
  }[cat];
  return { categoria: cat, texto: text, palabra: cat === 'juego' ? topWord || null : null };
}

// Claves de cada tipo de hecho: raíces que delatan que un comentario habla de él (ver quality.touchesKeys)
const KEYS = {
  estado: ['juego', 'jugar', 'jugando', 'juega', 'juegan', 'partida', 'mando', 'aventura'],
  tiempo: ['hora', 'rato', 'directo', 'tiempo', 'minuto', 'media', 'tarde', 'noche', 'principio', 'empez', 'aguant'],
  caida: [
    'caer',
    'cae',
    'caen',
    'caes',
    'caid',
    'cayo',
    'cayendo',
    'suelo',
    'muert',
    'muere',
    'morir',
    'levant',
    'intento',
    'racha',
    'seguidas',
    'tropez',
    'tropiez',
    'primera',
  ],
  jefe: ['jefe', 'boss', 'victoria', 'gana', 'derrot', 'supera', 'tumba', 'venc', 'fuera'],
  chat: ['chat', 'lusorum', 'vosotr'],
  consejos: ['consej', 'aconsej', 'estrategi', 'caso', 'recomend', 'entrenador', 'guia', 'ayud', 'indicacion'],
  animos: ['anim', 'apoy', 'grada', 'aplau', 'empuj', 'fuerza'],
  risas: ['rie', 'ries', 'reis', 'reir', 'rien', 'riendo', 'risa', 'gracia', 'carcajad', 'chiste'],
  preguntas: ['duda', 'pregunt', 'respuesta', 'entera', 'explic', 'perdid'],
  juego: ['juego', 'coment', 'opina', 'habla'],
  cambio: ['jueg', 'juga', 'cambi', 'nuevo', 'empez', 'pasan', 'ahora'],
  dato: ['jueg', 'juga', 'jugo', 'jugu', 'titulo', 'histori', 'conoc', 'trata', 'premisa', 'argument'],
  pregunta: [
    'jueg',
    'juga',
    'jugo',
    'jugu',
    'titulo',
    'genero',
    'salio',
    'histori',
    'conoc',
    'favorit',
    'recuerd',
    'probado',
    'lusorum',
    'vosotr',
    'sois',
    'habeis',
  ],
};

// Palabras significativas de un hecho: lo que un comentario puede citar sin inventar nada
function keysOf(text, extra = []) {
  const words = strip(text)
    .split(/[^a-z0-9ñ]+/)
    .filter((w) => w.length >= 4 && !STOP.has(w));
  return [...new Set([...words, ...extra.map(strip)])];
}

function unitsOf(e) {
  return Number.isInteger(e.n) && e.n > 0 ? e.n : 1;
}

// ¿Toca ya ofrecer un hecho que sale como mucho una vez por hora? lastAt: cuándo se comentó por última vez (0 = nunca)
function factDue(lastAt, now = Date.now(), gapMs = FACT_GAP_MS) {
  return !lastAt || now - lastAt >= gapMs;
}

// Cada tema del chat (risas, consejos…) se comenta como mucho una vez por hora: se guarda como hecho `chat_<categoria>`.
// → categorías bloqueadas ahora (su último comentario fue hace menos de gapMs). getUse = state.getFactUse.
// Las risas, como mucho cada 2 horas (una vez por stream corto).
const LAUGH_GAP_MS = 2 * 60 * 60 * 1000;
function blockedChatTopics(getUse, now = Date.now(), gapMs = FACT_GAP_MS) {
  return CHAT_CATEGORIES.filter(
    (c) => !factDue(getUse(`chat_${c}`).at, now, c === 'risas' ? Math.max(gapMs, LAUGH_GAP_MS) : gapMs),
  );
}

// Dato de la ficha del juego para preguntar al chat cuando no hay sucesos ni charla que contar: la premisa (el resumen de
// IGDB en español que ya está en caché), nunca el género ni el año. Sin resumen en caché no hay pregunta: no se inventa.
function gameQuestion(sheet, { game = '', premise = '' } = {}) {
  const name = game || sheet?.name || '';
  const story = String(premise || '')
    .trim()
    .replace(/[.\s]+$/, '');
  if (!name || !story) return null;
  return `${name} va de esto: ${story}`;
}

// Qué hecho del juego toca ofrecer: uno solo por juego y directo, porque el dato y la pregunta salen de la misma premisa y
// el filtro de repetición rechazaría el segundo. Alterna entre los dos: dato (la premisa del resumen de IGDB en español, para
// comentarla) y pregunta al chat sobre ella. Sin resumen no hay ninguno: no se inventa. getUse = state.getFactUse.
// → { tipo: 'dato' | 'pregunta', texto } | null
const GAME_FACT_TURN = 'hecho_juego'; // cuántos hechos del juego se han ofrecido en el directo (fija el turno)
function gameFactKey(tipo, game) {
  return `${tipo}:${String(game || '')
    .trim()
    .toLowerCase()}`;
}
// Tipo que toca ofrecer en este juego (null si ya no queda). Normal: uno solo por juego. Reserva (`reserve`, comentario tras
// mucho silencio): cada tipo una vez por juego, así que tras el dato puede llegar la pregunta (o al revés).
function gameFactTipo(name, getUse, reserve = false) {
  if (!name || typeof getUse !== 'function') return null;
  const first = getUse(GAME_FACT_TURN).count % 2 === 0 ? 'dato' : 'pregunta';
  if (!reserve) return getUse(gameFactKey('hecho', name)).count === 0 ? first : null;
  const order = first === 'dato' ? ['dato', 'pregunta'] : ['pregunta', 'dato'];
  return order.find((t) => getUse(gameFactKey(t, name)).count === 0) || null;
}
// ¿Queda un hecho de este juego por ofrecer? (sin mirar si hay resumen: sirve para decidir si pedirlo)
function gameFactDue(game, getUse, reserve = false) {
  return gameFactTipo(game, getUse, reserve) !== null;
}
// ¿Se puede volver a pedir el resumen del juego? Si falla, no antes de 30 min y como mucho 3 intentos por juego y directo;
// pasado eso el cohost sigue sin ese hecho. tries = { at, count } (state.getSummaryTries)
const SUMMARY_RETRY_GAP_MS = 30 * 60 * 1000;
const SUMMARY_MAX_TRIES = 3;
function summaryRetryAllowed(tries, now = Date.now()) {
  const { at = 0, count = 0 } = tries || {};
  return count < SUMMARY_MAX_TRIES && (!at || now - at >= SUMMARY_RETRY_GAP_MS);
}
function gameFactOffer(sheet, { game = '', premise = '', getUse, reserve = false } = {}) {
  const texto = gameQuestion(sheet, { game, premise });
  const tipo = texto ? gameFactTipo(game || sheet?.name || '', getUse, reserve) : null;
  return tipo ? { tipo, texto } : null;
}

// Hechos del momento: lista de {id, tipo, texto, claves}. Tipos: suceso, chat, estado, cambio, dato, pregunta, tiempo.
// `avoid`: tipos de los últimos comentarios, del más antiguo al más reciente; pasan al final en ese orden, así el primer
// hecho (el que se comenta) va rotando de tipo. `moment`: el suceso en cola que se comenta ({ kind, description }); va el
// primero, es «abierto» (no exige claves) y sustituye a los hechos de caídas y jefes. `citeDeaths`: false si el mensaje
// anterior del bot ya dio la cifra de caídas. `player`: «Manu», «Pao» o «Manu y Pao».
// `offerTime`: false si ya hubo un comentario de tiempo en la última hora (el hecho `tiempo` no se ofrece). `offerState`: lo
// mismo para `estado` («Manu juega a Control»): 17-11, cinco comentarios «Manu en Control y…» en dos horas. `question`: dato de
// la ficha para preguntar al chat (`gameQuestion`); solo entra si no hay sucesos ni charla que contar. `deathCommentedAt`: cuándo
// se comentaron caídas por última vez (las anteriores no vuelven como «acaba de caer»); `offerDeathTotal`: false si el total de
// caídas ya se dijo en la última hora. `skipChat`: temas del chat ya comentados en la última hora. Los hechos de caídas llevan `muertes: 'nueva' | 'total'`.
// Una lista con el rato de directo como único hecho no da para comentar: se devuelve vacía (el cohost calla).
// No inventa nada: cada hecho sale de un dato recibido. Puede devolver menos de 2 hechos si no hay datos.
function buildMomentFacts({
  game,
  gameWords = [],
  minutes,
  deathCount = 0,
  bosses = 0,
  player = 'el streamer',
  events = [],
  chatLines = [],
  now = Date.now(),
  avoid = [],
  moment = null,
  citeDeaths = true,
  offerTime = true,
  offerState = true,
  question = null,
  datum = null,
  switched = '',
  deathCommentedAt = 0,
  offerDeathTotal = true,
  skipChat = [],
} = {}) {
  const facts = [];
  const push = (tipo, texto, extra = [], more = {}) =>
    facts.push({ tipo, texto, claves: keysOf(texto, extra), ...more });
  const many = / y /.test(player);

  if (moment?.description)
    push('suceso', String(moment.description).replace(/[.\s]+$/, ''), [], {
      abierto: true,
      ...(DEATH_MOMENTS.includes(moment.kind) ? { muertes: 'nueva' } : {}),
    });
  if (game && offerState)
    push('estado', `Juegan a ${game} y ${many ? 'juegan' : 'juega'} ${player}`, [game, ...KEYS.estado]);
  if (offerTime && Number.isFinite(minutes) && minutes >= MIN_MINUTES)
    push('tiempo', `Llevan ${approxDuration(minutes)} de directo`, KEYS.tiempo);

  const recent = (events || []).filter((e) => now - e.ts <= RECENT_MS);
  // Una caída nueva se comenta una sola vez: solo cuentan las posteriores al último comentario de caídas (15-11: una única
  // muerte en 2,5 horas se comentó 5 veces). El total, sin caídas nuevas, como mucho una vez por hora (`offerDeathTotal`).
  const recentDeaths = recent
    .filter((e) => e.type === 'death' && e.ts > deathCommentedAt)
    .reduce((a, e) => a + unitsOf(e), 0);
  const recentBosses = recent.filter((e) => ['boss', 'victory'].includes(e.type)).length;
  if (!moment) {
    if (recentDeaths > 0) {
      const total =
        citeDeaths && offerDeathTotal && deathCount >= recentDeaths
          ? `; van ${plural(deathCount, 'caída', 'caídas')} hoy`
          : '';
      push('suceso', `${player} ${many ? 'acaban' : 'acaba'} de caer${total}`, KEYS.caida, { muertes: 'nueva' });
    } else if (deathCount > 0 && citeDeaths && offerDeathTotal) {
      push(
        'suceso',
        `${player} ${many ? 'llevan' : 'lleva'} ${plural(deathCount, 'caída', 'caídas')} hoy`,
        KEYS.caida,
        {
          muertes: 'total',
        },
      );
    }
    if (recentBosses > 0) push('suceso', 'Se acaba de superar un jefe', KEYS.jefe);
    else if (bosses > 0)
      push('suceso', `Hoy ${bosses === 1 ? 'ha caído' : 'han caído'} ${bossCount(bosses)}`, KEYS.jefe);
  }

  const topic = chatTopic(chatLines, { player, gameWords, skip: skipChat });
  if (topic)
    push('chat', topic.texto, [...KEYS.chat, ...KEYS[topic.categoria], ...(topic.palabra ? [topic.palabra] : [])], {
      categoria: topic.categoria,
    });

  const idle = !facts.some((f) => f.tipo === 'suceso' || f.tipo === 'chat');
  // Cambio de juego que aún no se ha comentado (el suceso en su momento se perdió o caducó): solo en comentarios de reserva
  if (switched && idle) push('cambio', String(switched).replace(/[.\s]+$/, ''), KEYS.cambio);
  if (datum && idle) push('dato', `Dato del juego para comentar: ${String(datum).replace(/[.\s]+$/, '')}`, KEYS.dato);
  if (question && idle)
    push('pregunta', `Para preguntar al chat: ${String(question).replace(/[.\s]+$/, '')}`, KEYS.pregunta);

  const rank = (f) => {
    if (f.abierto) return -1;
    const avoided = avoid.lastIndexOf(f.tipo);
    return (
      (avoided >= 0 ? 10 * (avoided + 1) : 0) +
      ['suceso', 'chat', 'estado', 'cambio', 'dato', 'pregunta', 'tiempo'].indexOf(f.tipo)
    );
  };
  const picked = facts.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_FACTS);
  if (picked.every((f) => f.tipo === 'tiempo')) return [];
  return picked.map((f, i) => ({ id: `h${i + 1}`, ...f }));
}

// Hechos para contar el directo entero (!quemeperdi mientras dura, resumen de fin de stream al acabar): [{ id, tipo, texto }].
// Solo datos del código: juego exacto, quién juega (`!juega`), duración aproximada, caídas, jefes y el tema del chat por reglas
// (3+ usuarios). Ninguna línea del chat llega al modelo. Con el contador a cero no hay hecho de caídas: puede que nadie las
// haya anotado, así que no se afirma «sin caídas» (y la regla de muertes no anotadas rechaza que el texto las nombre). `ended`: en pasado (resumen de fin de stream).
const RECAP_MIN_USERS = 3;
const PAST_TOPIC = {
  consejos: (player, many) => `El chat ${many ? 'les' : 'le'} dio consejos a ${player}`,
  animos: (player) => `El chat animó a ${player}`,
  risas: () => 'El chat se rió bastante',
  juego: () => 'El chat comentó el juego',
};
function buildRecapFacts({
  game,
  gameWords = [],
  minutes,
  deathCount = 0,
  bosses = 0,
  player = 'el streamer',
  chatLines = [],
  ended = false,
  shares = [], // [{ name, minutes }] cuando jugaron varios (utils/player-segments.recapPlayers)
} = {}) {
  const facts = [];
  const push = (tipo, texto) => facts.push({ tipo, texto });
  const many = / y /.test(player);
  if (game)
    push(
      'estado',
      ended
        ? `Se jugó a ${game} y ${many ? 'jugaron' : 'jugó'} ${player}`
        : `Juegan a ${game} y ${many ? 'juegan' : 'juega'} ${player}`,
    );
  if (shares.length > 1) {
    const parts = shares.map((s) => `${s.name} ${ended ? 'jugó' : 'ha jugado'} ${approxDuration(s.minutes)}`);
    push('estado', parts.length > 2 ? `${parts.slice(0, -1).join(', ')} y ${parts.at(-1)}` : parts.join(' y '));
  }
  if (Number.isFinite(minutes) && minutes > 0)
    push(
      'tiempo',
      ended ? `El directo duró ${approxDuration(minutes)}` : `Llevan ${approxDuration(minutes)} de directo`,
    );
  if (deathCount > 0) {
    const times = deathCount === 1 ? 'una vez' : `${num(deathCount)} veces`;
    push(
      'suceso',
      ended
        ? `${player} ${many ? 'cayeron' : 'cayó'} ${times}`
        : `${player} ${many ? 'han caído' : 'ha caído'} ${times} hoy`,
    );
  }
  if (bosses > 0)
    push(
      'suceso',
      ended
        ? `${bosses === 1 ? 'Se superó' : 'Se superaron'} ${bossCount(bosses)}`
        : `Hoy ${bosses === 1 ? 'se ha superado' : 'se han superado'} ${bossCount(bosses)}`,
    );
  const topic = chatTopic(chatLines, { player, gameWords, minUsers: RECAP_MIN_USERS });
  if (topic && (!ended || PAST_TOPIC[topic.categoria]))
    push('chat', ended ? PAST_TOPIC[topic.categoria](player, many) : topic.texto);
  return facts.map((f, i) => ({ id: `h${i + 1}`, ...f }));
}

// Bloque <hechos> para los prompts; '' si no hay hechos
function renderFacts(facts) {
  if (!facts?.length) return '';
  return `<hechos>\n${facts.map((f) => `${f.id}. ${f.texto}`).join('\n')}\n</hechos>`;
}

// Texto de <resumen> del comentario de media hora. Las caídas y los jefes solo aparecen si ocurrieron: un «sin caídas»
// o un total a cero invitan al modelo a hablar de caídas en un juego donde no se cae (GTA VI, 10-12).
function buildTimerSummary({ lines = [], topic = null, deathCount = 0 } = {}) {
  const parts = [];
  if (lines.length) parts.push(lines.join('; '));
  if (topic?.texto) parts.push(topic.texto);
  if (!parts.length) return '';
  const total =
    deathCount > 0
      ? ` Total de caídas del directo hasta ahora: ${deathCount} (dato de apoyo; no hace falta citarlo).`
      : '';
  return `Última media hora: ${parts.join('. ')}.${total}`;
}

module.exports = {
  buildMomentFacts,
  buildTimerSummary,
  factDue,
  gameQuestion,
  GAME_FACT_TURN,
  summaryRetryAllowed,
  SUMMARY_RETRY_GAP_MS,
  SUMMARY_MAX_TRIES,
  gameFactKey,
  gameFactOffer,
  gameFactDue,
  FACT_GAP_MS,
  buildRecapFacts,
  chatTopic,
  LAUGH_GAP_MS,
  blockedChatTopics,
  CHAT_CATEGORIES,
  classifyLine,
  gameVocabulary,
  properNouns,
  renderFacts,
  keysOf,
};
