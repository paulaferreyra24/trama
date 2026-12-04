/**
 * Several people, each in their own browser context, on one board served by the real server
 * and PostgreSQL (CLAUDE.md §4). Connections are cut and answers dropped on purpose with
 * `routeWebSocket`, so US-06 is tested the way it happens: on the wire. The server runs as
 * two instances behind a balancer (US-12), so people on one board are often on different ones.
 */
import { readFile } from "node:fs/promises";
import {
  type Browser,
  type Locator,
  type Page,
  type WebSocketRoute,
  expect,
  test,
} from "@playwright/test";
import { INSTANCE_PORTS, crash } from "./instances.ts";

interface Links {
  readonly edit: string;
  readonly view: string;
}

let people = 0;

/**
 * A person in a fresh browser: their own storage, their own connection, and their own
 * address, so the hourly creation limit (US-01 AC4) applies per person as it would for real.
 */
async function person(browser: Browser): Promise<Page> {
  people++;
  const context = await browser.newContext({
    extraHTTPHeaders: { "x-forwarded-for": `10.0.${String(people >> 8)}.${String(people & 255)}` },
  });
  return context.newPage();
}

/** US-01 through the page: create a board and read its two links. */
async function createBoard(page: Page, title: string): Promise<Links> {
  await page.goto("/");
  await page.getByLabel("Board title").fill(title);
  await page.getByRole("button", { name: "Create board" }).click();
  await expect(page.getByRole("heading", { name: `${title} is ready` })).toBeVisible();
  return {
    edit: await page.getByLabel(/Edit link/).inputValue(),
    view: await page.getByLabel(/View link/).inputValue(),
  };
}

/** US-02: open a link and pick a name. */
async function join(page: Page, link: string, name: string): Promise<void> {
  await page.goto(link);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join the board" }).click();
  await expect(page.getByRole("status")).toHaveText("Live");
}

/** US-03 AC1: double-click an empty spot, type, and finish with Ctrl+Enter. */
async function addNote(page: Page, text: string, at = { x: 300, y: 200 }): Promise<void> {
  await page.getByLabel("Board", { exact: true }).dblclick({ position: at });
  await page.getByLabel("Note text").fill(text);
  await page.keyboard.press("Control+Enter");
}

async function editNote(note: Locator, text: string): Promise<void> {
  await note.dblclick();
  await note.page().getByLabel("Note text").fill(text);
  await note.page().keyboard.press("Control+Enter");
}

const noteWith = (page: Page, text: string): Locator =>
  page.getByRole("article").filter({ hasText: text });

/** The note's inline style: where it is drawn (its size never changes). */
const positionOf = async (note: Locator): Promise<string> =>
  (await note.getAttribute("style")) ?? "";

/** Drags a note by its text; `during` runs before the button is released. */
async function drag(
  note: Locator,
  by: { x: number; y: number },
  during?: () => Promise<void>,
): Promise<void> {
  const page = note.page();
  const box = await note.boundingBox();
  if (box === null) {
    throw new Error("the note is not on screen");
  }
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step++) {
    await page.mouse.move(start.x + (by.x * step) / 10, start.y + (by.y * step) / 10);
    await page.waitForTimeout(30);
  }
  await during?.();
  await page.mouse.up();
}

/** US-01 then US-02 for the person who created the board, who keeps its facilitator key. */
async function createAndJoin(page: Page, title: string, name: string): Promise<Links> {
  const links = await createBoard(page, title);
  await page.getByRole("button", { name: "Open the board" }).click();
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join the board" }).click();
  await expect(page.getByRole("status")).toHaveText("Live");
  return links;
}

/**
 * A person's network, which the test can cut, restore, make lose the server's answers, or
 * make go silent: nothing reaches the server and nothing says so, like Wi-Fi that died.
 */
class Network {
  online = true;
  loseAnswers = false;
  silent = false;
  readonly #open: { page: WebSocketRoute; server: WebSocketRoute }[] = [];

  async attach(page: Page): Promise<void> {
    await page.routeWebSocket(/\/ws$/u, (socket) => {
      if (!this.online) {
        void socket.close();
        return;
      }
      const server = socket.connectToServer();
      socket.onMessage((message) => {
        if (!this.silent) {
          server.send(message);
        }
      });
      server.onMessage((message) => {
        if (!this.loseAnswers) {
          socket.send(message);
        }
      });
      this.#open.push({ page: socket, server });
    });
  }

