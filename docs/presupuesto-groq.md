# Presupuesto de Groq

Límites reales de la cuenta (12-2026), **por modelo** (`gpt-oss-120b`, `gpt-oss-20b`, `qwen3.8-27b`): **10 peticiones/min, 100 peticiones/día, 8.000 tokens/min y 200.000 tokens/día**. El canal hace como mucho 8 h de directo al día.

**El límite diario es una ventana deslizante de 24 h, no un reinicio a hora fija** (medido el 18-12-2026 en las cabeceras del 120b, sin reinicio a medianoche UTC): las peticiones gastadas vuelven al cupo poco a poco, a razón de **1 cada 14,4 min** (24 h ÷ 100). Medidas: 20 gastadas → `x-ratelimit-reset-requests` 4h48m; 50 gastadas → 12h0m. Es decir, `reset-requests` = peticiones gastadas × 14,4 min, el tiempo que tardaría en volver el cupo entero. Consecuencias: un directo no «empieza de cero» a una hora concreta, lo gastado ayer a última hora sigue pesando hoy y cada 3 h vuelven unas 12 peticiones. `x-ratelimit-remaining-requests` es la cifra buena y por eso el router la prefiere a su contador local.

**Lo que limita son las peticiones, no los tokens.** El 10-12 (GTA VI, 6 h 20) el 120b hizo 42 llamadas (≈6,6/h, ≈53 en 8 h) y gastó el 23 % de sus tokens: con 100 peticiones/día, un directo de 8 h ya usaba más de la mitad. Por eso el reparto se mide en peticiones y los tokens (que sobran) se cambian por menos llamadas.

## Reglas del router (`src/utils/ai-router.js`)

- Objetivo: **≤ 75 peticiones/día por modelo** en un directo de 8 h (quedan 25 de margen: 10 de reserva, reintentos y un directo largo).
- `AI_GROQ_RPM` (defecto 10, se corta al 90 %: 9/min), `AI_GROQ_TPM` (8000, al 85 %), `AI_GROQ_RPD` (100) y `AI_GROQ_RPD_RESERVE` (10). El contador local de peticiones por modelo es **una ventana deslizante de 24 h** (`state.getAiWindowRequests`: la hora de cada petición, como mucho 100 por modelo, persistidas en `bot_state.groqDay.times` y válidas aunque cambie el día UTC). Se usa solo mientras no haya cabecera de Groq vigente; en cuanto llega una respuesta manda `x-ratelimit-remaining-requests`. Los tokens diarios siguen contándose por día UTC (aproximación). Un modelo con menos de 10 peticiones de margen (o con `x-ratelimit-remaining-requests` < 10) cuenta como «sin presupuesto»: lo espontáneo (`SILENT_KINDS`: cohost, timer, hook, quemeperdi) **calla** y lo que pide una persona (menciones, `!dios_fua`, comandos) **pasa al siguiente modelo**.
- Las peticiones del stream por tipo y modelo (`state.getAiKindUsage`) salen en el log de fin de stream («peticiones por tipo: cohost 28, pick 20…») para revisar el reparto.

## Reparto de tipos

| Modelo         | Tipos                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 120b (generan) | `cohost`, `mention`, `provocation`, `diosfua`, `quemeperdi`, `timer` (resumen de media hora) y `recap` (resumen de fin de stream, `memory/handler.js`)                   |
| 20b            | `review` (factcheck y **revisor de sentido del cohost**, 1 llamada por candidato elegido, `sense: true`) y reserva de los del 120b                                       |
| qwen           | `pick` (selector del cohost y del timer), `alert`, `command`, `trivia`, `hook` IA (solo con sucesos) y `endstream` (lore y autoevaluación); reserva final del grupo 120b |

Las preguntas al chat (hooks) siguen fijas, sin llamadas; el hook IA solo sale con caídas o jefes.

## Estimación para 8 h (base: el 10-12, escalado ×1,26)

| Modelo | Antes (est. 8 h) | Ahora (est. 8 h)                                                                                                                                 | Tope |
| ------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---- |
| 120b   | ~53              | cohost ~32 · menciones ~8 · resumen de media hora ~10 (solo si hay algo que contar) · resumen de fin ~2 · `!dios_fua`/`!quemeperdi` ~8 = **~60** | 75   |
| qwen   | ~26              | selector ~26 · alertas ~5 · trivia/comandos ~4 · hook IA ~0-4 · lore/autoevaluación 2 = **~40**                                                  | 75   |
| 20b    | ~5               | revisor de sentido ~26 · revisión de menciones ~8 · revisión del resumen/hook ~4 = **~38**                                                       | 75   |

