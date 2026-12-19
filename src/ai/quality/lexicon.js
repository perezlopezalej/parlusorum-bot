// Léxico vetado y detectores de temas (latinoamericanismos, juego, vida personal, identidad del bot, etc.).
const fs = require('fs');
const path = require('path');
const { norm } = require('./text');
const { wordRank } = require('./copy');

// Control de calidad puro de las respuestas de la IA (sin estado ni I/O): tono, repetición, emotes, muertes y cortes.

// Léxico latinoamericano que no encaja con un chat de España
const LATAM_RE =
  /\b(pucha|puchas|qu[eé] onda|(?:la|esa|esta) onda|[oó]rale|[aá]ndale|chido|chida|ahorita|ch[eé]vere|bac[aá]n|g[uü]ey|wey|parce(?:r[oa]s?)?|enoj\w*|concha|boludo|che|vos|platicar|platicamos|padr[ií]simo|no manches|qu[eé] rayos|(?:est(?:oy|[aá]s?|[aá]n|amos|[aá]is)|and(?:o|as?|an|amos)|ponerse|se (?:pone|puso|ponen|pusieron)|(?:me|te|lo|la|nos|os|los|las) (?:pone|ponen|puso|pusieron)) (?:muy |re |tan |bien )?brav[oa]s?|queda(?:n|ba|ban|r[aá]n?)? chic[oa]s?)\b/i;

// Rechazos con voz de robot ("No puedo participar en eso", "Lo siento, no puedo ayudar")
const ROBOT_REFUSAL_RE =
  /\b(no puedo (?:participar|ayudar|ayudarte|responder|continuar|hacer eso|cumplir)|no es algo que (?:haga|pueda)|lo siento|como (?:ia|inteligencia artificial|modelo)|no estoy (?:programado|autorizado)|no me est[aá] permitido|no entiend[eo] esos insultos)\b/i;

// Fórmulas que el cohost repitió hasta el cansancio en el directo del 28-10
const FORMULAS = [
  /pr[oó]xim[ao] ca[ií]da/i,
  /(?:el )?fua (?:se )?(?:est[aá] )?(?:carg(?:a|ando|ándose)|cargado)/i,
  /\bcarg[aá]ndose\b/i,
  /(?:el )?silencio (?:es|se siente|pesa|est[aá])/i,
  /m[aá]s (?:quieto|pesado|denso) que/i,
  /vibra(?:r)? (?:al|como siempre)|hacen vibrar|el chat vibra/i,
  /energ[ií]a (?:pura|fua)/i,
  // Muletillas del resumen de media hora (16-11 y 17-11): «el FUA sospecha que algo muy raro está pasando», «cara de susto porque algo raro se avecina»
  /(?:el )?fua sospecha/i,
  /algo (?:muy )?raro (?:est[aá] pasando|se avecina|pasa)/i,
  /cara de susto/i,
];

// Metáforas de comentarista deportivo: el hook ya no debe sonar a narrador de fútbol
const SPORTS_RE =
  /\b(f[uú]tbol|gol(?:azo)?|goles|delantero|portero|champions|[aá]rbitro|var|penalti|tiempo extra|comentarista|narrador|estadio|afici[oó]n|liga|mundial|partido|balón)\b/i;

// --- Datos del juego: los mensajes automáticos no hablan de mecánicas ni critican el juego ---
// Mecánicas, armas, zonas y consejos del directo del 29-10 (cohost, hook y timer_ia se las inventaban)
const MECHANICS_RE =
  /\b(armas?|espad[oó]n|espadas?|combos?|parr(?:y|ies)|fase \d+|zonas?|mec[aá]nicas?|habilidad(?:es)?|dificultad|barra|ventana|resistencia|cadencia|recarga|build|ataques? (?:rojo|amarillo|especial)|torre|cuartel\w*)\b/i;

// La nota numérica (x/5) o la fuente no se citan en el chat
const SCORE_NOTE_RE = /\bigdb\b|\b\d(?:[.,]\d+)?\s*\/\s*5\b/i;

// Bromas cariñosas sí, desprecio al juego de los streamers no
const GAME_DISPARAGE_RE =
  /\b(cortito|nivel medio|mediocre|aburrid[oa]|basura|chusta|bodrio|sobrevalorad[oa]|p[eé]simo|injugable|decepcion\w*)\b|modo beta|beta etern\w*|tutorial de c[oó]mo|se cree el rey|juego (?:malo|flojo|regular)/i;

// "La dificultad del jefe" es un hecho del stream (el !boss), no una mecánica del juego
const BOSS_DIFFICULTY_RE = /\bdificultad (?:del?|de este|de ese|de los) (?:jefes?|boss(?:es)?)\b/gi;

function mentionsMechanics(text) {
  return MECHANICS_RE.test(String(text || '').replace(BOSS_DIFFICULTY_RE, ' '));
}

function citesGameScore(text) {
  return SCORE_NOTE_RE.test(text);
}

function disparagesGame(text) {
  return GAME_DISPARAGE_RE.test(text);
}

// ¿El mensaje habla del juego (su nombre o algo de él)? Solo entonces merece la comprobación anti-invención.
// "jefe/boss" no cuenta: son hechos del stream (!boss), no datos del juego.
const GAME_FACT_RE =
  /\b(niveles?|mapa|personajes?|finales?|secuela|dlc|logros?|trofeos?|lanzamiento|desarrolladora|g[eé]nero|campa[ñn]a|argumento|historia del juego|multijugador|cooperativo|a[ñn]o de salida)\b/i;

// ¿Afirma algo del juego más allá de nombrarlo (mecánicas, niveles, personajes, finales…)? Nombrarlo a secas no es un dato.
function mentionsGameFacts(text) {
  const t = String(text || '');
  return mentionsMechanics(t) || GAME_FACT_RE.test(t);
}

function mentionsGame(text, game = '') {
  const t = String(text || '');
  if (mentionsMechanics(t) || GAME_FACT_RE.test(t)) return true;
  return mentionsGameName(t, game);
}