  async cut(): Promise<void> {
    this.online = false;
    for (const { page, server } of this.#open.splice(0)) {
      await server.close();
      await page.close();
    }
  }
}

test("people on one board see each other's notes, moves and deletions (US-01–US-04)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const links = await createAndJoin(ana, "Sprint 12 retro", "Ana");
  await join(ben, links.edit, "Ben");
  await expect(ben.getByRole("heading", { name: "Sprint 12 retro" })).toBeVisible();

  // US-03: a note appears on the other screen quickly.
  await addNote(ana, "Deploys are slow");
  const started = Date.now();
  await expect(noteWith(ben, "Deploys are slow")).toBeVisible();
  const delay = Date.now() - started;
  test
    .info()
    .annotations.push({ type: "note seen by others after (ms)", description: String(delay) });
  expect(delay).toBeLessThan(500);
  await expect(noteWith(ben, "Deploys are slow").getByText("Ana")).toBeVisible();

  // US-04 AC1: Ana sees the note move while Ben is still dragging it.
  const onAna = noteWith(ana, "Deploys are slow");
  const before = await positionOf(onAna);
  await drag(noteWith(ben, "Deploys are slow"), { x: 250, y: 120 }, async () => {
    await expect.poll(() => positionOf(onAna)).not.toBe(before);
  });
  await expect
    .poll(() => positionOf(onAna))
    .toBe(await positionOf(noteWith(ben, "Deploys are slow")));

  // Editing and recoloring reach everyone.
  await editNote(noteWith(ben, "Deploys are slow"), "Deploys take 40 minutes");
  await expect(noteWith(ana, "Deploys take 40 minutes")).toBeVisible();
  await noteWith(ana, "Deploys take 40 minutes").hover();
  await ana.getByRole("button", { name: "Make it blue" }).click();
  await expect(noteWith(ben, "Deploys take 40 minutes")).toHaveClass(/note-blue/);

  // US-04 AC2: deleting removes it for everyone.
  await noteWith(ben, "Deploys take 40 minutes").hover();
  await ben.getByRole("button", { name: "Delete note" }).click();
  await expect(ana.getByRole("article")).toHaveCount(0);

  // US-02 AC1: the name is remembered on the next visit.
  await ben.reload();
  await expect(ben.getByRole("status")).toHaveText("Live");
});

test("a view link watches live and cannot change anything (US-02 AC3)", async ({ browser }) => {
  const ana = await person(browser);
  const cy = await person(browser);
  const links = await createBoard(ana, "Watched");
  await join(ana, links.edit, "Ana");
  await join(cy, links.view, "Cy");

  await expect(cy.getByText("View only")).toBeVisible();
  await expect(cy.getByRole("button", { name: "Add note" })).toHaveCount(0);
  await addNote(ana, "Visible to viewers");
  await expect(noteWith(cy, "Visible to viewers")).toBeVisible();

  await noteWith(cy, "Visible to viewers").dblclick();
  await expect(cy.getByLabel("Note text")).toHaveCount(0);
  await cy.getByLabel("Board", { exact: true }).dblclick({ position: { x: 600, y: 400 } });
  await expect(cy.getByRole("article")).toHaveCount(1);
});

test("a wrong link looks exactly like a missing board (US-01 AC3)", async ({ browser }) => {
  const eve = await person(browser);
  await eve.goto("/b/AAAAAAAAAAAAAAAAAAAAAA#not-the-secret");

  await expect(eve.getByRole("heading", { name: "Board not found" })).toBeVisible();
});

test("two people moving the same note at once end with it in the same place (US-05 AC1)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const links = await createBoard(ana, "Tug of war");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");
  await addNote(ana, "Contested");
  await expect(noteWith(ben, "Contested")).toBeVisible();

  await Promise.all([
    drag(noteWith(ana, "Contested"), { x: 300, y: 0 }),
    drag(noteWith(ben, "Contested"), { x: 0, y: 250 }),
  ]);

  await expect
    .poll(
      async () =>
        (await positionOf(noteWith(ana, "Contested"))) ===
        (await positionOf(noteWith(ben, "Contested"))),
    )
    .toBe(true);
});

