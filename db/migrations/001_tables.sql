-- 001_tables.sql  (docs/team/22 section 3). {{schema}} is replaced by db/migrate.mjs from a fixed allowlist.
-- Every statement is idempotent.
create schema if not exists {{schema}};

create table if not exists {{schema}}.users (
  id             uuid primary key default gen_random_uuid(),
  clerk_user_id  text unique,                       -- Phase 2; always null in Phase 1
  guest_id       uuid not null unique,
  recovery_hash  text unique,                       -- sha256 hex of the recovery code
  merged_into    uuid references {{schema}}.users(id) on delete cascade,
  rev            bigint not null default 0,         -- per-user change counter = sync cursor
  created_at     timestamptz not null default now(),
  last_seen      timestamptz not null default now(),
  check (merged_into is null or merged_into <> id)
);
create index if not exists users_last_seen_idx on {{schema}}.users (last_seen);
create index if not exists users_merged_into_idx on {{schema}}.users (merged_into);

create table if not exists {{schema}}.progress (
  user_id     uuid not null references {{schema}}.users(id) on delete cascade,
  level_id    int  not null check (level_id between 1 and 1000),
  stars       smallint not null check (stars between 1 and 3),
  best_moves  int check (best_moves is null or best_moves between 1 and 5000),
  cleared_at  timestamptz not null,
  rev         bigint not null,
  primary key (user_id, level_id)
);

-- cache of raw ledger sums. NO range checks: the ledger is pure, clamping is display only.
create table if not exists {{schema}}.wallet (
  user_id  uuid primary key references {{schema}}.users(id) on delete cascade,
  coins    bigint not null default 0,
  hints    bigint not null default 0,
  pegs     bigint not null default 0,
  rev      bigint not null default 0,
  updated_at timestamptz not null default now()
);

create table if not exists {{schema}}.wallet_ledger (
  id          bigserial primary key,
  user_id     uuid not null references {{schema}}.users(id) on delete cascade,
  key         text not null check (length(key) between 3 and 120),
  kind        text not null check (kind in
              ('start','attempt','retro','chest','gift','pity','spend','buy','use','purchase')),
  level_id    int,
  stars       smallint,
  item        text check (item is null or item ~ '^[a-z_]{2,24}$'),
  d_coins     int not null default 0,
  d_hints     int not null default 0,
  d_pegs      int not null default 0,
  device_id   uuid,
  client_at   timestamptz,                          -- informational, never used for order or amounts
  created_at  timestamptz not null default now(),   -- server time
  rev         bigint not null,
  unique (user_id, key),                            -- idempotency
  -- signs per kind: grants >= 0; spend = coins only; buy = coins out, tokens in; use = tokens out
  check (
    (kind in ('start','attempt','retro','chest','gift','pity','purchase')
        and d_coins >= 0 and d_hints >= 0 and d_pegs >= 0) or
    (kind = 'spend' and d_coins <= 0 and d_hints = 0 and d_pegs = 0) or
    (kind = 'buy'   and d_coins <  0 and d_hints >= 0 and d_pegs >= 0) or
    (kind = 'use'   and d_coins = 0  and d_hints <= 0 and d_pegs <= 0)
  ),
  check (coalesce((kind in ('spend','buy','use')) = (item is not null), false)),
  -- F1: NULL-safe (a CHECK passes on NULL, so the result is wrapped in coalesce(..., false))
  check (coalesce(
    (kind in ('attempt','retro') and level_id is not null and stars is not null and stars between 1 and 3)
    or
    (kind not in ('attempt','retro') and level_id is null and stars is null),
    false)),
  -- key shape per kind, so a free-form key cannot dodge the dedupe
  check (
    (kind = 'start'    and key = 'start') or
    (kind = 'attempt'  and key ~ '^attempt:[0-9a-f-]{36}$') or
    (kind = 'retro'    and key ~ '^retro:[0-9]{1,4}$') or
    (kind = 'chest'    and key ~ '^chest:[0-9]{1,3}$') or
    (kind = 'gift'     and key ~ '^gift:[0-9]{4}-[0-9]{2}-[0-9]{2}$') or
    (kind = 'pity'     and key ~ '^pity:[0-9]{1,4}:(rewind|peg)$') or
    (kind in ('spend','buy','use') and key ~ '^(spend|buy|use):[0-9a-f-]{36}$') or
    (kind = 'purchase' and key ~ '^purchase:(play|web):[A-Za-z0-9._-]{8,100}$')
  )
);
create index if not exists wallet_ledger_rev_idx on {{schema}}.wallet_ledger (user_id, rev);
create index if not exists wallet_ledger_level_idx on {{schema}}.wallet_ledger (user_id, level_id) where level_id is not null;

create table if not exists {{schema}}.settings (
  user_id     uuid primary key references {{schema}}.users(id) on delete cascade,
  data        jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now(),
  rev         bigint not null default 0
);

-- devices: at most 10 rows per user; apply_sync / merge_users delete the oldest by last_seen beyond 10
create table if not exists {{schema}}.devices (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references {{schema}}.users(id) on delete cascade,
  device_id   uuid not null,
  label       text check (length(label) <= 40),
  platform    text not null check (platform in ('web','android','ios')),
  first_seen  timestamptz not null default now(),
  last_seen   timestamptz not null default now(),
  unique (user_id, device_id)
);

create table if not exists {{schema}}.rate_hits (
  bucket        text not null,                      -- '<endpoint>:ip:<hmac hash>' etc.; never a raw IP
  window_start  timestamptz not null,
  hits          int not null default 0,
  primary key (bucket, window_start)
);
