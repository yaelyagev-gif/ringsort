-- 002_functions.sql  (docs/team/22 sections 3, 4.3, 4.4). Idempotent: create or replace only.
-- No coin amount is written here: every constant arrives in p_rules (built by public/economy.mjs sqlRules()).

-- ---- small helpers ----------------------------------------------------------------------------

-- Price rule: a level with no earlier row (best 0 or NULL) pays first clear, else replay per extra star.
create or replace function {{schema}}.level_price(p_best int, p_stars int, p_rules jsonb)
  returns int language sql immutable as $$
  select case
    when coalesce(p_best, 0) = 0
      then (p_rules #>> '{firstClear,base}')::int + (p_rules #>> '{firstClear,perStar}')::int * p_stars
    else (p_rules ->> 'replayPerStar')::int * greatest(0, p_stars - p_best)
  end
$$;

-- The same rule over a list of rows [{levelId, stars}] in pay order (used by tests to compare with priceLevelRows).
create or replace function {{schema}}.price_rows(p_rows jsonb, p_rules jsonb)
  returns jsonb language sql immutable as $$
  select coalesce(jsonb_agg({{schema}}.level_price(t.prev_best, t.stars, p_rules) order by t.n), '[]'::jsonb)
  from (
    select r.n, r.stars,
           coalesce(max(r.stars) over (partition by r.level_id order by r.n
                                       rows between unbounded preceding and 1 preceding), 0) as prev_best
    from (select e.n, (e.x ->> 'levelId')::int as level_id, (e.x ->> 'stars')::int as stars
          from jsonb_array_elements(p_rows) with ordinality as e(x, n)) r
  ) t
$$;

create or replace function {{schema}}.rej(p_rej jsonb, p_key text, p_reason text)
  returns jsonb language sql immutable as $$
  select p_rej || jsonb_build_array(jsonb_build_object('key', p_key, 'reason', p_reason))
$$;

-- Wallet = raw sums of the ledger (no clamp). Never written from anywhere else.
create or replace function {{schema}}.recompute_wallet(p_user uuid) returns void
  language sql as $$
  insert into {{schema}}.wallet as w (user_id, coins, hints, pegs, rev, updated_at)
  select p_user, coalesce(sum(l.d_coins), 0), coalesce(sum(l.d_hints), 0), coalesce(sum(l.d_pegs), 0),
         (select u.rev from {{schema}}.users u where u.id = p_user), now()
  from {{schema}}.wallet_ledger l where l.user_id = p_user
  on conflict (user_id) do update
    set coins = excluded.coins, hints = excluded.hints, pegs = excluded.pegs,
        rev = excluded.rev, updated_at = now()
    where (w.coins, w.hints, w.pegs) is distinct from (excluded.coins, excluded.hints, excluded.pegs)
$$;

-- One ledger insert, idempotent on (user_id, key). Returns true when a row was inserted.
-- created_at uses clock_timestamp() so rows of one batch keep their order (the merge re-prices by created_at).
create or replace function {{schema}}.ledger_insert(
  p_user uuid, p_device uuid, p_rev bigint, p_e jsonb,
  p_level int, p_stars int, p_item text, p_coins int, p_hints int, p_pegs int)
  returns boolean language plpgsql as $$
declare v_n int;
begin
  insert into {{schema}}.wallet_ledger
    (user_id, key, kind, level_id, stars, item, d_coins, d_hints, d_pegs, device_id, client_at, created_at, rev)
  values
    (p_user, p_e ->> 'key', p_e ->> 'kind', p_level, p_stars, p_item, p_coins, p_hints, p_pegs, p_device,
     nullif(p_e ->> 'clientAt', '')::timestamptz, clock_timestamp(), p_rev)
  on conflict (user_id, key) do nothing;
  get diagnostics v_n = row_count;
  return v_n > 0;
end
$$;

-- Does the batch or the stored progress cover this level with at least these stars?
create or replace function {{schema}}.level_covered(p_user uuid, p_batch jsonb, p_level int, p_stars int)
  returns boolean language sql stable as $$
  select greatest(
    coalesce((select p.stars from {{schema}}.progress p where p.user_id = p_user and p.level_id = p_level), 0),
    coalesce((select max((e ->> 'stars')::int)
              from jsonb_array_elements(coalesce(p_batch -> 'progress', '[]'::jsonb)) e
              where (e ->> 'levelId')::int = p_level), 0)
  ) >= p_stars
$$;

-- ---- pull ---------------------------------------------------------------------------------------

-- Rows of one user with rev > p_cursor. About p_limit rows (progress + ledger) per page; the page always
-- ends at a rev boundary (all rows of one apply/merge share a rev), so the returned rev is a safe cursor.
create or replace function {{schema}}.pull_sync(p_user uuid, p_cursor bigint, p_limit int default 500)
  returns jsonb language plpgsql as $$
declare
  v_user_rev bigint; v_cut bigint; v_has boolean; v_rev bigint;
  v_prog jsonb; v_led jsonb; v_set jsonb; v_wallet jsonb;
begin
  select u.rev into v_user_rev from {{schema}}.users u where u.id = p_user;
  select max(r.rev) into v_cut from (
    select a.rev from (
      select p.rev from {{schema}}.progress p where p.user_id = p_user and p.rev > p_cursor
      union all
      select l.rev from {{schema}}.wallet_ledger l where l.user_id = p_user and l.rev > p_cursor
    ) a order by a.rev limit p_limit
  ) r;
  v_cut := coalesce(v_cut, p_cursor);
  v_has := exists (select 1 from {{schema}}.progress p where p.user_id = p_user and p.rev > v_cut)
        or exists (select 1 from {{schema}}.wallet_ledger l where l.user_id = p_user and l.rev > v_cut);
  v_rev := case when v_has then v_cut else v_user_rev end;

  select coalesce(jsonb_agg(jsonb_build_object('levelId', p.level_id, 'stars', p.stars, 'bestMoves', p.best_moves,
                                               'clearedAt', p.cleared_at, 'rev', p.rev) order by p.rev, p.level_id), '[]'::jsonb)
    into v_prog from {{schema}}.progress p where p.user_id = p_user and p.rev > p_cursor and p.rev <= v_cut;
  select coalesce(jsonb_agg(jsonb_build_object('key', l.key, 'kind', l.kind, 'levelId', l.level_id, 'stars', l.stars,
                                               'item', l.item, 'dCoins', l.d_coins, 'dHints', l.d_hints, 'dPegs', l.d_pegs,
                                               'createdAt', l.created_at, 'rev', l.rev) order by l.rev, l.id), '[]'::jsonb)
    into v_led from {{schema}}.wallet_ledger l where l.user_id = p_user and l.rev > p_cursor and l.rev <= v_cut;
  select jsonb_build_object('data', s.data, 'updatedAt', s.updated_at, 'rev', s.rev)
    into v_set from {{schema}}.settings s where s.user_id = p_user and s.rev > p_cursor;
  select jsonb_build_object('coins', w.coins, 'hints', w.hints, 'pegs', w.pegs)
    into v_wallet from {{schema}}.wallet w where w.user_id = p_user;

  return jsonb_build_object(
    'userId', p_user, 'rev', coalesce(v_rev, 0), 'hasMore', v_has,
    'wallet', coalesce(v_wallet, jsonb_build_object('coins', 0, 'hints', 0, 'pegs', 0)),   -- RAW sums; the API clamps for display
    'progress', v_prog, 'ledger', v_led, 'settings', v_set);
end
$$;

-- ---- apply_sync (4.3): one call = one transaction ----------------------------------------------

create or replace function {{schema}}.apply_sync(p_user uuid, p_device uuid, p_batch jsonb, p_rules jsonb)
  returns jsonb language plpgsql as $$
declare
  v_rev bigint; v_new bigint; v_merged uuid;
  v_changed boolean := false;
  v_applied int := 0; v_dup int := 0; v_n int;
  v_rej jsonb := '[]'::jsonb;
  e jsonb; n_ bigint;
  v_kind text; v_key text; v_level int; v_stars int; v_item text; v_def jsonb; v_token text;
  v_best int; v_c int; v_h int; v_p int;
  v_bc bigint; v_bh bigint; v_bp bigint;
  v_lpc int := (p_rules ->> 'levelsPerChapter')::int;
  v_chapter int; v_date date; v_k int; v_day int; v_suffix text;
  v_moves int; v_cleared timestamptz; v_set_at timestamptz;
begin
  -- 1. lock the user row
  select u.rev, u.merged_into into v_rev, v_merged from {{schema}}.users u where u.id = p_user for update;
  if not found then raise exception 'unknown_user'; end if;
  if v_merged is not null then raise exception 'user_merged'; end if;
  v_new := v_rev + 1;

  -- unknown kinds (including 'purchase', which /api/sync never accepts) are rejected up front
  for e in select x from jsonb_array_elements(coalesce(p_batch -> 'ledger', '[]'::jsonb)) as t(x)
           where coalesce(x ->> 'kind', '') not in ('attempt','start','chest','gift','pity','retro','buy','use','spend') loop
    v_rej := {{schema}}.rej(v_rej, coalesce(e ->> 'key', ''), 'invalid');
  end loop;

  -- 2. attempt rows, priced by the price rule, in batch order
  for e in select x from jsonb_array_elements(coalesce(p_batch -> 'ledger', '[]'::jsonb)) with ordinality as t(x, n)
           where x ->> 'kind' = 'attempt' order by n loop
    v_key := e ->> 'key'; v_level := (e ->> 'levelId')::int; v_stars := (e ->> 'stars')::int;
    if v_key is null or v_key !~ '^attempt:[0-9a-f-]{36}$' or v_level is null or v_level not between 1 and 1000
       or v_stars is null or v_stars not between 1 and 3 then
      v_rej := {{schema}}.rej(v_rej, coalesce(v_key, ''), 'invalid'); continue;
    end if;
    if exists (select 1 from {{schema}}.wallet_ledger l where l.user_id = p_user and l.key = v_key) then
      v_dup := v_dup + 1; continue;
    end if;
    if not {{schema}}.level_covered(p_user, p_batch, v_level, v_stars) then
      v_rej := {{schema}}.rej(v_rej, v_key, 'no_progress'); continue;
    end if;
    select coalesce(max(l.stars), 0) into v_best from {{schema}}.wallet_ledger l
      where l.user_id = p_user and l.level_id = v_level and l.kind in ('attempt', 'retro');
    if {{schema}}.ledger_insert(p_user, p_device, v_new, e, v_level, v_stars, null,
                                {{schema}}.level_price(v_best, v_stars, p_rules), 0, 0) then
      v_applied := v_applied + 1; v_changed := true;
    else v_dup := v_dup + 1; end if;
  end loop;

  -- 3. progress upsert (stars never go down, best_moves/cleared_at keep the better/earlier value, NULL-safe)
  for e in select x from jsonb_array_elements(coalesce(p_batch -> 'progress', '[]'::jsonb)) with ordinality as t(x, n) order by n loop
    v_level := (e ->> 'levelId')::int; v_stars := (e ->> 'stars')::int; v_moves := (e ->> 'bestMoves')::int;
    v_cleared := least(coalesce((e ->> 'clearedAt')::timestamptz, now()), now());
    if v_level is null or v_level not between 1 and 1000 or v_stars is null or v_stars not between 1 and 3
       or (v_moves is not null and v_moves not between 1 and 5000) then
      v_rej := {{schema}}.rej(v_rej, 'progress:' || coalesce(v_level::text, ''), 'invalid'); continue;
    end if;
    insert into {{schema}}.progress as p (user_id, level_id, stars, best_moves, cleared_at, rev)
    values (p_user, v_level, v_stars, v_moves, v_cleared, v_new)
    on conflict (user_id, level_id) do update set
      stars      = greatest(coalesce(p.stars, 0), coalesce(excluded.stars, 0)),
      best_moves = least(coalesce(p.best_moves, excluded.best_moves), coalesce(excluded.best_moves, p.best_moves)),
      cleared_at = least(coalesce(p.cleared_at, excluded.cleared_at), coalesce(excluded.cleared_at, p.cleared_at)),
      rev        = v_new
    where (p.stars, p.best_moves, p.cleared_at) is distinct from (
      greatest(coalesce(p.stars, 0), coalesce(excluded.stars, 0)),
      least(coalesce(p.best_moves, excluded.best_moves), coalesce(excluded.best_moves, p.best_moves)),
      least(coalesce(p.cleared_at, excluded.cleared_at), coalesce(excluded.cleared_at, p.cleared_at)));
    get diagnostics v_n = row_count;
    if v_n > 0 then v_changed := true; end if;
  end loop;

  -- 4. start, chest, gift, pity rows, priced by the server (batch order)
  for e in select x from jsonb_array_elements(coalesce(p_batch -> 'ledger', '[]'::jsonb)) with ordinality as t(x, n)
           where x ->> 'kind' in ('start','chest','gift','pity') order by n loop
    v_kind := e ->> 'kind'; v_key := coalesce(e ->> 'key', '');
    v_c := 0; v_h := 0; v_p := 0;
    if v_kind = 'start' then
      if v_key <> 'start' then v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue; end if;
      v_c := (p_rules ->> 'start')::int;
    elsif v_kind = 'chest' then
      if v_key !~ '^chest:[0-9]{1,3}$' then v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue; end if;
      v_chapter := substring(v_key from 7)::int;
      if v_chapter < 1 or (select count(*) from {{schema}}.progress p
            where p.user_id = p_user and p.level_id between (v_chapter - 1) * v_lpc + 1 and v_chapter * v_lpc) < v_lpc then
        v_rej := {{schema}}.rej(v_rej, v_key, 'no_progress'); continue;
      end if;
      v_c := (p_rules #>> '{chest,base}')::int + (p_rules #>> '{chest,perChapter}')::int * v_chapter;
      v_h := (p_rules #>> '{chest,hints}')::int;
    elsif v_kind = 'gift' then
      if v_key !~ '^gift:[0-9]{4}-[0-9]{2}-[0-9]{2}$' then v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue; end if;
      begin
        v_date := substring(v_key from 6)::date;
      exception when others then
        v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue;
      end;
      if abs(v_date - (now() at time zone 'utc')::date) > 1 then
        v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue;
      end if;
      v_k := 0;   -- streak = consecutive earlier gift keys ending the day before
      while exists (select 1 from {{schema}}.wallet_ledger l
                    where l.user_id = p_user and l.key = 'gift:' || (v_date - (v_k + 1))::text) loop
        v_k := v_k + 1;
      end loop;
      v_day := (v_k % 7) + 1;
      v_c := (p_rules -> 'gift' ->> (v_day - 1))::int;
    else  -- pity
      if v_key !~ '^pity:[0-9]{1,4}:(rewind|peg)$' then v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue; end if;
      v_suffix := split_part(v_key, ':', 3);
      v_p := coalesce((p_rules -> 'pity' ->> v_suffix)::int, 0);
    end if;
    if exists (select 1 from {{schema}}.wallet_ledger l where l.user_id = p_user and l.key = v_key) then
      v_dup := v_dup + 1; continue;
    end if;
    if {{schema}}.ledger_insert(p_user, p_device, v_new, e, null, null, null, v_c, v_h, v_p) then
      v_applied := v_applied + 1; v_changed := true;
    else v_dup := v_dup + 1; end if;
  end loop;

  -- 5. retro rows last, so a level that also has an attempt pays only the difference
  for e in select x from jsonb_array_elements(coalesce(p_batch -> 'ledger', '[]'::jsonb)) with ordinality as t(x, n)
           where x ->> 'kind' = 'retro' order by n loop
    v_key := coalesce(e ->> 'key', ''); v_level := (e ->> 'levelId')::int; v_stars := (e ->> 'stars')::int;
    if v_key !~ '^retro:[0-9]{1,4}$' or v_level is null or v_level not between 1 and 1000
       or v_key <> 'retro:' || v_level or v_stars is null or v_stars not between 1 and 3 then
      v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue;
    end if;
    if exists (select 1 from {{schema}}.wallet_ledger l where l.user_id = p_user and l.key = v_key) then
      v_dup := v_dup + 1; continue;
    end if;
    if not {{schema}}.level_covered(p_user, p_batch, v_level, v_stars) then
      v_rej := {{schema}}.rej(v_rej, v_key, 'no_progress'); continue;
    end if;
    select coalesce(max(l.stars), 0) into v_best from {{schema}}.wallet_ledger l
      where l.user_id = p_user and l.level_id = v_level and l.kind in ('attempt', 'retro');
    if {{schema}}.ledger_insert(p_user, p_device, v_new, e, v_level, v_stars, null,
                                {{schema}}.level_price(v_best, v_stars, p_rules), 0, 0) then
      v_applied := v_applied + 1; v_changed := true;
    else v_dup := v_dup + 1; end if;
  end loop;

  -- 6. buy / use / spend last, in client order, each only if no raw balance goes below 0
  for e in select x from jsonb_array_elements(coalesce(p_batch -> 'ledger', '[]'::jsonb)) with ordinality as t(x, n)
           where x ->> 'kind' in ('buy','use','spend') order by n loop
    v_kind := e ->> 'kind'; v_key := coalesce(e ->> 'key', ''); v_item := e ->> 'item';
    if v_key !~ ('^' || v_kind || ':[0-9a-f-]{36}$') then v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue; end if;
    v_def := case when v_item is null then null else p_rules -> 'items' -> v_item end;
    if v_def is null or v_item !~ '^[a-z_]{2,24}$' then v_rej := {{schema}}.rej(v_rej, v_key, 'unknown_item'); continue; end if;
    v_token := v_def ->> 'token';
    v_c := 0; v_h := 0; v_p := 0;
    if v_kind = 'spend' then
      v_c := -(v_def ->> 'price')::int;
    elsif v_token is null then   -- buy/use need a wallet token
      v_rej := {{schema}}.rej(v_rej, v_key, 'invalid'); continue;
    elsif v_kind = 'buy' then
      v_c := -(v_def ->> 'price')::int;
      if v_token = 'hints' then v_h := 1; else v_p := 1; end if;
    else  -- use
      if v_token = 'hints' then v_h := -1; else v_p := -1; end if;
    end if;
    if exists (select 1 from {{schema}}.wallet_ledger l where l.user_id = p_user and l.key = v_key) then
      v_dup := v_dup + 1; continue;
    end if;
    select coalesce(sum(l.d_coins), 0), coalesce(sum(l.d_hints), 0), coalesce(sum(l.d_pegs), 0)
      into v_bc, v_bh, v_bp from {{schema}}.wallet_ledger l where l.user_id = p_user;
    if v_bc + v_c < 0 or v_bh + v_h < 0 or v_bp + v_p < 0 then
      v_rej := {{schema}}.rej(v_rej, v_key, 'insufficient'); continue;
    end if;
    if {{schema}}.ledger_insert(p_user, p_device, v_new, e, null, null, v_item, v_c, v_h, v_p) then
      v_applied := v_applied + 1; v_changed := true;
    else v_dup := v_dup + 1; end if;
  end loop;

  -- 8. settings: incoming wins only when newer (server-clamped), or when the stored row is still empty
  if jsonb_typeof(p_batch -> 'settings') = 'object' and jsonb_typeof(p_batch #> '{settings,data}') = 'object' then
    v_set_at := least(coalesce((p_batch #>> '{settings,updatedAt}')::timestamptz, now()), now());
    insert into {{schema}}.settings as s (user_id, data, updated_at, rev)
    values (p_user, p_batch #> '{settings,data}', v_set_at, v_new)
    on conflict (user_id) do update set data = excluded.data, updated_at = excluded.updated_at, rev = v_new
    where excluded.updated_at > s.updated_at or s.data = '{}'::jsonb;
    get diagnostics v_n = row_count;
    if v_n > 0 then v_changed := true; end if;
  end if;

  -- devices: upsert, keep the 10 most recent
  if p_device is not null then
    insert into {{schema}}.devices as d (user_id, device_id, label, platform)
    values (p_user, p_device, left(p_batch ->> 'label', 40), coalesce(nullif(p_batch ->> 'platform', ''), 'web'))
    on conflict (user_id, device_id) do update set last_seen = now();
    delete from {{schema}}.devices where id in (
      select d2.id from {{schema}}.devices d2 where d2.user_id = p_user
      order by d2.last_seen desc, d2.first_seen desc, d2.id offset 10);
  end if;

  update {{schema}}.users u set last_seen = now(), rev = case when v_changed then v_new else u.rev end where u.id = p_user;
  perform {{schema}}.recompute_wallet(p_user);   -- 7. raw sums

  -- 9./10. pull rows after the cursor (paged) plus the outcome
  return {{schema}}.pull_sync(p_user, coalesce((p_batch ->> 'cursor')::bigint, 0), 500)
      || jsonb_build_object('applied', v_applied, 'duplicates', v_dup, 'rejected', v_rej);
end
$$;

-- ---- merge_users (4.4): one transaction ---------------------------------------------------------

create or replace function {{schema}}.merge_users(p_from uuid, p_into uuid, p_rules jsonb)
  returns jsonb language plpgsql as $$
declare
  v_from uuid := p_from; v_into uuid := p_into; v_next uuid; v_new bigint; v_guard int := 0;
begin
  -- follow merged_into to the final rows (chains stay one hop)
  loop
    select u.merged_into into v_next from {{schema}}.users u where u.id = v_into;
    exit when v_next is null; v_into := v_next; v_guard := v_guard + 1;
    if v_guard > 50 then raise exception 'merge_chain_too_long'; end if;
  end loop;
  loop
    select u.merged_into into v_next from {{schema}}.users u where u.id = v_from;
    exit when v_next is null; v_from := v_next; v_guard := v_guard + 1;
    if v_guard > 100 then raise exception 'merge_chain_too_long'; end if;
  end loop;
  if (select count(*) from {{schema}}.users u where u.id in (v_from, v_into)) < (case when v_from = v_into then 1 else 2 end) then
    raise exception 'unknown_user';
  end if;
  if v_from = v_into then   -- already merged (or the same row): nothing to do
    return jsonb_build_object('merged', false, 'into', v_into, 'resetCursor', true);
  end if;

  -- lock both rows in id order, then re-check that neither was merged meanwhile
  perform 1 from {{schema}}.users u where u.id in (v_from, v_into) order by u.id for update;
  if exists (select 1 from {{schema}}.users u where u.id in (v_from, v_into) and u.merged_into is not null) then
    raise exception 'merge_retry';
  end if;
  select u.rev + 1 into v_new from {{schema}}.users u where u.id = v_into;

  -- recovery_hash is cleared first so the unique index cannot clash
  update {{schema}}.users set recovery_hash = null where id = v_from;

  -- a forged request: same key, different kind. Abort, nothing changes.
  if exists (select 1 from {{schema}}.wallet_ledger a join {{schema}}.wallet_ledger b on a.key = b.key
             where a.user_id = v_from and b.user_id = v_into and a.kind <> b.kind) then
    raise exception 'merge_kind_clash';
  end if;

  -- progress: union, max stars, min best_moves / cleared_at (NULL-safe)
  insert into {{schema}}.progress as p (user_id, level_id, stars, best_moves, cleared_at, rev)
  select v_into, f.level_id, f.stars, f.best_moves, f.cleared_at, v_new
  from {{schema}}.progress f where f.user_id = v_from
  on conflict (user_id, level_id) do update set
    stars      = greatest(coalesce(p.stars, 0), coalesce(excluded.stars, 0)),
    best_moves = least(coalesce(p.best_moves, excluded.best_moves), coalesce(excluded.best_moves, p.best_moves)),
    cleared_at = least(coalesce(p.cleared_at, excluded.cleared_at), coalesce(excluded.cleared_at, p.cleared_at)),
    rev        = v_new
  where (p.stars, p.best_moves, p.cleared_at) is distinct from (
    greatest(coalesce(p.stars, 0), coalesce(excluded.stars, 0)),
    least(coalesce(p.best_moves, excluded.best_moves), coalesce(excluded.best_moves, p.best_moves)),
    least(coalesce(p.cleared_at, excluded.cleared_at), coalesce(excluded.cleared_at, p.cleared_at)));
  delete from {{schema}}.progress where user_id = v_from;

  -- ledger key clashes (B2): one row per key
  update {{schema}}.wallet_ledger i
     set d_coins = greatest(i.d_coins, f.d_coins), d_hints = greatest(i.d_hints, f.d_hints),
         d_pegs = greatest(i.d_pegs, f.d_pegs), rev = v_new
    from {{schema}}.wallet_ledger f
   where f.user_id = v_from and i.user_id = v_into and f.key = i.key
     and i.kind in ('start', 'chest', 'gift', 'pity')
     and (i.d_coins, i.d_hints, i.d_pegs) is distinct from
         (greatest(i.d_coins, f.d_coins), greatest(i.d_hints, f.d_hints), greatest(i.d_pegs, f.d_pegs));
  update {{schema}}.wallet_ledger i      -- retro: the higher stars win, a tie keeps the earlier created_at
     set stars = f.stars, created_at = f.created_at, rev = v_new
    from {{schema}}.wallet_ledger f
   where f.user_id = v_from and i.user_id = v_into and f.key = i.key and i.kind = 'retro'
     and (f.stars > i.stars or (f.stars = i.stars and f.created_at < i.created_at));
  -- attempt / spend / buy / use / purchase clashes keep the row already in `into`.
  -- everything without a clash moves over; the rest of `from` goes away
  update {{schema}}.wallet_ledger f set user_id = v_into, rev = v_new
   where f.user_id = v_from
     and not exists (select 1 from {{schema}}.wallet_ledger i where i.user_id = v_into and i.key = f.key);
  delete from {{schema}}.wallet_ledger where user_id = v_from;

  -- re-price every level row of `into` by (created_at, attempt before retro, key)
  with ordered as (
    select l.id, l.stars,
           coalesce(max(l.stars) over (partition by l.level_id
                                       order by l.created_at, case l.kind when 'attempt' then 0 else 1 end, l.key
                                       rows between unbounded preceding and 1 preceding), 0) as prev_best
    from {{schema}}.wallet_ledger l where l.user_id = v_into and l.kind in ('attempt', 'retro'))
  update {{schema}}.wallet_ledger l
     set d_coins = {{schema}}.level_price(o.prev_best, o.stars, p_rules), rev = v_new
    from ordered o
   where l.id = o.id and l.d_coins is distinct from {{schema}}.level_price(o.prev_best, o.stars, p_rules);

  -- settings: `into` wins; `from`'s are used only if `into` has none
  update {{schema}}.settings s set data = f.data, updated_at = f.updated_at, rev = v_new
    from {{schema}}.settings f
   where s.user_id = v_into and f.user_id = v_from and s.data = '{}'::jsonb and f.data <> '{}'::jsonb;
  insert into {{schema}}.settings (user_id, data, updated_at, rev)
  select v_into, f.data, f.updated_at, v_new from {{schema}}.settings f
   where f.user_id = v_from and f.data <> '{}'::jsonb
     and not exists (select 1 from {{schema}}.settings s where s.user_id = v_into);
  delete from {{schema}}.settings where user_id = v_from;

  -- devices: union, same device_id keeps the latest last_seen, then trim to 10
  insert into {{schema}}.devices as d (user_id, device_id, label, platform, first_seen, last_seen)
  select v_into, f.device_id, f.label, f.platform, f.first_seen, f.last_seen
    from {{schema}}.devices f where f.user_id = v_from
  on conflict (user_id, device_id) do update
    set last_seen = greatest(d.last_seen, excluded.last_seen), first_seen = least(d.first_seen, excluded.first_seen);
  delete from {{schema}}.devices where user_id = v_from;
  delete from {{schema}}.devices where id in (
    select d2.id from {{schema}}.devices d2 where d2.user_id = v_into
    order by d2.last_seen desc, d2.first_seen desc, d2.id offset 10);

  -- row link: everything that pointed at `from` now points at `into`
  update {{schema}}.users set merged_into = v_into where merged_into = v_from;
  update {{schema}}.users set merged_into = v_into, recovery_hash = null where id = v_from;
  update {{schema}}.users set rev = v_new where id = v_into;
  perform {{schema}}.recompute_wallet(v_into);
  perform {{schema}}.recompute_wallet(v_from);

  return jsonb_build_object('merged', true, 'into', v_into, 'rev', v_new, 'resetCursor', true);
end
$$;