Lo que más puede desviarse es `!dios_fua`: con 20 consultas el 120b pasa de 75 y las siguientes van al 20b (la reserva es automática).

## Llamadas del cohost que no acaban en mensaje

El 10-12: 38 ciclos libres, 11 enviados. De los 27 descartes, 17 fueron `sin_tema` (sin llamada). Quedaron ≈38 llamadas al 120b para 21 ciclos con llamada y 11 mensajes: **≈3,5 llamadas por mensaje**, el 70 % sin mensaje. Cambios (tokens por peticiones):

1. `COHOST_CANDIDATES` 3 → **5** (`max_tokens` 650): más candidatos por llamada, más probable que uno pase los filtros sin reintentar (+~200 tokens/llamada).
2. **Segundo intento solo si lo tumbó una regla del código** (arreglable con la corrección) y al 120b le quedan **> 30 peticiones**. Ni el selector ni el revisor de sentido ni el factcheck justifican otra generación.
3. **Reparar en vez de descartar** lo determinista: mayúsculas raras (a minúscula) y título del juego incompleto (`completeGameTitle`).
4. Barreras previas sin llamada: las risas piden 3 usuarios y 4 líneas (y 2 h entre risas); el tiempo se ofrece una vez por hora.
5. No se fusionan selector y revisor de sentido en una sola llamada (la separación da otra familia de modelo que el generador): solo si el 20b o qwen se acercaran al tope.

## Menciones

`reasoning_effort: medium` (`MENTION_REASONING_EFFORT`; la holgura de `max_tokens` sube de 64 a 1000 con medium: con 320 y con 640 el razonamiento agotaba el margen en 1 de cada 3 menciones y salía vacío (eval del 18-12)) y contexto de **hasta 10 mensajes de los últimos 10 min** de ese usuario: sus mensajes en el chat (`origin: 'chat'`, no los dirigidos al bot) y sus menciones con las respuestas del bot, más `<tu_pregunta>` si respondía a una pregunta del bot. Solo en RAM y se borran con `!olvidame`. Las provocaciones siguen en `low` (réplicas de 60 tokens).

**Latencia** (objetivo ≤ ~5 s por respuesta completa: generación + revisión + selector): el informe de calidad (`logs/calidad-*.txt`) añade la latencia por mensaje y un bloque «LATENCIA POR ORIGEN» (p50/p95), y `npm run eval` imprime p50/p95 por ruta y avisa si el p95 de las menciones pasa de 5 s. **Medida real pendiente**: si el p95 > 5 s, `MENTION_REASONING_EFFORT=low`.

## Referencia anterior (tokens, 11-11)

(Cifras de tokens; los límites de peticiones de arriba son los que mandan. El «1.000 peticiones/día» de entonces ya no es el de la cuenta.)

- **Caché de Groq (documentación, consultada 11-11)**: solo `openai/gpt-oss-20b`/`120b`/`safeguard-20b` (qwen no); prefijo mínimo de 128 a 1.024 tokens según el modelo; 50 % de descuento en los tokens cacheados; caducan a las 2 h sin uso; «los tokens cacheados no cuentan para los límites de uso» (TPM), pero **la página no dice nada del límite diario (TPD)**. Prueba real con un prefijo idéntico de 3.400 tokens: la respuesta no trae `cached_tokens`, así que no se pudo confirmar ningún acierto. Por eso el presupuesto de abajo **no cuenta con la caché** (lo que llegue es margen). Los prefijos fijos de los prompts (identidad + forma) son de ~150 tokens: probablemente por debajo del mínimo.
- **Presupuesto de tokens, directo de 6 h (límites por modelo: 8.000/min, 200.000/día, 1.000 peticiones/día)**. Tokens por llamada medidos (`logs/comparativa-modelos.md` y los evals): cohost ~620 (generación), selector ~750, mención ~1.260, `!dios_fua` con ficha ~1.200, factcheck ~300-500, alerta/hook/timer ~700-800, trivia/comando ~500-600. Ritmo por hora de un directo normal: cohost 8 comentarios (×1,3 llamadas), `!dios_fua` 6, menciones/provocaciones 10, reacciones 3, `!quemeperdi` 2, trivia 3, comandos 3, alertas 6, hooks 4, timer 2, fin de stream 1 (~6k).