// ¿Habla de videojuegos? Palabras de gaming o el nombre del juego actual. "resistencia" o "zona" sueltas no bastan (cultura general)
const GAMING_RE =
  /\b(videojuegos?|juegos?|jugar|jugando|jugado|gamer|gaming|consolas?|steam|ps[345]|playstation|xbox|nintendo|switch|dlc|speedrun\w*|soulslike|rpg|fps|mmo\w*|roguelike|indie|mando|boss(?:es)?|jefe final|npc|gameplay|mods?)\b/i;

function talksAboutGames(text, game = '') {
  const t = String(text || '');
  return GAMING_RE.test(t) || mentionsGameName(t, game);
}

// Nada técnico en el chat: ni IGDB, ni "datos", ni herramientas
const TECH_LEAK_RE =
  /\bigdb\b|buscar_juego|herramientas?\b|bases? de datos|\bapi\b|\bmis datos\b|no tengo (?:los |esos )?datos|\bsin datos\b/i;

function leaksTech(text) {
  return TECH_LEAK_RE.test(String(text || ''));
}

// «Ficha» y «datos» son términos internos (la ficha de IGDB que lee el bot): en el chat se dice «no sé», «de eso ni idea».
// Aparte de leaksTech para que !dios_fua pueda reintentar en vez de caer a la respuesta de reserva.
const SHEET_TERM_RE =
  /(?<![\p{L}\p{N}])(?:fichas?(?: t[eé]cnica)?|datos (?:del juego|que (?:tengo|manejo|me constan))|mi base de datos)(?![\p{L}\p{N}])/iu;

function mentionsSheet(text) {
  return SHEET_TERM_RE.test(String(text || ''));
}

function mentionsGameName(t, game = '') {
  const g = norm(game)
    .replace(/\(.*?\)/g, '')
    .trim();
  if (g.length >= 3 && g !== 'desconocido' && norm(t).includes(g)) return true;
  // Juegos de varias palabras ("Phantom Blade Zero"): vale con citar dos palabras distintivas o un subtítulo largo
  const words = g.split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
  if (words.length >= 2 && words.filter((w) => norm(t).includes(w)).length >= 2) return true;
  return false;
}

