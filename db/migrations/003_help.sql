-- 003_help.sql  (docs/team/24 section 5.2: Ask a friend). Applies on top of 001/002, which stay untouched.
-- Re-runnable: every CHECK on wallet_ledger is dropped and re-added under a fixed name; the tables use if not exists.

-- part 1: ledger kinds. Every existing row stays valid: the new constraints only add the three help kinds.
do $$ declare c record; begin
  for c in select conname from pg_constraint
           where conrelid = '{{schema}}.wallet_ledger'::regclass and contype = 'c'
  loop execute format('alter table {{schema}}.wallet_ledger drop constraint %I', c.conname); end loop;
end $$;

alter table {{schema}}.wallet_ledger
  add constraint wallet_ledger_key_len_chk    check (length(key) between 3 and 120),
  add constraint wallet_ledger_item_shape_chk check (item is null or item ~ '^[a-z_]{2,24}$'),
  add constraint wallet_ledger_kind_chk check (kind in
    ('start','attempt','retro','chest','gift','pity','spend','buy','use','purchase',
     'help_reward','help_voucher','help_use')),
  add constraint wallet_ledger_sign_chk check (
    (kind in ('start','attempt','retro','chest','gift','pity','purchase')
        and d_coins >= 0 and d_hints >= 0 and d_pegs >= 0) or
    (kind = 'spend' and d_coins <= 0 and d_hints = 0 and d_pegs = 0) or
    (kind = 'buy'   and d_coins <  0 and d_hints >= 0 and d_pegs >= 0) or
    (kind = 'use'   and d_coins = 0  and d_hints <= 0 and d_pegs <= 0) or
    (kind = 'help_reward' and d_coins >= 0 and d_hints = 0 and d_pegs = 0) or
    (kind in ('help_voucher','help_use') and d_coins = 0 and d_hints = 0 and d_pegs = 0)),
  add constraint wallet_ledger_item_kind_chk
    check (coalesce((kind in ('spend','buy','use')) = (item is not null), false)),
  -- F1 rule, NULL-safe: stars only on attempt/retro; level_id also on the two level-scoped help kinds
  add constraint wallet_ledger_level_stars_chk check (coalesce(
    (kind in ('attempt','retro') and level_id is not null and stars is not null and stars between 1 and 3)
    or (kind in ('help_voucher','help_use') and level_id between 1 and 1000 and stars is null)
    or (kind not in ('attempt','retro','help_voucher','help_use') and level_id is null and stars is null),
    false)),
  add constraint wallet_ledger_key_shape_chk check (
    (kind = 'start'   and key = 'start') or
    (kind = 'attempt' and key ~ '^attempt:[0-9a-f-]{36}$') or
    (kind = 'retro'   and key ~ '^retro:[0-9]{1,4}$') or
    (kind = 'chest'   and key ~ '^chest:[0-9]{1,3}$') or
    (kind = 'gift'    and key ~ '^gift:[0-9]{4}-[0-9]{2}-[0-9]{2}$') or
    (kind = 'pity'    and key ~ '^pity:[0-9]{1,4}:(rewind|peg)$') or
    (kind in ('spend','buy','use') and key ~ '^(spend|buy|use):[0-9a-f-]{36}$') or
    (kind = 'purchase' and key ~ '^purchase:(play|web):[A-Za-z0-9._-]{8,100}$') or
    (kind = 'help_reward'  and key ~ '^helped:[1-9A-HJ-NP-Za-km-z]{8}$') or
    (kind = 'help_voucher' and key ~ '^helpkey:[1-9A-HJ-NP-Za-km-z]{8}$') or
    (kind = 'help_use'     and key ~ '^helpuse:[1-9A-HJ-NP-Za-km-z]{8}$'));

-- part 2: tables
create table if not exists {{schema}}.help_requests (
  id              text primary key check (id ~ '^[1-9A-HJ-NP-Za-km-z]{8}$'),
  sender_user_id  uuid not null references {{schema}}.users(id) on delete cascade,
  helper_user_id  uuid          references {{schema}}.users(id) on delete set null,
  level_id        int  not null check (level_id between 1 and 1000),
  content_version text,
  board           jsonb not null,
  wrong_move      jsonb,
  min_moves       smallint,
  status          text not null default 'open' check (status in ('open','solved','expired','revoked')),
  day_utc         date not null,
  created_at      timestamptz not null default now(),
  expires_at      timestamptz not null,
  first_open_at   timestamptz,
  solved_at       timestamptz,
  solution        jsonb,
  paid_voucher    boolean not null default false,
  paid_coins      boolean not null default false,
  voucher_used_at timestamptz,
  sender_ip_hash  text,
  helper_ip_hash  text,
  check (expires_at > created_at)
);
create index if not exists help_requests_sender_day_idx on {{schema}}.help_requests (sender_user_id, day_utc, level_id);
create index if not exists help_requests_sender_status_idx on {{schema}}.help_requests (sender_user_id, status);
create index if not exists help_requests_expiry_idx on {{schema}}.help_requests (status, expires_at);
create index if not exists help_requests_helper_idx on {{schema}}.help_requests (helper_user_id, solved_at);

create table if not exists {{schema}}.help_daily (
  day_utc date primary key,
  created int not null default 0, opened int not null default 0, solved int not null default 0,
  rewarded int not null default 0, rejected int not null default 0
);
