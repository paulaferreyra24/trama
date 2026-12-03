# Vision

## Problem

A shared board looks simple: everyone sees the same sticky notes and moves them around. The
hard part is what happens between the screens. Two people drag the same note at once and
end up seeing it in two different places. Someone's Wi-Fi drops for ten seconds and the
notes they wrote in that time vanish — or reappear twice. A message arrives late, out of
order, or not at all, and nobody notices that their board no longer matches anyone else's.

## Pitch

Trama is a realtime board for retrospectives and brainstorms. Everyone with the link sees
notes appear, move and change as they happen, with each other's cursors on screen. One
server decides the order of every change, every browser applies changes with the same code,
and so every board settles on the same picture — even through slow, flaky or dropped
connections.

## Goals

1. **Everyone converges.** Two clients that have seen the same changes show the same board,
   whatever order or timing their own changes were made in.
2. **No lost or doubled edits.** A change made while offline is sent when the connection
   returns and applied exactly once, even if the first attempt reached the server and only
   the answer was lost.
3. **Feels instant.** My own changes show at once; the server's order is reconciled in the
   background without visible jumps unless someone else really changed the same thing.
4. **History is kept.** A board is an append-only log of changes plus snapshots, so any
   version can be rebuilt and nothing is silently overwritten in storage.
5. **Simple to run, able to grow.** One Node.js service and one PostgreSQL database; a
   second instance can be added behind the same address without changing clients.

## Users

- **Facilitator:** creates a board, shares its links, locks it when the session ends,
  exports the result.
- **Participant:** opens the edit link, picks a name, adds, moves, edits and votes on notes.
- **Viewer:** opens the view link and watches the board live without changing it.

## Scope — version 1.0

- Create a board and share an edit link and a view link; no accounts or passwords
- Join with a display name; see who is here and their live cursors
- Sticky notes: add, move, edit text, change color, delete
- One vote per person per note
- Keep working through a disconnection; pending changes are delivered once on reconnect
- Undo my own last changes
- Export a board as Markdown
- Lock a board (read-only for everyone) and delete it
- Two server instances sharing the load

## Non-goals (for now)

- Accounts, teams or permissions beyond "has the link"
- Character-by-character merging of a note's text (a note's text is replaced as a whole)
- Free drawing, images, connectors or rich text
- Offline-first storage that survives closing the tab
- Native mobile apps; the web app works on touch screens but is designed for desktop

## Success looks like

- A randomized simulation runs dozens of clients making thousands of changes over a network
  that delays, reorders, duplicates and drops messages, and every client ends equal to the
  server.
- Two real browsers on two server instances edit the same board through a forced
  disconnection, and both end with the same notes, none lost and none duplicated.