test("changes made offline are kept, shown as waiting, and applied once (US-06)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const network = new Network();
  await network.attach(ben);
  const links = await createBoard(ana, "Flaky Wi-Fi");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");

  await network.cut();
  await expect(ben.getByRole("status")).toHaveText("Offline");
  await addNote(ben, "Written offline", { x: 200, y: 200 });
  await addNote(ben, "Also offline", { x: 500, y: 200 });
  // Creating a note and typing its text are two changes each.
  await expect(ben.getByRole("alert")).toContainText("4 changes are waiting");
  await expect(noteWith(ana, "Written offline")).toHaveCount(0);

  // US-06 AC4: closing the tab now asks first.
  const dialog = ben.waitForEvent("dialog");
  await ben.close({ runBeforeUnload: true });
  const asked = await dialog;
  expect(asked.type()).toBe("beforeunload");
  await asked.dismiss();

  network.online = true;
  await expect(ben.getByRole("status")).toHaveText("Live", { timeout: 20_000 });
  await expect(ben.getByRole("alert")).toHaveCount(0);
  await expect(noteWith(ana, "Written offline")).toBeVisible();
  await expect(noteWith(ana, "Also offline")).toBeVisible();
  await expect(ana.getByRole("article")).toHaveCount(2);
  await expect(ben.getByRole("article")).toHaveCount(2);
});

test("a change whose answer was lost is not applied twice (US-06 AC2)", async ({ browser }) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const network = new Network();
  await network.attach(ben);
  const links = await createBoard(ana, "Lost answers");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");

  network.loseAnswers = true;
  await addNote(ben, "Reached the server");
  await expect(noteWith(ana, "Reached the server")).toBeVisible();
  await network.cut();
  network.loseAnswers = false;
  await expect(ben.getByRole("alert")).toContainText("2 changes are waiting");

  network.online = true;
  await expect(ben.getByRole("status")).toHaveText("Live", { timeout: 20_000 });
  await expect(ben.getByRole("alert")).toHaveCount(0);
  await expect(ana.getByRole("article")).toHaveCount(1);
  await expect(ben.getByRole("article")).toHaveCount(1);

  // US-06 AC3: what happened while away arrives without a reload.
  await network.cut();
  await addNote(ana, "Added while Ben was away", { x: 600, y: 300 });
  network.online = true;
  await expect(noteWith(ben, "Added while Ben was away")).toBeVisible({ timeout: 20_000 });
});

test("the person whose text was replaced is told who replaced it (US-05 AC2)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const network = new Network();
  await network.attach(ben);
  const links = await createBoard(ana, "Same note");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");
  await addNote(ana, "Original");
  await expect(noteWith(ben, "Original")).toBeVisible();

  // Ben edits without having seen Ana's edit, which the server orders first.
  await network.cut();
  await editNote(noteWith(ben, "Original"), "From Ben");
  await editNote(noteWith(ana, "Original"), "From Ana");
  await expect(noteWith(ana, "From Ana")).toBeVisible();
  network.online = true;

  await expect(noteWith(ana, "From Ben")).toBeVisible({ timeout: 20_000 });
  await expect(noteWith(ana, "From Ben").getByText("Replaced by Ben")).toBeVisible();
  await expect(ana.getByText("Ben replaced the text you wrote on a note.")).toBeVisible();
  await expect(noteWith(ben, "From Ben").getByText(/Replaced by/)).toHaveCount(0);
});

