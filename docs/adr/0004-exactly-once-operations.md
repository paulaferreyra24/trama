# ADR-0004: Accept each client's operations in order, once, and remember refusals

- **Status:** accepted
- **Date:** 2026-12-03

## Context

ADR-0002 gives every operation a `clientId` and a `clientSeq` so a resent operation is not
applied twice. That alone leaves three gaps:

1. **What "already seen" means.** When a connection drops, some of what the client sent may
   still reach the server later, after the client has reconnected and resent its queue, so the
   server sees the same operation twice. To answer a repeat, the server must be able to tell
   from a number alone whether that operation was processed. Remembering only the highest
   number seen is not enough if numbers can be skipped: a client that sent 10 before 9 would
   have 9 treated as processed when it never was.
2. **Lost refusals.** If the server refuses operation 7 (the board is full) and the refusal is
   lost with the connection, the client resends 7. Treating it as "already seen, ignore" leaves
   it pending forever; validating it again could apply it after all, long after the user was
   expected to hear about it.
3. **Reconnecting from far behind.** A client that was offline for a long time should not
   replay an unbounded log.

## Decision

- **Contiguous per client.** The server accepts operation `n` from a client only if it last
  processed `n - 1`. A lower number is a **duplicate**: it is answered with the original
  outcome — `ack` if it was applied, `rejected` with the original code if it was refused — and
  changes nothing. A higher number is **out of order** and is ignored. A correct client never
  sends one: every connection starts by resending the queue from its first unsettled
  operation, so any connection carrying `n` carried `n - 1` before it, or `n - 1` was already
  processed. The rule is what makes "lower means processed" true even for a client that
  misbehaves, and the simulation checks that it never fires for a correct one.
- **Refusals are remembered.** The server keeps, per client, the codes of refused operations
  within the last `LIMITS.pendingChanges` (1,000) numbers. A client never has more operations
  waiting than that, so any refusal it may not have heard is still remembered.
- **Any outcome for `n` settles everything up to `n`.** A client drops from its queue every
  waiting operation numbered `n` or lower when it sees its operation `n` applied, acknowledged
  or refused: the server handles a client's operations in order, so the earlier ones already
  have outcomes that were sent first on the same connection.
- **Catch up or start over.** A joining client sends the last sequence number it confirmed.
  If the server still holds every operation after it, it sends those; otherwise it sends a
  snapshot of the board and its sequence number. Either way the client then resends its whole
  queue and the rules above sort out what was already applied.
- **Every operation records its base**, the last sequence number its author had confirmed
  when making it. Two changes are concurrent when one's base is lower than the other's
  sequence number; this is how a client learns that someone replaced its text without having
  seen it (US-05 AC2).

## Alternatives considered

| Option                                             | Why not                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Accept any unseen `clientSeq`, in any order        | The server must then remember every number it saw, or answer a skipped one as if it had been applied.               |
| Remember only the highest `clientSeq`              | A refusal lost with the connection is never repeated, so the operation stays pending forever.                       |
| Revalidate a resent operation as if new            | It can be applied minutes after the user was told it failed, or after it already was.                               |
| Unique operation ids (UUIDs) instead of a counter  | Detects duplicates, but not gaps; the server would need to remember every id forever.                               |
| Close the old connection on the server before join | The server does not know a connection is dead until it times out, and messages already in the network still arrive. |

## Consequences

- The randomized simulation delivers a dead connection's messages at any later time and
  checks that every operation was applied at most once, in its author's order, and that no
  correct client ever sends an operation out of order.
- A client can hold at most 1,000 waiting operations; past that it must refuse new edits
  until it reconnects.
- After a snapshot, a client's own pending operations may be shown applied twice for a moment
  (once in the snapshot, once on top) until their acknowledgements arrive. Every operation is
  idempotent on its own, so this only shows when someone else changed the same thing in
  between, and it settles on the next message.
