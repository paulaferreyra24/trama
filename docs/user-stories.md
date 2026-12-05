# User stories

Status: `todo` · `doing` · `done`. A story is `done` only when its acceptance criteria (AC)
were checked by running the system (CLAUDE.md §7); green tests alone mean `doing`.

"Others" means the other people on the same board. "A normal connection" means a round
trip under 150 ms.

## Epic 1 — Boards and access

### US-01 Create a board — `done`

As a facilitator, I want to create a board and get links to share, so that my team can join
without creating accounts.

- AC1: Creating a board needs only a title (1–80 characters) and returns an edit link and a
  view link, each carrying its own random secret of at least 128 bits.
- AC2: The creator also gets a facilitator key, kept in their browser, for locking and
  deleting the board (US-11).
- AC3: A link with a wrong or missing secret answers exactly like a board that does not
  exist (404), so boards cannot be found by guessing.
- AC4: Creating boards is rate limited per address (10 per hour).

  _M2: `POST /api/boards` and `POST /api/boards/:id/open`, checked against the running server:
  a 43-character (256-bit) secret per link, a 404 identical for a wrong secret and a missing
  board, and a 429 for the eleventh board in an hour. Keeping the facilitator key in the
  browser comes with the web client (M3)._

  _M3: the home page creates a board, shows both links once with copy buttons, and keeps the
  facilitator key in `localStorage`; a wrong link shows the same "Board not found" page as a
  missing board. Checked in the browser and by the end-to-end tests, including the message
  for the hourly limit._

### US-02 Join a board — `doing`

As a participant, I want to open the link and pick a name, so that others know who I am.

- AC1: Joining asks for a display name (1–30 characters), remembered in this browser for the
  next visit.
- AC2: The current board appears within one second of opening the link on a normal connection.
- AC3: The view link shows the board live, hides every editing control, and the server
  rejects any change sent through it.
- AC4: At most 50 people are on a board at once; the 51st is told the board is full.

  _M2: the server side. Joining sends the board in the welcome; a view link gets `read-only`
  for every change (checked against the running server); the 51st person gets `room-full`
  (unit test). The name prompt, the one-second load and hiding controls come in M3._

  _M3: the name is asked once and remembered (end-to-end test reloads the page); opening a
  link shows the board in 31–45 ms against a local production build; the view link hides
  every editing control (end-to-end and in the browser). AC4 is still checked only by tests
  (the server's `room-full` and the page's message), not by 51 real browsers, so the story
  stays `doing`._

## Epic 2 — Notes

### US-03 Add and edit notes — `done`

As a participant, I want to add sticky notes and edit their text, so that I can share ideas.

- AC1: Double-clicking an empty spot creates a note there, with my name as its author.
- AC2: A note holds up to 500 characters of plain text and has one of 6 colors.
- AC3: My change shows on my screen at once and on others' within half a second on a
  normal connection.
- AC4: A board holds up to 500 notes; past that, adding a note is refused with a message.

  _M3: double-click or "Add note" creates a note and opens it for typing; the text is sent
  on Ctrl+Enter or when the field loses focus, Escape cancels. The end-to-end test measures
  the note on the other screen in well under 500 ms. AC4: the page shows "This board is
  full" (component test with 500 real notes)._

### US-04 Move and delete notes — `done`

As a participant, I want to drag notes around and delete them, so that we can group ideas.

- AC1: Dragging a note moves it for everyone; others see it move while I drag, not only
  where I drop it.
- AC2: Deleting a note removes it for everyone.
- AC3: A change someone makes to a note at the moment it is deleted is dropped quietly; it
  does not bring the note back and does not show an error.

  _M3: a drag sends a move every 50 ms and the final position (ADR-0006); the end-to-end
  test checks that the other browser sees the note move before the mouse is released, and
  that deleting removes it everywhere. AC3: a session test moves a note being deleted and
  checks no notice is shown._

### US-05 Same board for everyone — `done`

