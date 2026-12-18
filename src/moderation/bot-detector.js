'use strict';

/**
 * moderation/bot-detector.js — Sin criterios todavía (Fase 0).
 *
 * Se retiró la consulta a twitchbots.info (son bots de servicio legítimos y así no salen ids de usuarios a un tercero)
 * y `banUser`: el bot no actúa solo. Las señales de spam solo se registran (Fase 1, ver logs/plan-moderacion-bots.md).
 */

function checkNewUser() {}

module.exports = { checkNewUser };