test("everyone sees who is here, where they point and who is typing (US-07)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const network = new Network();
  await network.attach(ben);
  const links = await createBoard(ana, "Who is here");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");
  await addNote(ana, "Talk about this");
  await expect(noteWith(ben, "Talk about this")).toBeVisible();

  // AC1: everyone is listed, each with a color.
  await expect(ana.getByRole("list", { name: "On this board: Ana (you), Ben" })).toBeVisible();
  await expect(ben.getByRole("list", { name: "On this board: Ben (you), Ana" })).toBeVisible();

  // AC2: Ben's pointer moves on Ana's screen, with his name.
  const board = ben.getByLabel("Board", { exact: true });
  await board.hover({ position: { x: 700, y: 420 } });
  const cursor = ana.locator(".cursor").filter({ hasText: "Ben" });
  await expect(cursor).toBeVisible();
  const first = await cursor.getAttribute("style");
  await board.hover({ position: { x: 900, y: 500 } });
  await expect.poll(() => cursor.getAttribute("style")).not.toBe(first);

  // AC4: while Ben types in the note, Ana sees his name on it.
  await noteWith(ben, "Talk about this").dblclick();
  await expect(noteWith(ana, "Talk about this").getByText("Ben is typing…")).toBeVisible();
  await ben.keyboard.press("Escape");
  await expect(noteWith(ana, "Talk about this").getByText("Ben is typing…")).toHaveCount(0);

  // AC3: Ben's Wi-Fi dies without a word; he is gone from Ana's screen within 5 seconds.
  network.silent = true;
  const silentFrom = Date.now();
  await expect(ana.getByRole("list", { name: "On this board: Ana (you)" })).toBeVisible({
    timeout: 10_000,
  });
  const gone = Date.now() - silentFrom;
  test
    .info()
    .annotations.push({ type: "silent person gone after (ms)", description: String(gone) });
  expect(gone).toBeLessThan(5_000);
  await expect(cursor).toHaveCount(0);
});

test("votes count once per person, even when everyone votes at once (US-08)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const cy = await person(browser);
  const links = await createBoard(ana, "Dot voting");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");
  await join(cy, links.edit, "Cy");
  await addNote(ana, "Fix the build");
  for (const page of [ben, cy]) {
    await expect(noteWith(page, "Fix the build")).toBeVisible();
  }

  // AC2: three votes at the same moment.
  await Promise.all(
    [ana, ben, cy].map((page) =>
      noteWith(page, "Fix the build").getByRole("button", { name: /^Vote/ }).click(),
    ),
  );
  for (const page of [ana, ben, cy]) {
    await expect(noteWith(page, "Fix the build").getByLabel(/3 votes/)).toBeVisible();
  }

  // AC1: a vote can be taken back.
  await noteWith(ben, "Fix the build")
    .getByRole("button", { name: /Take back my vote/ })
    .click();
  for (const page of [ana, ben, cy]) {
    await expect(noteWith(page, "Fix the build").getByLabel(/2 votes/)).toBeVisible();
  }
  await expect(
    noteWith(ben, "Fix the build").getByRole("button", { name: /^Vote/ }),
  ).toHaveAttribute("aria-pressed", "false");
});

test("undo and redo my own changes, but never someone else's (US-09)", async ({ browser }) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const links = await createBoard(ana, "Oops");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");
  await addNote(ana, "Mine");
  const onBen = noteWith(ben, "Mine");
  await expect(onBen).toBeVisible();
  const start = await positionOf(onBen);

  // AC1: a drag undoes in one step, and redoes.
  await drag(noteWith(ana, "Mine"), { x: 240, y: 80 });
  // Ben may see the drag's steps one by one; wait for where Ana let go.
  const moved = await positionOf(noteWith(ana, "Mine"));
  expect(moved).not.toBe(start);
  await expect.poll(() => positionOf(onBen)).toBe(moved);
  await ana.keyboard.press("Control+z");
  await expect.poll(() => positionOf(onBen)).toBe(start);
  await ana.keyboard.press("Control+Shift+z");
  await expect.poll(() => positionOf(onBen)).toBe(moved);

  // AC3: undoing a deletion brings the note back for everyone, votes included.
  await onBen.getByRole("button", { name: /^Vote/ }).click();
  await expect(noteWith(ana, "Mine").getByLabel(/1 vote\b/)).toBeVisible();
  await noteWith(ana, "Mine").hover();
  await ana.getByRole("button", { name: "Delete note" }).click();
  await expect(ben.getByRole("article")).toHaveCount(0);
  await ana.keyboard.press("Control+z");
  await expect(noteWith(ben, "Mine").getByLabel(/1 vote\b/)).toBeVisible();

  // AC2: Ben rewrites the text; Ana's move still undoes, her text does not.
  await editNote(noteWith(ben, "Mine"), "Ben's now");
  await expect(noteWith(ana, "Ben's now")).toBeVisible();
  await ana.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => positionOf(noteWith(ben, "Ben's now"))).toBe(start);
  await ana.getByRole("button", { name: "Undo" }).click();
  await expect(ana.getByText("Not undone: Ben changed that note after you.")).toBeVisible();
  await expect(noteWith(ben, "Ben's now")).toBeVisible();
});