As a participant, I want changes made at the same time to settle the same way for everyone,
so that we never end up looking at different boards.

- AC1: When two people move the same note at once, everyone ends with it in the same place.
- AC2: When two people edit the same note's text at once, everyone ends with the same text,
  and the person whose text was replaced can see the note was changed by someone else.
- AC3: A randomized simulation with delayed, reordered, duplicated and dropped messages and
  reconnecting clients ends with every client equal to the server.

  _M1: the rules live in `packages/board` and are covered by unit tests (`operations`,
  `sequencer`, `replica`). AC3 is checked by `convergence.test.ts`: 9 seeded scenarios,
  about 9,000 operations from up to 12 people over connections that drop about 450 times,
  with late deliveries, repeats and snapshot catch-ups; every client ends equal to the server
  and every operation is applied at most once, in its author's order. Injected bugs — the
  server forgetting repeats or refusals, a client skipping its own confirmed operations,
  `apply` using a random number — each make it fail. AC1 and AC2 wait for the web app (M3)._

  _M3: AC1 — two browsers drag the same note at once and end with it in the same place.
  AC2 — Ben edits a note while cut off, Ana edits it and is confirmed first; when Ben's
  edit arrives Ana's note shows "Replaced by Ben" and a notice (end-to-end)._

### US-06 Keep working through a drop — `done`

As a participant on a flaky connection, I want my changes to survive a disconnection, so
that I never lose or repeat work.

- AC1: While disconnected I can keep editing; a banner says I am offline and how many
  changes are waiting.
- AC2: When the connection returns, waiting changes are sent and each is applied exactly
  once — including one that reached the server before the drop but whose answer did not.
- AC3: After reconnecting I get every change I missed without reloading the page.
- AC4: Closing the tab while changes are waiting asks me to confirm first.

  _M1: queueing, resending and exactly-once delivery are decided in `packages/board`
  ([ADR-0004](adr/0004-exactly-once-operations.md)) and checked by the convergence
  simulation. The connection and the banner come in M2 and M3._

  _M2: checked against the running server: after a restart a client joining with `since`
  gets only what it missed, a newcomer gets everything, and a resend from before the
  restart is answered with `ack` and not applied again. An integration test runs three
  replicas over real sockets while one keeps dropping. The banner and the confirm on close
  come in M3._

  _M3: end-to-end tests cut a browser's WebSocket with `routeWebSocket`: the banner counts
  waiting changes, closing the tab asks first, and on reconnect everything is applied once —
  including a change whose answer was dropped on the wire. Checked by hand too: stopping the
  server, adding a note, starting it again; the page reconnected by itself and the log held
  each operation once._

## Epic 3 — Facilitation

### US-07 See who is here — `done`

As a participant, I want to see who is on the board and where they are pointing, so that
we can talk about the same note.

- AC1: A list shows everyone on the board with their name and a color.
- AC2: Other people's cursors move live with their name next to them.
- AC3: Someone who closes the tab or loses connection disappears within 5 seconds.
- AC4: While someone is typing in a note, others see their name on that note.

  _M4: presence travels beside the operations, never stored (ADR-0007). Checked in two
  browsers: the list shows both people in their colors, Ben's cursor moves on Ana's screen
  with his name, and "Ben is typing…" shows on the note he opens. A tab that closes is gone
  at once; a connection that goes silent is closed after 4 s, and the end-to-end test
  measures it gone from the other screen in under 5 s._

### US-08 Vote on notes — `done`

As a participant, I want to vote for the notes I agree with, so that we can choose what to
talk about first.

- AC1: I can give each note one vote and take it back.
- AC2: The count is right for everyone even when many people vote on the same note at once.
- AC3: Voting twice on the same note, for example after a reconnect, still counts once.

  _M4: a vote button with the count on every note; a view link sees the count only. Three
  browsers voting at the same moment all end at 3 (end-to-end), and a vote holds a
  participant id, so a repeat counts once (board model tests)._

### US-09 Undo my changes — `done`

