-- A facilitator can lock a board so nothing changes any more (US-11, ADR-0009).
alter table boards add column locked boolean not null default false;