test("the board downloads as Markdown, most voted first (US-10)", async ({ browser }) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const links = await createBoard(ana, "Retro: week 49");
  await join(ana, links.edit, "Ana");
  await join(ben, links.edit, "Ben");
  await addNote(ana, "Fewer *meetings*", { x: 200, y: 200 });
  await addNote(ana, "Pair more", { x: 500, y: 200 });
  await noteWith(ben, "Pair more").getByRole("button", { name: /^Vote/ }).click();
  await expect(noteWith(ana, "Pair more").getByLabel(/1 vote\b/)).toBeVisible();

  const download = ana.waitForEvent("download");
  await ana.getByRole("button", { name: "Export" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("retro-week-49.md");
  const markdown = await readFile(await file.path(), "utf8");

  expect(markdown).toContain("# Retro\\: week 49");
  expect(markdown).toContain("## Yellow (2 notes)");
  // AC1: most voted first, with author and votes; AC2: text cannot become Markdown.
  expect(markdown.indexOf("Pair more")).toBeLessThan(markdown.indexOf("Fewer"));
  expect(markdown).toContain("— Ana, 1 vote");
  expect(markdown).toContain("Fewer \\*meetings\\*");
});

test("the facilitator locks, unlocks and deletes the board for everyone (US-11)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const links = await createAndJoin(ana, "Closing time", "Ana");
  await join(ben, links.edit, "Ben");
  // Only the browser that created the board holds the key.
  await expect(ben.getByRole("button", { name: "Lock" })).toHaveCount(0);

  // AC1: locked at once for everyone, and unlocked again.
  await ana.getByRole("button", { name: "Lock" }).click();
  await expect(ben.getByText(/The facilitator locked this board/)).toBeVisible();
  await expect(ben.getByRole("button", { name: "Add note" })).toHaveCount(0);
  await ben.getByLabel("Board", { exact: true }).dblclick({ position: { x: 300, y: 300 } });
  await expect(ben.getByRole("article")).toHaveCount(0);

  await ana.getByRole("button", { name: "Unlock" }).click();
  await expect(ben.getByText(/The facilitator locked this board/)).toHaveCount(0);
  await addNote(ben, "After the lock");
  await expect(noteWith(ana, "After the lock")).toBeVisible();

  // AC2: deleted for everyone, after a confirmation; the links stop working.
  ana.once("dialog", (dialog) => void dialog.accept());
  await ana.getByRole("button", { name: "Delete board" }).click();
  await expect(ben.getByRole("heading", { name: "This board was deleted" })).toBeVisible();
  await expect(ana.getByRole("heading", { name: "This board was deleted" })).toBeVisible();
  await ben.reload();
  await expect(ben.getByRole("heading", { name: "Board not found" })).toBeVisible();
});

test("an instance that crashes loses and doubles nothing; everyone carries on (US-12 AC2)", async ({
  browser,
}) => {
  const ana = await person(browser);
  const ben = await person(browser);
  const links = await createAndJoin(ana, "Failover", "Ana");
  await join(ben, links.edit, "Ben");
  await addNote(ana, "Before");
  await expect(noteWith(ben, "Before")).toBeVisible();

  // Each instance crashes in turn while both people keep adding notes, so whichever
  // instance each of them was on, they are moved at least once.
  for (const [i, port] of INSTANCE_PORTS.entries()) {
    const crashed = crash(port);
    await addNote(ana, `Ana ${String(i)}`, { x: 200 + 250 * i, y: 320 });
    await addNote(ben, `Ben ${String(i)}`, { x: 200 + 250 * i, y: 460 });
    await crashed;
  }

  for (const page of [ana, ben]) {
    await expect(page.getByRole("status")).toHaveText("Live");
    await expect(page.getByRole("article")).toHaveCount(5);
    for (const text of ["Before", "Ana 0", "Ben 0", "Ana 1", "Ben 1"]) {
      await expect(noteWith(page, text)).toHaveCount(1);
    }
  }
});
