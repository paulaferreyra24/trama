-- Boards, their append-only operation log, and what each client has sent (ADR-0003, ADR-0004, ADR-0005).
-- Times are epoch milliseconds, as everywhere else in Trama.

create table boards (
  id text primary key,
  title text not null,
  edit_hash bytea not null,
  view_hash bytea not null,
  facilitator_hash bytea not null,
  created_at bigint not null
);

create table operations (
  board_id text not null references boards (id) on delete cascade,
  seq bigint not null check (seq > 0),
  client_id text not null,
  client_seq bigint not null check (client_seq > 0),
  base bigint not null check (base >= 0 and base < seq),
  author_id text not null,
  author_name text not null,
  at bigint not null,
  op jsonb not null,
  primary key (board_id, seq),
  unique (board_id, client_id, client_seq)
);

-- The highest client_seq processed per client; every lower one was processed too.
create table board_clients (
  board_id text not null references boards (id) on delete cascade,
  client_id text not null,
  last_client_seq bigint not null check (last_client_seq > 0),
  primary key (board_id, client_id)
);

-- Refusals, remembered so a resent operation gets the same answer.
create table rejections (
  board_id text not null,
  client_id text not null,
  client_seq bigint not null,
  code text not null,
  primary key (board_id, client_id, client_seq),
  foreign key (board_id, client_id) references board_clients (board_id, client_id) on delete cascade
);

-- A cache: any snapshot can be rebuilt from the operations before it.
create table snapshots (
  board_id text not null references boards (id) on delete cascade,
  seq bigint not null,
  board jsonb not null,
  primary key (board_id, seq)
);

-- Board creations per address (a hash, never the address itself), for US-01 AC4.
create table board_creations (
  address bytea not null,
  at bigint not null
);

create index board_creations_by_address on board_creations (address, at);

-- The log is append-only. Deleting is allowed only as a cascade from deleting the board.
create function operations_are_append_only() returns trigger
language plpgsql as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'operations are append-only: % is not allowed', tg_op;
end;
$$;

create trigger operations_no_update_or_delete
  before update or delete on operations
  for each row execute function operations_are_append_only();

create trigger operations_no_truncate
  before truncate on operations
  for each statement execute function operations_are_append_only();

-- Every board's log has no holes: an operation takes exactly the next number.
create function operations_follow_on() returns trigger
language plpgsql as $$
declare
  last bigint;
begin
  select coalesce(max(seq), 0) into last from operations where board_id = new.board_id;
  if new.seq <> last + 1 then
    raise exception 'operation % of board % does not follow %', new.seq, new.board_id, last;
  end if;
  return new;
end;
$$;

create trigger operations_follow_on
  before insert on operations
  for each row execute function operations_follow_on();
