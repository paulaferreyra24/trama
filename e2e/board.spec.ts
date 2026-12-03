/**
 * Several people, each in their own browser context, on one board served by the real server
 * and PostgreSQL (CLAUDE.md §4). Connections are cut and answers dropped on purpose with
 * `routeWebSocket`, so US-06 is tested the way it happens: on the wire.
 */
import {
  type Browser,
  type Locator,
  type Page,
  type WebSocketRoute,
  expect,
  test,
} from "@playwright/test";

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

/** A person's network, which the test can cut, restore, or make lose the server's answers. */
class Network {
  online = true;
  loseAnswers = false;
  readonly #open: { page: WebSocketRoute; server: WebSocketRoute }[] = [];

  async attach(page: Page): Promise<void> {
    await page.routeWebSocket(/\/ws$/u, (socket) => {
      if (!this.online) {
        void socket.close();
        return;
      }
      const server = socket.connectToServer();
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
  const links = await createBoard(ana, "Sprint 12 retro");
  await ana.getByRole("button", { name: "Open the board" }).click();
  await ana.getByLabel("Your name").fill("Ana");
  await ana.getByRole("button", { name: "Join the board" }).click();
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
