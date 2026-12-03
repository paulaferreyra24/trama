# ADR-0003: Grant access with secret links instead of accounts

- **Status:** accepted
- **Date:** 2026-12-03

## Context

A retrospective starts with someone pasting a link in a call. If participants first have to
sign up, half of them arrive late. Yet a board can hold things a team does not want public,
so "anyone who knows the board id" is not enough.

## Decision

- A board has three secrets, each at least 128 bits from a cryptographic random source,
  encoded in base64url:
  - the **edit secret**, in the edit link, lets a person read and change the board;
  - the **view secret**, in the view link, lets a person read it live;
  - the **facilitator key**, returned only once to the creator and kept in their browser,
    lets them lock, unlock and delete the board.
- The server stores only SHA-256 hashes of the secrets, so a database leak does not hand out
  working links. High-entropy random secrets do not need a slow password hash.
- Every request and WebSocket join presents a board id and a secret. A wrong secret gets the
  same 404 as a board that does not exist, compared in constant time.
- The secret travels in the URL fragment (`/b/<id>#<secret>`), which browsers do not send
  to servers or put in `Referer` headers; the web app reads it and sends it in the join
  message, not in a query string that would end up in access logs.
- Participants are identified by a display name and a random participant id kept in their
  browser. Names are not unique and prove nothing; they are labels.

## Alternatives considered

| Option                            | Why not                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------ |
| Accounts with email and password  | Friction at the worst moment, and authentication is already shown in other projects. |
| Sign in with Google or GitHub     | Still a step before joining, and depends on an external provider.                    |
| Public board ids only             | Anyone who sees or guesses an id can read and change the board.                      |
| Secret in the query string        | Ends up in server logs, proxies and `Referer` headers.                               |
| Storing the secrets in plain text | A database leak would give access to every board.                                    |

## Consequences

- Anyone with the edit link can edit; sharing it is the access control. Revoking access
  means rotating the link (a later story if needed).
- Display names can be impersonated; the board shows names, not identities.
- Losing the facilitator key means losing the ability to lock or delete the board.
- Rate limits (US-01 AC4) stand in for the abuse protection accounts would give.