As a participant, I want to undo my last changes, so that a mistake is easy to fix.

- AC1: Undo (Ctrl+Z) reverts my own last change, and repeating it goes further back; redo
  (Ctrl+Shift+Z) reapplies it.
- AC2: Undo never reverts someone else's change: if a person changed the same thing after
  me, my undo of it is skipped and I am told why.
- AC3: Undoing a deletion brings the note back for everyone, with its text, color and votes.

  _M4: undo and redo send new, guarded operations (ADR-0008), from the keyboard or the
  header buttons. Checked in the browser (Ctrl+Z took back a vote for the other person too)
  and end-to-end: a drag undoes in one step, a deleted note comes back with its vote, and
  after Ben rewrites the text Ana's undo of her move works while her text undo is skipped
  with "Not undone: Ben changed that note after you."_

### US-10 Export the board — `done`

As a facilitator, I want to download the board as Markdown, so that I can keep the result
of the session.

- AC1: The export lists the notes grouped by color, most voted first, with author and votes.
- AC2: Note text is escaped so it cannot break the Markdown structure.

  _M4: an Export button downloads `<title>.md`, made in the browser from the board everyone
  sees (`packages/board/src/export.ts`). Anyone on the board may export; nothing in it is
  hidden from them. The end-to-end test reads the downloaded file; Markdown parsing tests
  check that no note text turns into structure._

### US-11 Lock and delete a board — `done`

As a facilitator, I want to close a board when the session ends, so that the result stays
as it was.

- AC1: With the facilitator key I can lock the board; everyone sees it become read-only at
  once, and the server rejects changes while it is locked. I can unlock it again.
- AC2: With the facilitator key I can delete the board; everyone on it is told and
  disconnected, and its links answer 404.

  _M4: `POST /api/boards/:id/lock` and `/delete`, ordered with the operations inside the
  board's room (ADR-0009). Checked in two browsers: locking showed Ben the banner and hid
  every editing control at once, and unlocking gave them back. Deleting, after a
  confirmation, was checked end-to-end in real browsers: both see "This board was deleted"
  and the link then answers "Board not found"; integration tests check the log goes with
  it._

## Epic 4 — Operation

### US-12 Run more than one server — `done`

As the person running Trama, I want to add a second server instance, so that one machine is
not a limit and a restart does not end the session.

- AC1: Two participants connected to different instances see each other's changes within
  half a second.
- AC2: Stopping one instance makes its clients reconnect to the other; no change is lost
  or applied twice.

  _M5: any instance serves any board; PostgreSQL orders each board's writes with an advisory
  lock and announces them with `NOTIFY`, presence included (ADR-0010). Checked with two
  instances behind `scripts/balancer.ts` and two browsers on different ones: each saw the
  other's notes at once; killing Ben's instance mid-session moved him to the other, and the
  note he added meanwhile reached both browsers and the log exactly once. Integration and
  end-to-end tests crash instances while people keep editing; the
  [load test](load-test.md) measured a p99 of 207 ms between instances with 200 people on
  10 boards, and 407 ms on one full board of 50 people._

## Epic 5 — Release

### US-13 Try a demo board — `done`

As a visitor, I want to open a board that already has notes on it, so that I can see what
Trama does without gathering a team first.

- AC1: One click on the home page opens a new board of my own with a sample retro: notes by
  three people, in colours, with votes, and a note on how to add, move and vote.
- AC2: It shows the board's links like any new board, so I can open the edit link in a second
  window and watch changes and cursors sync.
- AC3: The sample notes are ordinary changes in the board's log, so moving, voting, export
  and every other rule work on them as on anyone's.
- AC4: It counts towards the hourly limit on new boards (US-01 AC4).

  _Verified by `demo.test.ts` and `app.test.ts`, and in two browsers on the production images
  behind Caddy and two instances: "Try a demo board" showed the links, the board opened with
  eight notes and their votes, and a note added in one window appeared in the other, along
  with its cursor._