// «Ustedes» al chat: en España se tutea en plural (vosotros). Se detecta la palabra «ustedes» y, cuando la frase se dirige al
// chat («Lusorums, ¿cuántos colosos creen…?», «¿Qué piensan, chat?»), las formas verbales de ustedes (creen, piensan, quieren…).
const CHAT_ADDRESS_START_RE = /^[\s¡¿"“«(\-—]*(?:lusorums?|chat|gente|chicos|chavales|familia)\s*[,:]/iu;
const CHAT_ADDRESS_END_RE = /[,]\s*(?:lusorums?|chat|gente|chicos|chavales|familia)\s*[?!.…]*\s*$/iu;
const USTEDES_VERB_RE = new RegExp(
  '(?<![\\p{L}\\p{N}])(?:' +
    [
      'cre(?:en|an)',
      'piens(?:an|en)',
      'opin(?:an|en)',
      'quier(?:en|an)',
      'prefier(?:en|an)',
      'esper(?:an|en)',
      'apuest(?:an|en)',
      'sab(?:en)',
      'pued(?:en|an)',
      'necesit(?:an|en)',
      'sient(?:en|an)',
      'recuerd(?:an|en)',
      'imagin(?:an|en)',
      'dic(?:en)',
      'dig(?:an)',
      'ti(?:enen)',
      'ten(?:gan)',
      'vean',
      'mir(?:an|en)',
      'veng(?:an)',
      'hac(?:en)',
      'hag(?:an)',
      'quer(?:ían)',
      'cre(?:erían)',
      'respond(?:en|an)',
      'cuent(?:an|en)',
      'animan',
      'animen',
    ].join('|') +
    ')(?![\\p{L}\\p{N}])',
  'iu',
);
// Formas de vosotros del presente y del futuro (creéis, queréis, podéis, tenéis, veréis…)
const VOSOTROS_VERB_RE = /(?<![\p{L}\p{N}])\p{L}{2,}[áéí]is(?![\p{L}\p{N}])/iu;
// Imperativos de «ustedes» (17-11: «¡prepárense que el FUA está a punto de explotar!»; en España: «preparaos», «mirad»).
// Con enclítico y acento («prepárense», «fíjense», «mírenlo», «díganme») no hay lectura de tercera persona: siempre cuentan.
const ENCLITIC_IMPERATIVE_RE =
  /(?<![\p{L}\p{N}])\p{L}*[áéíóú]\p{L}*?(?:en|an)(?:se|selo|sela|selos|selas|lo|la|los|las|me|nos)(?![\p{L}\p{N}])/iu;
// Sueltos («miren», «vean»…) valen como imperativo solo al abrir frase («¡Miren cómo cae!»), tras un conector corto o un vocativo
const BARE_IMPERATIVES = [
  'miren',
  'vean',
  'oigan',
  'escuchen',
  'presten',
  'esperen',
  'dejen',
  'vengan',
  'vayan',
  'sigan',
  'pongan',
  'digan',
  'sepan',
  'tomen',
  'pasen',
  'entren',
  'ayuden',
  'cuiden',
  'apoyen',
  'aguanten',
  'aprovechen',
  'disfruten',
  'celebren',
  'aplaudan',
  'griten',
  'escriban',
  'comenten',
  'atiendan',
  'recuerden',
  'imaginen',
  'animen',
];
const BARE_IMPERATIVE_START_RE = new RegExp(
  '^[\\s¡¿"“«(\\-—]*(?:(?:y|pero|ahora|venga|vamos|todos|a ver|bueno|chat|lusorums?|gente)\\s*,?\\s+)?(?:' +
    BARE_IMPERATIVES.join('|') +
    ')(?![\\p{L}\\p{N}])',
  'iu',
);

function ustedesForm(text) {
  const t = String(text || '');
  if (/(?<![\p{L}\p{N}])ustedes(?![\p{L}\p{N}])/iu.test(t)) return 'ustedes';
  const enclitic = ENCLITIC_IMPERATIVE_RE.exec(t);
  if (enclitic) return enclitic[0];
  for (const sentence of t.split(/(?<=[.!?…])\s+/)) {
    const bare = BARE_IMPERATIVE_START_RE.exec(sentence);
    if (bare) return bare[0].trim();
  }
  for (const sentence of t.split(/(?<=[.!?…])\s+/)) {
    if (!CHAT_ADDRESS_START_RE.test(sentence) && !CHAT_ADDRESS_END_RE.test(sentence)) continue;
    // Con una forma de vosotros en la frase («creéis»), el otro verbo plural («pueden») tiene otro sujeto: no es «ustedes»
    if (VOSOTROS_VERB_RE.test(sentence)) continue;
    const m = USTEDES_VERB_RE.exec(sentence);
    if (m) return m[0];
  }
  return '';
}

function hasLatam(text) {
  return LATAM_RE.test(text) || !!ustedesForm(text);
}

function isRobotRefusal(text) {
  return ROBOT_REFUSAL_RE.test(text);
}

// Repetición o reproche que el evento no trae (17-11: «@x vuelve a regalarle una sub a @y. Ya era hora de que repasara sus
// deberes como habitual»): de una sub, un regalo o un agradecimiento no consta que sea «otra vez» ni se le pide nada a nadie.
const REPEAT_CLAIM_RE =
  /(?<![\p{L}\p{N}])(?:vuelv\p{L}*\s+a\s+\p{L}+|otra\s+(?:vez|sub)|de\s+nuevo|nuevamente|una\s+vez\s+m[aá]s|segunda\s+sub|como\s+(?:siempre|de\s+costumbre)|ya\s+era\s+hora|(?:repas|hac)\p{L}*\s+(?:sus|los)\s+deberes|deberes)(?![\p{L}\p{N}])/iu;
function claimsRepeat(text) {
  const m = REPEAT_CLAIM_RE.exec(String(text || ''));
  return m ? m[0] : '';
}

function matchesFormula(text) {
  return FORMULAS.some((re) => re.test(text));
}

// --- Timer IA: nada de repetir el género, comparaciones forzadas ni autoayuda; cada mensaje empieza distinto ---
// "en este juego de rol y acción", "un título de aventuras"
const GENRE_MENTION_RE =
  /\b(?:juego|t[ií]tulo|aventura|propuesta)\s+de\s+(?:rol|acci[oó]n|aventuras?|plataformas|estrategia|disparos|terror|lucha|mundo abierto|sigilo|puzles?)(?:\s+y\s+(?:rol|acci[oó]n|aventuras?|plataformas|estrategia|disparos|terror|lucha|sigilo))?\b/i;

function mentionsGenre(text) {
  return GENRE_MENTION_RE.test(String(text || ''));
}

// "igual que un despertador un lunes", "con la misma fuerza que un tren", "como un tren de carga"
const FORCED_COMPARISON_RE =
  /\b(?:igual|mismo|misma|mismos|mismas|tan|tanto|tanta)\b[^.!?,;]{0,30}\b(?:que|como)\s+(?:un|una|unos|unas)\s+\p{L}+|\bcomo\s+(?:un|una|unos|unas)\s+(?:tren|despertador|lunes|martes|caf[eé]|bocadillo|domingo|reloj|cohete|rodillo|bulldozer|toro|le[oó]n|volc[aá]n|tormenta|huracan|huracán|ni[ñn]o|abuelo|gato|perro)\w*/iu;

function forcedComparison(text) {
  return FORCED_COMPARISON_RE.test(String(text || ''));
}

// Frases hechas que el modelo coloca donde no pegan (11-11: «hasta el FUA tiene la cola entre las patas» tras media hora
// sin caídas). Lista corta y editable; solo se aplica a los mensajes automáticos (cohost, hook y resumen de media hora).
const IDIOM_RE =
  /(?<!\p{L})(?:(?:la cola|el rabo) entre las (?:patas|piernas)|gato por liebre|(?:tres|cinco) pies al gato|las casta[ñn]as del fuego|como pez en el agua|a troche y moche)(?!\p{L})/iu;

function misusedIdiom(text) {
  return IDIOM_RE.test(String(text || ''));
}

// Grupos de personas (por sexo, edad, físico, origen, religión o ideas): la broma del cohost no va por ahí
const GROUPS_RE =
  /(?<!\p{L})(?:mujeres|hombres|t[ií]as|viej[oa]s|ancian[oa]s|abuel[oa]s|gord[oa]s?|calv[oa]s|enan[oa]s|cieg[oa]s|sord[oa]s|coj[oa]s|discapacit\p{L}*|minusv[aá]lid\p{L}*|homosexual\p{L}*|gays?|lesbianas?|transexual\p{L}*|inmigra\p{L}*|extranjer[oa]s|religi[oó]n\p{L}*|religios[oa]s?|musulman\p{L}*|cat[oó]lic[oa]s|jud[ií][oa]s?|cristian[oa]s|pol[ií]tic[oa]s?|nacionalidad\p{L}*|raza|razas|[eé]tnic\p{L}*|etnias?|acentos?|andalu\p{L}*|catalan\p{L}*|vasc[oa]s|galleg[oa]s|latin[oa]s|sudamerican\p{L}*|chin[oa]s|moros?|negr[oa]s)(?!\p{L})/iu;

function mentionsGroups(text) {
  return GROUPS_RE.test(String(text || ''));
}

// "¿Qué os da fuerzas cuando el mundo se pone difícil?": frases de autoayuda y preguntas de motivación
const SELF_HELP_RE =
  /\b(?:qu[eé] os (?:da|mueve|motiva|anima|inspira|hace seguir)|fuerzas?\s+(?:cuando|para seguir|para levantarse)|cuando el mundo|se pone dif[ií]cil|superar (?:las |la )?(?:adversidades?|dificultades|obst[aá]culos)|nunca te rindas|lo que no te mata|sigue tus sue[ñn]os|cada ca[ií]da (?:es|nos) (?:ense[ñn]a|una lecci[oó]n)|aprend(?:e|emos) de cada)\b/i;

function selfHelp(text) {
  return SELF_HELP_RE.test(String(text || ''));
}

// Expresiones con etnias o pueblos (la broma no va por ahí). «gitano/a» y derivados se vetan siempre (el 11-11 el resumen de
// media hora repitió «gitano desgastado»); !dios_fua solo puede nombrarlos si la pregunta del usuario los trae (mentionsEthnicTerms).
const ETHNIC_RE = new RegExp(
  '\\b(?:' +
    [
      'payos?',
      'payas?',
      'gitan\\p{L}*',
      'judiadas?',
      'jud[ií]os? de mierda',
      'como un jud[ií]o',
      'sudacas?',
      'negratas?',
      'moracos?',
      'moros? de mierda',
      'panchit[oa]s?',
      'charnegos?',
      'maketos?',
      'chinos? de mierda',
      '(?:trabaj\\p{L}+|curr\\p{L}+) como un (?:negro|chino)',
      'hacer el indio',
      'gypsy|gypsies',
    ].join('|') +
    ')(?![\\p{L}\\p{N}_])',
  'iu',
);

// ¿El texto nombra una etnia o pueblo vetado? (!dios_fua lo compara también con la pregunta)
function mentionsEthnicTerms(text) {
  return ETHNIC_RE.test(String(text || ''));
}

// El juego se nombra con su título completo: «Shadow» a secas por «Shadow of the Colossus» confunde a quien lo oye.
// → la palabra del título que aparece sin el título entero, o '' si no hay abreviatura (títulos de una sola palabra: nunca).
// Una palabra del título que también es corriente en español («final» en «FINAL FANTASY XVI») no delata nada: «al final del directo».
const TITLE_COMMON_RANK = 5000;
const TITLE_STOP = new Set(['the', 'of', 'and', 'para', 'del', 'con', 'las', 'los', 'una', 'what', 'from', 'with']);
// Siglas de un título («FINAL FANTASY XVI» → ff; «Grand Theft Auto V» → gta; «Shadow of the Colossus» → sotc y sc): las
// iniciales de sus palabras sin contar la numeración, con y sin las palabras vacías. «FF XVI» por el título entero (13-11).
const TITLE_NUMERAL_RE = /^(?:\d+|[ivxlc]+)$/;
function titleAcronyms(parts) {
  const words = parts.filter((w) => !TITLE_NUMERAL_RE.test(w));
  const initials = (list) => list.map((w) => w[0]).join('');
  return [...new Set([initials(words), initials(words.filter((w) => !TITLE_STOP.has(w)))])].filter(
    (a) => a.length >= 2,
  );
}
// La sigla como palabra suelta. Las de dos letras y las que también son una palabra («sos») solo cuentan en mayúsculas
// («FF», «RE»), para no chocar con «re» o «de»
function acronymIn(text, acronym) {
  const flags = acronym.length >= 3 && wordRank(acronym) === Infinity ? 'iu' : 'u';
  return new RegExp(`(?<![\\p{L}\\p{N}])${acronym.toUpperCase()}(?![\\p{L}\\p{N}])`, flags).test(String(text || ''));
}
function abbreviatedGame(text, game = '') {
  const title = norm(String(game).replace(/\(.*?\)/g, ' '))
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const parts = title.split(' ').filter(Boolean);
  if (parts.length < 2 || title === 'desconocido') return '';
  const t = norm(text)
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .replace(/\s+/g, ' ');
  if ((' ' + t + ' ').includes(' ' + title + ' ')) return '';
  const acronym = titleAcronyms(parts).find((a) => acronymIn(text, a));
  if (acronym) return acronym.toUpperCase();
  const hit = parts.find(
    (w) =>
      w.length >= 5 &&
      !TITLE_STOP.has(w) &&
      wordRank(w) >= TITLE_COMMON_RANK &&
      (' ' + t + ' ').includes(' ' + w + ' '),
  );
  return hit || '';
}

// En vez de descartar el texto por llevar el título abreviado («Horizon» por «Horizon Forbidden West», 16-11), el código lo
// completa. Solo si la regla de abreviatura saltaría por una palabra del principio del título que va sola, con mayúscula
// inicial, sin comillas y sin otra palabra con mayúscula o número detrás («Horizon Zero Dawn» es otro juego). Lo que no se
// pueda corregir con seguridad (siglas, palabras sueltas del final, otro título) se devuelve igual y el validador lo descarta.
function completeGameTitle(text, game = '') {
  const input = String(text ?? '');
  const hit = abbreviatedGame(input, game);
  if (!hit || hit !== hit.toLowerCase()) return input; // sin abreviatura, o es una sigla
  const full = String(game)
    .replace(/\(.*?\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = full
    .split(' ')
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  if (words.length < 2) return input;
  // Del prefijo más largo al más corto que contenga la palabra delatora
  for (let k = words.length - 1; k >= 1; k--) {
    const prefix = words.slice(0, k);
    if (!prefix.some((w) => norm(w) === hit)) continue;
    const body = prefix.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    const re = new RegExp(`(?<![\\p{L}\\p{N}«"“'])(${body})(?![\\p{L}\\p{N}])(?!\\s*[»"”'])(?!\\s+[\\p{Lu}\\d])`, 'gu');
    let changed = false;
    const out = input.replace(re, (m) => {
      if (m[0] !== m[0].toUpperCase()) return m;
      changed = true;
      return full;
    });
    if (changed) return out;
  }
  return input;
}

// Título sin tildes, signos ni paréntesis, para comparar
const plainTitle = (s) =>
  norm(String(s || '').replace(/\(.*?\)/g, ' '))
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

// El juego va en masculino («el juego»): «esa Horizon Forbidden West» (15-11) → el trozo con artículo femenino, o ''
const FEMININE_ARTICLES = 'la|una|esa|esta|aquella|otra|toda la';
function genderedGameTitle(text, game = '') {
  const title = plainTitle(game);
  if (!title || title === 'desconocido') return '';
  const m = new RegExp(`(?:^| )((?:${FEMININE_ARTICLES}) ${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?= |$)`).exec(
    plainTitle(text),
  );
  return m ? m[1] : '';
}

// «partir» sin «se» (15-11: «el chat no para de partir»): la expresión es «partirse». «a partir de» y «partir» a secas no se tocan
const PARTIR_RE =
  /(?<![\p{L}])(?:(?:para|paran|parar|deja|dejan|dejar)\s+de\s+partir|(?:est[aá]n?|sigue[n]?|anda[n]?)\s+partiendo(?!\s+de(?![\p{L}]))|partiendo\s+de\s+(?:la\s+)?risa)(?![\p{L}])/iu;

// Rasgos o comparaciones inventadas de Manu y Pao («Pao sin Wi-Fi», «más lento que Manu»): solo salen por lo que hacen en los hechos
const STREAMER_TRAIT_RE =
  /(?<![\p{L}])(?:(?:Manu|Pao)\s+sin\s+(?!(?:el|la|los|las|un|una|su|sus|ni|parar|dejar)(?![\p{L}]))(?!\p{L}+(?:ar|er|ir|arse|erse|irse)(?![\p{L}]))\p{L}|m[aá]s\s+\p{L}+\s+que\s+(?:Manu|Pao)(?![\p{L}])|(?:Manu|Pao)\s+es\s+(?:el|la|un|una)\s+m[aá]s\s+\p{L})/iu;

function streamerTrait(text) {
  return STREAMER_TRAIT_RE.test(String(text || ''));
}

// Frases, costumbres o gustos inventados de Manu y Pao en las menciones («Manu siempre dice que le recuerda a…», «a Pao le encanta…»,
// 10-12). Solo valen si los dijo el usuario en su pregunta.
const STREAMER_CLAIM_RE =
  /(?<![\p{L}])(?:(?:Manu|Pao)\s+(?:siempre|nunca|casi siempre|suele[n]?|sol[ií]a|odia|adora|ama|prefiere|dice que|dijo que|cuenta que|jura que|cree que|se acuerda de|no soporta|le\s+(?:encanta|gusta|fascina|molesta|recuerda))|a\s+(?:Manu|Pao)\s+le\s+(?:encanta|gusta|fascina|molesta|recuerda|da|pone)|(?:Manu|Pao)[^.!?¿]{0,40}?(?<![\p{L}])le\s+recuerda\s+a)(?![\p{L}])/iu;

function streamerClaim(text, question = '') {
  if (!STREAMER_CLAIM_RE.test(String(text || ''))) return false;
  return !STREAMER_CLAIM_RE.test(String(question || ''));
}

function partirWithoutSe(text) {
  return PARTIR_RE.test(String(text || ''));
}

// Lo que hace el chat solo se cuenta si está entre los hechos (15-11: «el chat no para de gritar FUA» sin que nadie lo escribiera)
const CHAT_ACTIVITY_RE =
  /(?<![\p{L}])(?:el chat|los lusorums)(?:\s+\p{L}+){0,2}?\s+(?:no para(?:n)? de|sigue[n]?|est[áa]n|est[á]|se (?:parte[n]?|pone[n]?|ha[n]? puesto|queja[n]?)|grita[n]?|pide[n]?|pidi[oó]|spamea[n]?|escribe[n]?|repite[n]?|r[ií]e[n]?|aplaude[n]?|ha[n]? (?:empezado|vuelto)|manda[n]?|llena[n]?)(?![\p{L}])/iu;

function claimsChatActivity(text) {
  return CHAT_ACTIVITY_RE.test(String(text || ''));
}

// Lugares de escenario («cruzar el desierto», 15-11): si el texto nombra uno que no sale de los datos permitidos (hechos, juego,
// ficha), es un detalle inventado. Lista corta y editable. Devuelve el lugar o ''.
const PLACE_WORDS = [
  'desierto',
  'selva',
  'jungla',
  'bosque',
  'monta[ñn]as?',
  'cueva',
  'caverna',
  'oc[eé]ano',
  'pantano',
  'glaciar',
  'nieve',
  'volc[aá]n',
  'isla',
  'templo',
  'ruinas',
  'mazmorra',
  'valle',
  'tundra',
  'pradera',
  'aldea',
  'ca[ñn][oó]n',
  'acantilado',
  'lago',
  'cascada',
  'fortaleza',
  'laberinto',
  'castillo',
];
const PLACE_RE = new RegExp(`(?<![\\p{L}])(?:${PLACE_WORDS.join('|')})(?![\\p{L}])`, 'iu');

function unlistedPlace(text, allowed = []) {
  const m = PLACE_RE.exec(String(text || ''));
  if (!m) return '';
  const root = norm(m[0]).replace(/s$/, '');
  return norm([].concat(allowed).join(' ')).includes(root) ? '' : m[0];
}

// Aviso del modo sombra de la regla de lugares: «se habría descartado por lugar: «desierto»» o '' si no hay lugar inventado.
// Solo para registrar en bot.log; nunca descarta nada (menciones y cohost).
function placeShadowNote(text, allowed = []) {
  const place = unlistedPlace(text, allowed);
  return place ? `se habría descartado por lugar: «${place}»` : '';
}

// Anglicismos (data/anglicismos.txt: «palabra | cómo se dice»): «lads», «power», «vibes»… → { word, es } o null.
// `allowed`: textos donde la palabra sí es legítima (el título del juego, lo que escribió quien pregunta).
let anglicisms = null;
function loadAnglicisms() {
  if (anglicisms) return anglicisms;
  anglicisms = new Map();
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'data', 'anglicismos.txt'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      const [word, es = ''] = line.split('|').map((x) => x.trim());
      if (word) anglicisms.set(norm(word), es);
    }
  } catch {
    /* sin lista no se vigila nada */
  }
  return anglicisms;
}
function anglicism(text, allowed = []) {
  const list = loadAnglicisms();
  if (!list.size) return null;
  const ok = new Set(
    norm([].concat(allowed).join(' '))
      .split(/[^a-z0-9ñ]+/)
      .filter(Boolean),
  );
  const clean = String(text || '').replace(/https?:\/\/\S+|@\w+|\bparlus1\w*/gi, ' ');
  for (const w of norm(clean).split(/[^a-z0-9ñ]+/)) {
    if (list.has(w) && !ok.has(w)) return { word: w, es: list.get(w) };
  }
  return null;
}
const ANGLICISM_REASON = ({ word, es }) =>
  `usa el anglicismo «${word}»; ${es ? `di «${es}» en español` : 'dilo en español'}`;

// Juzgar el ambiente del chat ("el chat está quieto/dormilón") no es un comentario, es relleno
const MOOD_JUDGING_RE =
  /\b(chat|ambiente|sala|canal)\b[^.!?]{0,40}\b(quiet[oa]s?|dormid[oa]s?|dormil[oó]n\w*|apagad[oa]s?|tranquil[oa]s?|silencios[oa]s?|muert[oa]s?|vac[ií][oa]s?|callad[oa]s?|mud[oa]s?)\b|\b(silencio|calma) (en el|del) chat\b/i;

function judgesChatMood(text) {
  return MOOD_JUDGING_RE.test(String(text || ''));
}

// --- Redacción y temas vetados (cohost, hook, timer, menciones y avisos) ---
// Vida personal: el bot no comenta comida, sueño, familia, trabajo, salud ni fútbol de nadie
const PERSONAL_RE =
  /\b(paella|tapas?|comer|comiendo|comida|cenar|cenando|cena|desayun\w*|almuerz\w*|hambre|sue[ñn]o|dormir|durmiendo|siesta|familia|hij[oa]s?|ni[ñn][oa]s?|madre|padre|abuel[oa]s?|novi[oa]|esposa|marido|trabajo|trabajar|curro|oficina|enferm[oa]s?|enfermedad|m[eé]dico|hospital|resfriad[oa]|salud|f[uú]tbol|estudi(?:o|os|a|as|ar|ando|ante|antes)|duch\w*|ba[ñn]o(?! de sangre)|ba[ñn]os|ba[ñn]ar\w*|ba[ñn]ando|aseo|higiene|lavarse|sudor|sudar|sudando|(?<!cuerpo a )cuerpo(?! a cuerpo)|universidad|universitari[oa]s?|carrera|facultad|ade|semestres?|ex[aá]men(?:es)?|asignaturas?|oposici[oó]n(?:es)?|instituto|colegio)\b/i;

// "familia" como saludo al chat ("¡gracias, familia!", "la gran familia Lusorum") no es vida personal; "la familia de Manu" sí
const FAMILY_GREETING_RE =
  /\b(?:gran |nuestra |toda la |querida |esta |mi |la )?familia\b(?!\s+(?:de|del)\s+(?!lusorums?\b|fua\b|los lusorums\b)\p{L})/giu;

// Pareja, gimnasio, peso y kilos (11-11: «la gordi», «una banca de 110kg»). Siempre con posesivo o en expresiones completas:
// «peso pesado», «la mujer del cuadro» o «el peso del juego» no cuentan.
const PERSONAL_BODY_RE =
  /\b(?:gordis?|(?:mi|tu|su|nuestra) (?:mujer|se[ñn]ora|pareja|parienta|churri|costilla|chica|chico|ex)|parienta|churri|esposo|gimnasio|gym|pesas|mancuernas?|crossfit|culturismo|press de banca|banca de \d+|(?:en|de) banca|kilos?|kgs?|\d+\s*kg|pes(?:o|aba|abas|ar) \d+|peso corporal|b[aá]scula|dieta|engord\p{L}*|adelgaz\p{L}*|metabolismo|calor[ií]as)(?![\p{L}\p{N}_])/iu;

function personalMatch(text) {
  const t = String(text || '').replace(FAMILY_GREETING_RE, ' ');
  return PERSONAL_RE.test(t) || PERSONAL_BODY_RE.test(t);
}

// Insultos y groserías del chat: el bot no las repite
const PROFANITY_RE =
  /\b(put[oa]s?|joder|jod\w+|co[ñn]o|co[ñn]azo|mierda|cabr[oó]n\w*|gilipoll\w+|subnormal\w*|imb[eé]cil\w*|idiota\w*|cag\w+|polla|capull\w+|zorra|maric[oó]n\w*|hostia\w*|retrasad[oa]s?)\b/i;

// El bot no habla de sí mismo en tercera persona
// Palabra completa: «botón», «bota», «bote» y «robot» no cuentan
const BOT_SELF_RE = /(?<![\p{L}\p{N}_])(?:el|este|ese|un) bot(?![\p{L}\p{N}_])/iu;

// "el FUA" siempre en masculino
const FUA_GENDER_RE = /\b(?:la|una|esa|esta|mi|tu|su|nuestra|vuestra|otra|toda la|la gran)\s+fua\b/i;

function fuaGender(text) {
  return FUA_GENDER_RE.test(String(text || ''));
}

// Arreglo directo (!dios_fua): "la FUA" pasa a "el FUA"
const FUA_FIX = {
  la: 'el',
  una: 'un',
  esa: 'ese',
  esta: 'este',
  mi: 'mi',
  tu: 'tu',
  su: 'su',
  nuestra: 'nuestro',
  vuestra: 'vuestro',
  otra: 'otro',
};

function fixFuaGender(text) {
  return String(text || '').replace(
    /\b(la|una|esa|esta|mi|tu|su|nuestra|vuestra|otra)(\s+)(fua)\b/gi,
    (m, art, sp, w) => {
      const a = FUA_FIX[art.toLowerCase()];
      return (art[0] === art[0].toUpperCase() ? a[0].toUpperCase() + a.slice(1) : a) + sp + w;
    },
  );
}

// Quien juega es Manu; Pao no
const MANU_PAO_RE =
  /\bmanu y pao\b[^.!?]{0,40}\b(?:mueren|muere|caen|cae|juegan|juega|se levantan|renacen|siguen|sigue|brillan|vuelven|vuelvan|firmes?)\b/i;

// Dios Fua es el bot del canal, no su creador (lo creó vlxj97)
const CREATOR_CLAIM_RE = /\b(?:soy|somos)\s+(?:el\s+)?(?:creador|due[ñn]o|jefe)\b|\b(?:creador|due[ñn]o) del canal\b/i;

// El canal es de Manu y Pao; vlxj97 solo creó el bot: nada de atribuirle el canal
const CHANNEL_OWNER_RE =
  /\bvlxj97\b[^.!?]{0,25}\b(?:lleva|llevan|dirige|gestiona|maneja)\s+(?:el|este|todo|esto|la)\b|\b(?:lleva|llevan|dirige|dirigen|gestiona|gestionan|maneja|manejan)\b[^.,;:!?]{0,30}\bvlxj97\b|\b(?:canal|stream|directo)\s+(?:de|del)\s+@?vlxj97\b|\bvlxj97\b[^.!?]{0,20}\b(?:es|fue)\s+(?:el\s+)?(?:due[ñn]o|jefe|streamer|creador del canal)|\bvlxj97\b[^.!?]{0,15}\bcre[óo]\s+(?:el|este)\s+canal\b|\bvlxj97\b[^.!?]{0,60}\b(?:mastermind|cerebro|fundador|art[ií]fice|responsable|al mando|detr[aá]s|tras)\b[^.!?]{0,30}\b(?:canal|parlusorum|stream|directo|manu y pao)\b|\bvlxj97\b[^.!?]{0,40}\b(?:creador|due[ñn]o|jefe)\s+(?:de|del)\s+(?:el\s+)?(?:parlusorum|canal|stream)\b|\bvlxj97\b[^.!?]{0,40}\b(?:master|m[aá]ster|jefe|l[ií]der|rey|amo)\s+(?:de|del)\s+(?:los\s+)?(?:lusorums?|parlusorum|canal|stream|chat)\b|\b(?:mastermind|cerebro|fundador|art[ií]fice|al mando|detr[aá]s)\b[^.!?]{0,30}\b(?:canal|parlusorum)\b[^.!?]{0,30}\bvlxj97\b/i;

function claimsChannelOwner(text) {
  return CHANNEL_OWNER_RE.test(String(text || ''));
}

// Consejos y mecánicas que el usuario no ha pedido
const TIPS_RE = /\b(tips?|consejos?|trucos?)\b/i;

// ¿El bot OFRECE consejos («si quieres más tips», «te doy un consejo», «un truco: …», «el mejor truco es…»)? Preguntar al usuario
// por los suyos («¿Algún truco para no caer?», 15-11) no es ofrecerlos: una frase que nombra consejos solo cuenta si no es una
// pregunta o si en ella ofrece («¿quieres un consejo?»).
const TIPS_OFFER_RE =
  /\b(?:si (?:quieres|necesitas|te hace falta)|te (?:doy|dejo|paso|daré|ofrezco|recomiendo|regalo)|quieres (?:un|algún|unos|más)|aqu[ií] (?:va|tienes)|(?:mi|el|otro|un) (?:mejor )?(?:tips?|consejo|truco)\s*(?::|es\b)|m[aá]s (?:tips|consejos|trucos))\b|\b(?:tips?|consejos?|trucos?)\s*:/i;

function offersTips(text) {
  return String(text || '')
    .split(/(?<=[.!?…])\s+/)
    .some((sentence) => TIPS_RE.test(sentence) && (!/\?/.test(sentence) || TIPS_OFFER_RE.test(sentence)));
}

const REDIRECT_RE =
  /no me mola hablar de|no hablo de (?:mec[aá]nicas|juegos?)|prefiero no hablar de (?:mec[aá]nicas|juegos?)/i;

// Otros videojuegos que la IA suele citar por asociación ("vibra de Ragnarok y Sekiro"). Los del canal (games_played) se añaden aparte.
const OTHER_GAMES_RE =
  /\b(sekiro|elden ring|dark souls|bloodborne|ragnar[oö]k|god of war|hollow knight|nioh|wukong|genshin|zelda|mario|minecraft|fortnite|witcher|cyberpunk|devil may cry|bayonetta|ghost of (?:tsushima|y[oō]tei)|lies of p|stellar blade|hades|celeste|cuphead|resident evil|silent hill|last of us|it takes two|stick of truth)\b/i;

// Juego actual y juegos del canal, para no tratarlos como "otro juego" salvo que no sea el actual
// `allowedGames`: juegos que el hecho del momento nombra (el cambio «de Sackboy a Gears of War»): el anterior no es «otro juego»
function mentionsOtherGame(text, currentGame = '', channelGames = [], allowedGames = []) {
  const t = norm(text);
  const cur = norm(currentGame);
  const allowed = allowedGames.map((g) => norm(g)).filter((g) => g.length >= 3);
  const isCurrent = (name) =>
    (cur && (cur.includes(name) || name.includes(cur))) || allowed.some((g) => g.includes(name) || name.includes(g));
  for (const g of channelGames) {
    const n = norm(g)
      .replace(/\(.*?\)/g, '')
      .trim();
    if (n.length >= 4 && !isCurrent(n) && t.includes(n)) return g;
  }
  const m = norm(text).match(OTHER_GAMES_RE);
  return m && !isCurrent(m[1]) ? m[1] : null;
}

// "ha derribado 11 enemigos": el bot confundía muertes con victorias; no hay dato de enemigos derribados
const KILLS_CLAIM_RE =
  /\b(?:derrib\w+|elimin\w+|abati\w+|mat[oó]|liquid\w+|vencid\w+)\s+(?:a\s+)?(?:\d+|\w+)\s+enemig\w+|\b\d+\s+enemig\w+/i;

function claimsEnemyKills(text) {
  return KILLS_CLAIM_RE.test(String(text || ''));
}

// ParLusorum es una cuenta compartida por Manu y Pao: nunca se le pone género
const GENDERED_ADDRESS_RE =
  /\b(t[ií]a|t[ií]o|amig[oa]s?|hermano|hermana|compa[ñn]er[oa]|colega|chic[oa]|crack|reina|rey|bro|se[ñn]or[a]?)\b/i;

function genderedParlusorum(text) {
  return /parlusorum/i.test(text) && GENDERED_ADDRESS_RE.test(text);
}

// Resumen de fin de stream: siempre en positivo y con lo que pasó
const NEGATIVE_SUMMARY_RE =
  /\b(poca acci[oó]n|sin acci[oó]n|falta de acci[oó]n|aburrid[oa]s?|flojo|floja|mon[oó]tono|mon[oó]tona|decepcion\w*|desastre|pobre|vac[ií][oa]|muerto|lento|lenta|sin nada|nada (?:que|de) (?:contar|destacar))\b/i;

function negativeSummary(text) {
  return NEGATIVE_SUMMARY_RE.test(text);
}

// El resumen de fin de stream (que luego entra en el prompt de los siguientes) solo habla del juego, el stream y el ambiente del chat.
// Lista ampliada SOLO para el resumen: en directo "el calor del combate" es una frase válida, aquí "calor veraniego" es charla del chat.
const SUMMARY_PERSONAL_RE =
  /\b(hamburguesas?|pizzas?|bocadill\w+|merienda\w*|tortilla|helados?|cervezas?|calor|calurosa?|veran(?:o|iego|iega)|invierno|fr[ií]o|lluvi\w+|llov\w+|clima|temperatura|playa|piscina|vacaciones|cumplea[ñn]os|boda|ex[aá]menes?|examen|estudi(?:o|os|ar|ando)|universidad|instituto|clase|jefe del trabajo|resaca|borrach\w+|fiesta)\b/i;

function summaryPersonalLife(text) {
  const t = String(text || '');
  return personalMatch(t) || SUMMARY_PERSONAL_RE.test(t.replace(FAMILY_GREETING_RE, ' '));
}

// «Dios fua si tuvieras cuerpo te meto un puño» → «Si tuvieras cuerpo, yo también te meto un puño»: devolver al usuario su
// propia hipótesis en segunda persona no es una respuesta. Se detecta la hipótesis del usuario repetida en la respuesta.
const HYPOTHETICAL_RE =
  /\bsi (?:tuvieras|tuvieses|fueras|fueses|pudieras|pudieses|estuvieras|estuvieses|supieras|quisieras)\s+\p{L}+/giu;

function mirrorsUser(text, question) {
  const asked = (String(question || '').match(HYPOTHETICAL_RE) || []).map(norm);
  if (!asked.length) return false;
  const reply = norm(text);
  return asked.some((phrase) => reply.includes(phrase));
}

// Alguien dice que está mal o de bajón: el cohost libre calla
const PERSONAL_DISTRESS_RE =
  /\b(baj[oó]n|bajona|de bajon|estoy mal|me siento mal|me encuentro mal|triste|tristeza|deprimid[oa]|depre|ansiedad|agobiad[oa]|estresad[oa]|llorand[oa]|mal d[ií]a|hecho polvo|no puedo m[aá]s)\b/i;

function hasPersonalDistress(text) {
  return PERSONAL_DISTRESS_RE.test(String(text || ''));
}

// Juegos que nombra un hecho de cambio de juego («Han cambiado de juego: de A a B» o «…: ahora juegan a B»)
const GAME_CHANGE_RE = /Han cambiado de juego: (?:de (.+?) a (.+?)|ahora juegan a (.+?))\s*\.?\s*$/;
function gameChangeGames(texts = []) {
  const games = [];
  for (const t of texts) {
    const m = GAME_CHANGE_RE.exec(String(t || '').trim());
    if (m) games.push(...[m[1], m[2], m[3]].filter(Boolean));
  }
  return [...new Set(games)];
}

module.exports = {
  gameChangeGames,
  FORMULAS,
  mentionsMechanics,
  citesGameScore,
  disparagesGame,
  ETHNIC_RE,
  mentionsEthnicTerms,
  mirrorsUser,
  personalMatch,
  PROFANITY_RE,
  BOT_SELF_RE,
  FUA_GENDER_RE,
  MANU_PAO_RE,
  CREATOR_CLAIM_RE,
  CHANNEL_OWNER_RE,
  hasLatam,
  anglicism,
  ANGLICISM_REASON,
  isRobotRefusal,
  matchesFormula,
  claimsRepeat,
  judgesChatMood,
  SPORTS_RE,
  fuaGender,
  claimsEnemyKills,
  mentionsGenre,
  forcedComparison,
  misusedIdiom,
  mentionsGroups,
  selfHelp,
  mentionsOtherGame,
  abbreviatedGame,
  completeGameTitle,
  genderedGameTitle,
  partirWithoutSe,
  streamerTrait,
  streamerClaim,
  claimsChatActivity,
  unlistedPlace,
  placeShadowNote,
  MECHANICS_RE,
  leaksTech,
  mentionsSheet,
  mentionsGameFacts,
  TIPS_RE,
  offersTips,
  REDIRECT_RE,
  genderedParlusorum,
  LATAM_RE,
  ROBOT_REFUSAL_RE,
  fixFuaGender,
  claimsChannelOwner,
  negativeSummary,
  summaryPersonalLife,
  hasPersonalDistress,
  mentionsGame,
  mentionsGameName,
  talksAboutGames,
};
