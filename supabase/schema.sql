create extension if not exists pgcrypto;

-- Rituales
create table if not exists rituals (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz default now(),
  user_id        uuid references auth.users(id) on delete set null,
  title          text,
  ritual_type    text,
  intention      text,
  intention_category text,
  energy         text,
  element        text,
  duration       integer,
  intensity      text,
  anchor         text,
  ai_ritual      jsonb,
  guided_session jsonb,
  audio_url      text,
  audio_completed_at timestamptz,
  anchor_confirmed_at timestamptz,
  reflection_text text
);

alter table rituals add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table rituals add column if not exists title text;
alter table rituals add column if not exists intention_category text;
alter table rituals add column if not exists ai_ritual jsonb;
alter table rituals add column if not exists guided_session jsonb;
alter table rituals add column if not exists audio_url text;
alter table rituals add column if not exists audio_completed_at timestamptz;
alter table rituals add column if not exists anchor_confirmed_at timestamptz;
alter table rituals add column if not exists reflection_text text;

-- Favoritos del usuario
create table if not exists ritual_favorites (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  ritual_id  uuid not null references rituals(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  unique (ritual_id, user_id)
);

-- Likes del usuario
create table if not exists ritual_likes (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  ritual_id  uuid not null references rituals(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  unique (ritual_id, user_id)
);

-- Eventos de analytics
create table if not exists events (
  id         bigserial primary key,
  created_at timestamptz default now(),
  event      text not null,
  ts         timestamptz,
  props      jsonb default '{}'::jsonb
);

-- Intención del día: lo que la persona desea (input_text) y la intención
-- que escribe reframeIntention. Se puede pedir varias veces por día; todas
-- quedan en el registro.
create table if not exists daily_intentions (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz default now(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  date_key       text not null,
  input_text     text not null,
  intention_text text not null
);

alter table daily_intentions enable row level security;

drop policy if exists "Users manage their own daily intention" on daily_intentions;
create policy "Users manage their own daily intention"
  on daily_intentions for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Oráculo del día: qué carta del mazo curado (src/lib/oracle-deck.js) salió.
-- Una por persona por día.
create table if not exists daily_oracle_cards (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  date_key   text not null,
  card_id    text not null,
  unique (user_id, date_key)
);

alter table daily_oracle_cards enable row level security;

drop policy if exists "Users manage their own daily oracle card" on daily_oracle_cards;
create policy "Users manage their own daily oracle card"
  on daily_oracle_cards for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Índices básicos
create index if not exists events_event_idx on events(event);
create index if not exists events_created_at_idx on events(created_at);
create index if not exists rituals_created_at_idx on rituals(created_at);
create index if not exists rituals_user_id_idx on rituals(user_id);
create index if not exists ritual_favorites_user_id_idx on ritual_favorites(user_id);
create index if not exists ritual_favorites_ritual_id_idx on ritual_favorites(ritual_id);
create index if not exists ritual_likes_user_id_idx on ritual_likes(user_id);
create index if not exists ritual_likes_ritual_id_idx on ritual_likes(ritual_id);
create index if not exists daily_intentions_user_date_idx on daily_intentions(user_id, date_key);
create index if not exists daily_oracle_cards_user_id_idx on daily_oracle_cards(user_id);

-- ── Companion: el deseo y su seguimiento ──
-- Un deseo pedido desde el companion (por ahora, el prototipo de reloj), con lo
-- que la persona sentía, la intención en presente y el primer paso. El estado
-- lo cambia la persona: abierto → en camino → cumplido o soltado.
create table if not exists wishes (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz default now(),
  updated_at     timestamptz default now(),
  user_id        uuid not null references auth.users(id) on delete cascade,
  date_key       text not null,
  wish_text      text not null,
  intention_text text not null,
  first_step     text,
  feeling_now    text,
  feeling_future text,
  status         text not null default 'open'
                 check (status in ('open', 'in_progress', 'fulfilled', 'released')),
  closed_at      timestamptz
);

alter table wishes enable row level security;

drop policy if exists "Users manage their own wishes" on wishes;
create policy "Users manage their own wishes"
  on wishes for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Cada respuesta al "¿pudiste?": di un paso / todavía no / cambió el deseo.
-- step_text guarda el paso al que se respondió.
create table if not exists wish_checkins (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  wish_id    uuid not null references wishes(id) on delete cascade,
  date_key   text not null,
  answer     text not null check (answer in ('yes', 'notyet', 'changed')),
  step_text  text,
  note       text
);

alter table wish_checkins enable row level security;

drop policy if exists "Users manage their own wish checkins" on wish_checkins;
create policy "Users manage their own wish checkins"
  on wish_checkins for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

-- Señales de un toque que no tienen tabla propia (cómo llega el cuerpo, la
-- preferencia de recordatorio, un "No es así" sobre algo que notó el mapa).
-- value es libre; kind dice cómo leerlo.
create table if not exists user_signals (
  id         uuid primary key default gen_random_uuid(),
  created_at timestamptz default now(),
  user_id    uuid not null references auth.users(id) on delete cascade,
  date_key   text not null,
  kind       text not null,
  value      jsonb not null default '{}'::jsonb
);

alter table user_signals enable row level security;

drop policy if exists "Users manage their own signals" on user_signals;
create policy "Users manage their own signals"
  on user_signals for all
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

create index if not exists wishes_user_created_idx on wishes(user_id, created_at desc);
create index if not exists wish_checkins_wish_idx on wish_checkins(wish_id, created_at desc);
create index if not exists wish_checkins_user_idx on wish_checkins(user_id, created_at desc);
create index if not exists user_signals_user_kind_idx on user_signals(user_id, kind, created_at desc);
