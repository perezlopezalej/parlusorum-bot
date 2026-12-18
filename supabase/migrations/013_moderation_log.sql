-- Registro de señales de moderación (30 días): ejecutar una vez en el SQL Editor de Supabase, ANTES de desplegar.
-- Solo registra: el bot no banea ni expulsa a nadie por su cuenta. Guarda ID de Twitch, nick, las señales detectadas
-- (cuenta_nueva, enlace_primer_mensaje, texto_repetido) y, como mucho, el dominio del enlace; nunca el texto del mensaje.
-- kind: 'registro' (una señal), 'aviso' (dos o más) o 'perdon' (un mod lo excluyó con !bots perdonar).
-- La caducidad (30 días) la aplica el bot cada hora (privacy/retention.js) y !fua_olvidame lo borra.
create table if not exists public.moderation_log (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  user_id     text not null,
  username    text not null,
  kind        text not null check (kind in ('registro','aviso','perdon')),
  signals     text[] not null default '{}',
  detail      text
);
create index if not exists moderation_log_created_idx on public.moderation_log (created_at);
create index if not exists moderation_log_user_idx on public.moderation_log (user_id);
alter table public.moderation_log enable row level security;  -- sin políticas (ver 001)
