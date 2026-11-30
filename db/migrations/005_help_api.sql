-- 005_help_api.sql  (docs/team/24 section 5.3: AF-3, AF-4, AF-5). create or replace only, so it re-runs cleanly.
-- 001-004 stay untouched. No coin amount is written here: every constant arrives in p_rules (help block of economy.mjs).
-- Functions never raise for business rules: they return {"ok":false,"error":"<code>"}.
-- Lock order everywhere: users row(s) first (ids ascending), then the help_requests row. apply_sync already holds the user lock
-- when it calls help_use, so help_solve must not take the request lock first (that would deadlock).

-- ---- help_create -------------------------------------------------------------------------------
create or replace function {{schema}}.help_create(
  p_user uuid, p_id text, p_level int, p_board jsonb, p_wrong jsonb, p_min_moves int,
  p_content_version text, p_ip_hash text, p_rules jsonb)
  returns jsonb language plpgsql as $$
declare
  v_user uuid; v_day date := (now() at time zone 'utc')::date; v_n int; v_exp timestamptz;
  v_h jsonb := p_rules -> 'help';
begin
  select coalesce(u.merged_into, u.id) into v_user from {{schema}}.users u where u.id = p_user;
  if v_user is null then return jsonb_build_object('ok', false, 'error', 'unknown_user'); end if;
  -- serialises every create of one user, so the caps below hold under parallel calls
  perform 1 from {{schema}}.users u where u.id = v_user for update;

  update {{schema}}.help_requests set status = 'expired'
   where sender_user_id = v_user and status = 'open' and expires_at < now();

  if p_level < (v_h ->> 'minLevel')::int then return jsonb_build_object('ok', false, 'error', 'level_too_early'); end if;
  if not exists (select 1 from {{schema}}.progress pr where pr.user_id = v_user and pr.level_id >= p_level - 1) then
    return jsonb_build_object('ok', false, 'error', 'level_not_reached');
  end if;

  select count(*) into v_n from {{schema}}.help_requests r
   where r.sender_user_id = v_user and r.day_utc = v_day and r.level_id = p_level;
  if v_n >= (v_h ->> 'perLevelPerDay')::int then return jsonb_build_object('ok', false, 'error', 'help_level_limit'); end if;
  select count(*) into v_n from {{schema}}.help_requests r where r.sender_user_id = v_user and r.day_utc = v_day;
  if v_n >= (v_h ->> 'perDay')::int then return jsonb_build_object('ok', false, 'error', 'help_day_limit'); end if;
  select count(*) into v_n from {{schema}}.help_requests r where r.sender_user_id = v_user and r.status = 'open';
  if v_n >= (v_h ->> 'maxOpen')::int then return jsonb_build_object('ok', false, 'error', 'help_open_limit'); end if;

  v_exp := now() + make_interval(days => (v_h ->> 'expiryDays')::int);
  insert into {{schema}}.help_requests
    (id, sender_user_id, level_id, content_version, board, wrong_move, min_moves, day_utc, expires_at, sender_ip_hash)
  values (p_id, v_user, p_level, p_content_version, p_board, p_wrong, p_min_moves, v_day, v_exp, p_ip_hash)
  on conflict (id) do nothing;
  get diagnostics v_n = row_count;
  if v_n = 0 then return jsonb_build_object('ok', false, 'error', 'id_collision'); end if;

  insert into {{schema}}.help_daily (day_utc, created) values (v_day, 1)
  on conflict (day_utc) do update set created = {{schema}}.help_daily.created + 1;
  return jsonb_build_object('ok', true, 'id', p_id, 'expiresAt', v_exp);
end
$$;

-- ---- help_open: read the stored board, count the first open --------------------------------------
-- Unknown, expired and already-solved ids all answer the same help_gone, so ids cannot be probed.
create or replace function {{schema}}.help_open(p_id text)
  returns jsonb language plpgsql as $$
