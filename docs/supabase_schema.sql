-- Stitch chat ingestion on Supabase (Postgres).
--   * one row per customer, the phone number is the unique key
--   * the whole chat lives in customers.conversation (a JSON list, oldest message first)
--   * a message from a known number is ADDED to that row; from an unknown number a NEW row is created
--   * the date a message arrives does not matter: an older message that arrives late is placed in time order
--   * the same WhatsApp message id (wamid) sent twice is stored once
-- Run this whole file once in Supabase: SQL Editor -> New query -> paste -> Run.
-- Your server then calls  select ingest_payperwa('<the raw webhook JSON>')  with the SERVICE ROLE key (never the anon key).

-- ---------------------------------------------------------------- tables

-- every webhook call exactly as received, so nothing is lost and a failed call can be replayed
create table if not exists public.webhook_events (
  id          bigint generated always as identity primary key,
  received_at timestamptz not null default now(),
  provider    text        not null default 'payperwa',
  event       text,
  payload     jsonb       not null,
  status      text        not null default 'pending' check (status in ('pending', 'processed', 'ignored', 'failed')),
  error       text
);
create index if not exists webhook_events_received_idx on public.webhook_events (received_at desc);

create table if not exists public.customers (
  id               bigint generated always as identity primary key,
  phone            text        not null unique check (phone ~ '^\+[1-9][0-9]{7,14}$'),   -- E.164, e.g. +919317275266
  name             text,                                                                     -- filled once, from the WhatsApp profile name
  conversation     jsonb       not null default '[]'::jsonb check (jsonb_typeof(conversation) = 'array'),
  message_count    int         not null default 0,
  first_message_at timestamptz,
  last_message_at  timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create index if not exists customers_last_message_idx on public.customers (last_message_at desc);

-- One message inside customers.conversation looks like:
--   { "wamid": "wamid.HBg…", "direction": "in" | "out", "type": "text", "text": "Need a lehenga for 14 Dec",
--     "ts": "2026-11-27T04:58:04.062Z",   (UTC, what the list is sorted by)
--     "date": "2026-11-27", "time": "10:28:04",   (India time, for people to read)
--     "channel": "6015e914-…" }           (which of your connected numbers: tells brands apart)

-- ---------------------------------------------------------------- add one message

create or replace function public.ingest_message(
  p_phone     text,
  p_name      text,
  p_wamid     text,
  p_direction text,                          -- 'in' = the customer wrote, 'out' = your team replied
  p_text      text,
  p_type      text        default 'text',
  p_ts        timestamptz default now(),
  p_channel   text        default null
) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_phone text := '+' || regexp_replace(coalesce(p_phone, ''), '\D', '', 'g');
  v_name  text := case when p_direction = 'in' then nullif(nullif(trim(p_name), ''), v_phone) end;   -- a name equal to the number is no name
  v_msg   jsonb;
  v_id    bigint;
  v_rows  int;
begin
  if p_wamid is null or p_wamid = '' then raise exception 'wamid is required'; end if;
  if p_direction not in ('in', 'out') then raise exception 'direction must be in or out'; end if;
  if v_phone !~ '^\+[1-9][0-9]{7,14}$' then raise exception 'not a phone number: %', p_phone; end if;

  v_msg := jsonb_build_object(
    'wamid', p_wamid, 'direction', p_direction, 'type', coalesce(p_type, 'text'), 'text', p_text,
    'ts',   to_char(p_ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'date', to_char(p_ts at time zone 'Asia/Kolkata', 'YYYY-MM-DD'),
    'time', to_char(p_ts at time zone 'Asia/Kolkata', 'HH24:MI:SS'),
    'channel', p_channel);

  -- unknown number: a new row (two calls racing for the same new number: one inserts, the other falls through to the update)
  insert into customers (phone, name, conversation, message_count, first_message_at, last_message_at)
  values (v_phone, v_name, jsonb_build_array(v_msg), 1, p_ts, p_ts)
  on conflict (phone) do nothing
  returning id into v_id;
  if v_id is not null then
    return jsonb_build_object('customer_id', v_id, 'created', true, 'added', true);
  end if;

  -- known number: add to its conversation, unless this wamid is already there, and keep the list in time order.
  -- The row is locked while it is updated, so two messages arriving together cannot overwrite each other.
  update customers set
    name             = coalesce(name, v_name),
    conversation     = (select jsonb_agg(m order by m->>'ts', m->>'wamid') from jsonb_array_elements(conversation || jsonb_build_array(v_msg)) m),
    message_count    = message_count + 1,
    first_message_at = least(first_message_at, p_ts),
    last_message_at  = greatest(last_message_at, p_ts),
    updated_at       = now()
  where phone = v_phone
    and not (conversation @> jsonb_build_array(jsonb_build_object('wamid', p_wamid)))
  returning id into v_id;
  get diagnostics v_rows = row_count;

  if v_rows = 0 then
    select id into v_id from customers where phone = v_phone;
    return jsonb_build_object('customer_id', v_id, 'created', false, 'added', false);   -- a repeat of a message we already have
  end if;
  return jsonb_build_object('customer_id', v_id, 'created', false, 'added', true);
end;
$$;

-- ---------------------------------------------------------------- the webhook entry point

-- Give it PayPerWA's call exactly as received. It keeps the raw call, then:
--   message.received                          -> the customer's message   (customer = data.from)
--   message.sent with sentFrom whatsapp_app   -> your team's phone reply  (customer = data.contactPhone)
--   anything else (delivered, read, failed ...) is kept in webhook_events and ignored
create or replace function public.ingest_payperwa(p_payload jsonb) returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_event_id bigint;
  v_event    text := p_payload->>'event';
  d          jsonb := coalesce(p_payload->'data', '{}'::jsonb);
  v_ts       timestamptz;
  v_result   jsonb;
begin
  insert into webhook_events (event, payload) values (v_event, p_payload) returning id into v_event_id;
  begin
    if v_event = 'message.received' then
      v_ts := coalesce(nullif(d->>'timestamp', '')::timestamptz, nullif(p_payload->>'timestamp', '')::timestamptz, now());
      v_result := ingest_message(d->>'from', d->>'contactName', d->>'wamid', 'in',
        coalesce(d->'content'->>'text', d->>'content', ''), coalesce(d->>'type', 'text'), v_ts, d->>'channelId');
    elsif v_event = 'message.sent' and d->>'sentFrom' = 'whatsapp_app' then
      v_ts := coalesce(nullif(d->>'sentAt', '')::timestamptz, nullif(p_payload->>'timestamp', '')::timestamptz, now());
      v_result := ingest_message(d->>'contactPhone', null, d->>'wamid', 'out',
        coalesce(d->>'text', d->>'caption', ''), coalesce(d->>'type', 'text'), v_ts, d->>'channelId');
    else
      update webhook_events set status = 'ignored' where id = v_event_id;
      return jsonb_build_object('ignored', true, 'event', v_event);
    end if;
    update webhook_events set status = 'processed' where id = v_event_id;
    return v_result;
  exception when others then
    update webhook_events set status = 'failed', error = left(sqlerrm, 500) where id = v_event_id;   -- the raw call stays, so it can be replayed
    return jsonb_build_object('failed', true, 'error', left(sqlerrm, 200));
  end;
end;
$$;

-- ---------------------------------------------------------------- security
-- Chats are private: switch row level security on and add NO policy, so the public (anon) and logged-in keys can read nothing.
-- Only the service role key (your webhook server, kept secret) bypasses this.
alter table public.customers      enable row level security;
alter table public.webhook_events enable row level security;
revoke all on function public.ingest_message(text, text, text, text, text, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.ingest_payperwa(jsonb) from public, anon, authenticated;
grant execute on function public.ingest_message(text, text, text, text, text, text, timestamptz, text) to service_role;
grant execute on function public.ingest_payperwa(jsonb) to service_role;