| Modelo       | Tipos                                                                                                                        | Tokens/hora | 6 h   | % de 200k |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------- | ----------- | ----- | --------- |
| gpt-oss-120b | cohost 6,4k · `!dios_fua` 7,2k · reacciones 1,5k · `!quemeperdi` 1,8k                                                        | ~17k        | ~101k | 51 %      |
| gpt-oss-20b  | menciones 12,6k · revisiones (cohost, juego, mención) ~6,9k · selector del timer 1,5k                                        | ~21k        | ~126k | 63 %      |
| qwen3.8-27b  | selector del cohost 7,8k · alertas 4,2k · hooks 2,8k · timer 1,6k · trivia 1,8k · comandos 1,5k (+ fin de stream 6k una vez) | ~20k        | ~124k | 62 %      |

Directo muy movido (×1,7 en todo): 120b ~172k (86 %), 20b ~214k y qwen ~211k (algo por encima: las cadenas se reparten lo que sobre entre los otros dos, que tendrían ~30k libres cada uno; el 120b y el resto de modelos cubren ese margen sin que haga falta llegar al final del día). Antes de este reparto el 120b llevaba todo (~60k/h → ~360k en 6 h, el doble de su cupo). Por minuto: el pico de la estimación anterior (~12k pedidos al 120b) ahora se reparte en tres modelos con 8.000/min cada uno.

## Directo del 11-11 (4 h, Shadow of the Colossus) y reparto nuevo

**Consumo real** (porcentaje del cupo diario de 200.000 tokens de cada modelo tras ~4 h de directo, con el reparto anterior y sin reservas usadas): gpt-oss-120b 8 % (~16k), qwen3.8-27b 10 % (~20k), gpt-oss-20b 8 % (~16k). Es unas cuatro veces menos que la estimación de la tabla de arriba (~17-21k tokens/hora por modelo): el directo real tuvo menos volumen de cohost y menciones de lo previsto.

**Cambios del paso 7** (11-11):

- `mention` y `provocation` pasan del 20b al grupo del 120b (120b → 20b → qwen): las respuestas del 20b repetían estructura, no pillaban los juegos de palabras y devolvían las frases del usuario.
- El cohost pide 3 candidatos `{hecho, giro, frase}` en vez de 2 (`COHOST_CANDIDATES`, `max_tokens` 450 en lugar de 220). Cada llamada del cohost sube de ~620 a ~850 tokens (estimación: tres objetos de ~60 tokens de salida y los `<hechos>` en la entrada; el prompt ya no lleva `<chat>` ni `<stream_story>`).

**Proyección (estimación, no medida)** escalando lo real del 11-11 y sumando las menciones (~16k/4 h en el 20b, incluidas sus revisiones) al 120b y un +35 % al cohost:

| Modelo       | Antes (4 h) | Después (4 h)                      | 6 h  | % de 200k (6 h) |
| ------------ | ----------- | ---------------------------------- | ---- | --------------- |
| gpt-oss-120b | ~16k (8 %)  | ~16k + ~13k menciones + ~2k = ~31k | ~47k | ~23 %           |
| gpt-oss-20b  | ~16k (8 %)  | ~3k (revisiones y selector)        | ~5k  | ~3 %            |
| qwen3.8-27b  | ~20k (10 %) | ~20k                               | ~30k | ~15 %           |

Aunque el directo fuera cuatro veces más movido que el del 11-11, el 120b (~190k) cabría justo; si se acercara al 80 % del cupo diario, `AI_CHAIN_MENTION=groq:openai/gpt-oss-20b,groq:openai/gpt-oss-120b,groq:qwen/qwen3.8-27b` devuelve las menciones al 20b sin tocar código. Si el 120b da `sin_cupo` en el cohost, bajar `COHOST_CANDIDATES` a 2. **Pendiente de medir en el próximo directo** (resumen de fin de stream del `bot.log`).

**Reinicios.** Los contadores de consumo (del día UTC y del stream) se guardan en `bot_state` con un tope de un guardado cada 30 s y se fusionan al arrancar (gana el mayor valor); un reinicio ya no los pone a cero, solo se pierden como mucho los últimos 30 s. El 16-11 un reinicio a mitad de directo dejó el resumen en 3 llamadas al 120b cuando hubo ~20, así que las cifras de esa tarde son un mínimo. El consumo diario solo se restaura si es del mismo día UTC. El log de arranque lo dice: «Arranque: reinicio con directo en curso=…, contadores del stream restaurados=N, uso diario de Groq restaurado=M».