declare r {{schema}}.help_requests%rowtype; v_day date := (now() at time zone 'utc')::date;
begin
  select * into r from {{schema}}.help_requests where id = p_id;
  if not found or r.status <> 'open' or r.expires_at <= now() then
    return jsonb_build_object('ok', false, 'error', 'help_gone');
  end if;
  if r.first_open_at is null then
    update {{schema}}.help_requests set first_open_at = now() where id = p_id and first_open_at is null;
    insert into {{schema}}.help_daily (day_utc, opened) values (v_day, 1)
    on conflict (day_utc) do update set opened = {{schema}}.help_daily.opened + 1;
  end if;
  return jsonb_build_object('ok', true, 'id', r.id, 'level', r.level_id, 'board', r.board, 'wrong', r.wrong_move,
                            'contentVersion', r.content_version, 'expiresAt', r.expires_at);
end
$$;

-- ---- help_solve --------------------------------------------------------------------------------
-- JavaScript has replayed p_solution on p_board with rules.mjs; here the board is compared with the stored one.
create or replace function {{schema}}.help_solve(
  p_user uuid, p_id text, p_board jsonb, p_solution jsonb, p_ip_hash text, p_rules jsonb)
  returns jsonb language plpgsql as $$
declare
  v_helper uuid; v_sender uuid; r {{schema}}.help_requests%rowtype; v_h jsonb := p_rules -> 'help';
  v_day date := (now() at time zone 'utc')::date;
  v_voucher boolean; v_coins boolean; v_rewards boolean := coalesce((p_rules ->> 'helpRewardsEnabled')::boolean, false);
  v_n int; v_rev bigint; v_hrev bigint; v_amount int := (v_h ->> 'helperCoins')::int; v_wrote boolean;
begin
  select coalesce(u.merged_into, u.id) into v_helper from {{schema}}.users u where u.id = p_user;
  if v_helper is null then return jsonb_build_object('ok', false, 'error', 'help_gone'); end if;

  select coalesce(u.merged_into, u.id) into v_sender
    from {{schema}}.help_requests q join {{schema}}.users u on u.id = q.sender_user_id where q.id = p_id;
  if v_sender is null then return jsonb_build_object('ok', false, 'error', 'help_gone'); end if;
  if v_sender = v_helper then return jsonb_build_object('ok', false, 'error', 'self_help'); end if;

  -- both users, ascending ids, before the request row (see the lock order note above)
  perform 1 from {{schema}}.users u where u.id in (v_helper, v_sender) order by u.id for update;

  select * into r from {{schema}}.help_requests where id = p_id for update;
  if not found or r.sender_user_id <> v_sender then return jsonb_build_object('ok', false, 'error', 'help_gone'); end if;
  if r.status = 'solved' then
    if r.helper_user_id = v_helper then   -- idempotent: the stored result
      return jsonb_build_object('ok', true, 'solved', true, 'helperCoins', case when r.paid_coins then v_amount else 0 end,
        'capped', r.paid_voucher and not r.paid_coins, 'rev', (select u.rev from {{schema}}.users u where u.id = v_helper));
    end if;
    return jsonb_build_object('ok', false, 'error', 'help_gone');
  end if;
  if r.status <> 'open' or r.expires_at <= now() then return jsonb_build_object('ok', false, 'error', 'help_gone'); end if;
  if r.board <> p_board then return jsonb_build_object('ok', false, 'error', 'board_mismatch'); end if;

  update {{schema}}.help_requests
     set status = 'solved', helper_user_id = v_helper, solved_at = now(), solution = p_solution, helper_ip_hash = p_ip_hash
   where id = p_id;

  v_voucher := v_rewards
    and (r.min_moves is null or r.min_moves >= (v_h ->> 'minSolutionMoves')::int)
    and r.first_open_at is not null
    and now() - r.first_open_at >= jsonb_array_length(p_solution) * (v_h ->> 'minMsPerMove')::int * interval '1 millisecond'
    and not (r.sender_ip_hash is not null and p_ip_hash is not null and r.sender_ip_hash = p_ip_hash);
  v_coins := v_voucher
    and (select count(*) from {{schema}}.help_requests q
          where q.helper_user_id = v_helper and q.paid_coins and (q.solved_at at time zone 'utc')::date = v_day)
        < (v_h ->> 'helperPerDay')::int
    and (select count(*) from {{schema}}.help_requests q
          where q.helper_user_id = v_helper and q.sender_user_id = v_sender and q.paid_coins
            and (q.solved_at at time zone 'utc')::date = v_day) < (v_h ->> 'helperPerSenderPerDay')::int;

  -- one rev bump per user that receives a row, and the row carries that rev (so an older cursor pulls it)
  if v_coins then
    update {{schema}}.users set rev = rev + 1 where id = v_helper returning rev into v_hrev;
    perform {{schema}}.ledger_insert(v_helper, null, v_hrev, jsonb_build_object('key', 'helped:' || p_id, 'kind', 'help_reward'),
                                     null, null, null, v_amount, 0, 0);
    perform {{schema}}.recompute_wallet(v_helper);
  end if;
  if v_voucher then
    update {{schema}}.users set rev = rev + 1 where id = v_sender returning rev into v_rev;
    perform {{schema}}.ledger_insert(v_sender, null, v_rev, jsonb_build_object('key', 'helpkey:' || p_id, 'kind', 'help_voucher'),
                                     r.level_id, null, null, 0, 0, 0);
    perform {{schema}}.recompute_wallet(v_sender);
  end if;

  update {{schema}}.help_requests set paid_voucher = v_voucher, paid_coins = v_coins where id = p_id;
  v_wrote := v_voucher or v_coins;
  insert into {{schema}}.help_daily (day_utc, solved, rewarded, rejected)
  values (v_day, 1, case when v_wrote then 1 else 0 end, case when v_rewards and not v_coins then 1 else 0 end)
  on conflict (day_utc) do update set solved = {{schema}}.help_daily.solved + 1,
    rewarded = {{schema}}.help_daily.rewarded + excluded.rewarded, rejected = {{schema}}.help_daily.rejected + excluded.rejected;

  return jsonb_build_object('ok', true, 'solved', true, 'helperCoins', case when v_coins then v_amount else 0 end,
    'capped', v_voucher and not v_coins, 'rev', (select u.rev from {{schema}}.users u where u.id = v_helper));
end
$$;

-- ---- help_use: replaces the stub of 004 (same signature), called from apply_sync step 6b ---------
-- Runs inside apply_sync's transaction, which already holds the user row lock.
create or replace function {{schema}}.help_use(p_user uuid, p_device uuid, p_rev bigint, p_e jsonb)
  returns jsonb language plpgsql as $$
declare
  v_id text := substr(p_e ->> 'key', 9);           -- 'helpuse:' is 8 characters
  v_level int := (p_e ->> 'levelId')::int;
  r {{schema}}.help_requests%rowtype; v_vlevel int; v_used boolean;
begin
  v_used := exists (select 1 from {{schema}}.wallet_ledger l where l.user_id = p_user and l.key = 'helpuse:' || v_id);
  select * into r from {{schema}}.help_requests q where q.id = v_id and q.sender_user_id = p_user for update;
  if found then
    if r.status <> 'solved' or not r.paid_voucher then return jsonb_build_object('ok', false, 'error', 'no_voucher'); end if;
    if r.level_id <> v_level then return jsonb_build_object('ok', false, 'error', 'help_level_mismatch'); end if;
    if r.voucher_used_at is not null then
      return jsonb_build_object('ok', false, 'error', case when v_used then 'duplicate' else 'voucher_used' end);
    end if;
    update {{schema}}.help_requests set voucher_used_at = now() where id = v_id and voucher_used_at is null;
  else
    -- the request row was cleaned: the voucher row in the ledger is the proof
    select l.level_id into v_vlevel from {{schema}}.wallet_ledger l
     where l.user_id = p_user and l.key = 'helpkey:' || v_id and l.kind = 'help_voucher';
    if not found then return jsonb_build_object('ok', false, 'error', 'no_voucher'); end if;
    if v_vlevel <> v_level then return jsonb_build_object('ok', false, 'error', 'help_level_mismatch'); end if;
    if v_used then return jsonb_build_object('ok', false, 'error', 'duplicate'); end if;
  end if;
  if {{schema}}.ledger_insert(p_user, p_device, p_rev, p_e, v_level, null, null, 0, 0, 0) then
    return jsonb_build_object('ok', true);
  end if;
  return jsonb_build_object('ok', false, 'error', 'duplicate');
end
$$;
