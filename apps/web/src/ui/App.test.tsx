import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BoardSession } from "../sync/session.ts";
import { FakeServer } from "../sync/testing/fake-server.ts";
import { App } from "./App.tsx";
import { BoardView } from "./BoardView.tsx";
import { NameForm } from "./NameForm.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.pushState(null, "", "/");
  localStorage.clear();
});

function respond(status: number, body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status }))),
  );
}

describe("App", () => {
  it("offers to create a board on the home page", () => {
    render(<App />);

    expect(screen.getByRole("heading", { name: "Think together on one board" })).toBeDefined();
    expect(screen.getByText(/up to 50 people at once/)).toBeDefined();
  });

  it("says when an address leads nowhere", () => {
    window.history.pushState(null, "", "/nothing");
    render(<App />);

    expect(screen.getByRole("heading", { name: "Page not found" })).toBeDefined();
  });

  it("answers a wrong link like a missing board (US-01 AC3)", async () => {
    respond(404, { error: "not-found" });
    window.history.pushState(null, "", "/b/b1#wrong");
    render(<App />);

    expect(await screen.findByRole("heading", { name: "Board not found" })).toBeDefined();
  });
});

describe("Home", () => {
  it("creates a board, shows both links and keeps the facilitator key (US-01)", async () => {
    respond(201, {
      id: "b1",
      title: "Retro",
      editSecret: "edit-secret",
      viewSecret: "view-secret",
      facilitatorKey: "key",
    });
    render(<App />);

    fireEvent.change(screen.getByLabelText("Board title"), { target: { value: "Retro" } });
    fireEvent.click(screen.getByRole("button", { name: "Create board" }));

    expect(await screen.findByRole("heading", { name: "Retro is ready" })).toBeDefined();
    expect(screen.getByLabelText<HTMLInputElement>(/Edit link/).value).toMatch(
      /\/b\/b1#edit-secret$/,
    );
    expect(screen.getByLabelText<HTMLInputElement>(/View link/).value).toMatch(
      /\/b\/b1#view-secret$/,
    );
    expect(localStorage.getItem("trama.facilitator.b1")).toBe("key");
  });

  it("explains the hourly limit (US-01 AC4)", async () => {
    respond(429, { error: "too-many" });
    render(<App />);

    fireEvent.change(screen.getByLabelText("Board title"), { target: { value: "Retro" } });
    fireEvent.click(screen.getByRole("button", { name: "Create board" }));

    expect((await screen.findByRole("alert")).textContent).toMatch(/10 boards in the last hour/);
  });

  it("opens a demo board and shows its links (US-13)", async () => {
    respond(201, {
      id: "d1",
      title: "Sprint 42 retro (demo)",
      editSecret: "edit-secret",
      viewSecret: "view-secret",
      facilitatorKey: "key",
    });
    render(<App />);

    fireEvent.click(screen.getByRole("button", { name: "Try a demo board" }));

    expect(
      await screen.findByRole("heading", { name: "Sprint 42 retro (demo) is ready" }),
    ).toBeDefined();
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe("/api/boards/demo");
    expect(localStorage.getItem("trama.facilitator.d1")).toBe("key");
  });

  it("does not offer to create a board without a title", () => {
    render(<App />);

    fireEvent.change(screen.getByLabelText("Board title"), { target: { value: "   " } });

    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create board" }).disabled).toBe(
      true,
    );
  });
});

describe("NameForm", () => {
  it("accepts a name of 1 to 30 characters (US-02 AC1)", () => {
    const done = vi.fn();
    render(<NameForm title="Retro" role="edit" onDone={done} />);
    const join = screen.getByRole<HTMLButtonElement>("button", { name: "Join the board" });

    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "x".repeat(31) } });
    expect(join.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Your name"), { target: { value: "  Ana  " } });
    fireEvent.click(join);
    expect(done).toHaveBeenCalledWith("Ana");
  });
});

describe("BoardView", () => {
  let server: FakeServer;
  let session: BoardSession;

  beforeEach(() => {
    server = new FakeServer();
  });

  afterEach(() => {
    session.stop();
  });

  function show(role: "edit" | "view" = "edit"): void {
    server.role = role;
    session = new BoardSession({
      board: "b1",
      secret: "s",
      me: { id: "ana", name: "Ana" },
      clientId: "ana-tab",
      connect: server.connect,
    });
    render(<BoardView session={session} />);
    act(() => {
      session.start();
      server.last.open();
      server.process();
    });
  }

  /** Ben, on an edit link, adds a note. */
  function addFromServer(id: string, text: string): void {
    const role = server.role;
    server.role = "edit";
    const other = new BoardSession({
      board: "b1",
      secret: "s",
      me: { id: "ben", name: "Ben" },
      clientId: "ben-tab",
      connect: server.connect,
    });
    act(() => {
      other.start();
      server.last.open();
      server.process();
      other.do({ type: "note.create", id, x: 10, y: 10, text, color: "pink" });
      server.process();
    });
    other.stop();
    server.role = role;
  }

  it("shows the board live with its title", () => {
    show();
    addFromServer("n1", "From Ben");

    expect(screen.getByRole("heading", { name: "Retro" })).toBeDefined();
    expect(screen.getByRole("status").textContent).toBe("Live");
    expect(screen.getByRole("article", { name: "Note by Ben" }).textContent).toContain("From Ben");
  });

  it("adds a note, opens it for typing, and sends the text when done (US-03)", () => {
    show();

    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const text = screen.getByLabelText("Note text");
    fireEvent.change(text, { target: { value: "  Ship it  " } });
    fireEvent.keyDown(text, { key: "Enter", ctrlKey: true });
    act(() => {
      server.process();
    });

    expect(screen.getByRole("article", { name: "Note by Ana" }).textContent).toContain("Ship it");
    expect([...server.state.board.notes.values()].map((note) => note.text)).toEqual(["Ship it"]);
  });

  it("cancels typing with Escape", () => {
    show();
    addFromServer("n1", "Keep me");

    fireEvent.doubleClick(screen.getByRole("article", { name: "Note by Ben" }));
    fireEvent.change(screen.getByLabelText("Note text"), { target: { value: "Changed" } });
    fireEvent.keyDown(screen.getByLabelText("Note text"), { key: "Escape" });

    expect(screen.getByRole("article", { name: "Note by Ben" }).textContent).toContain("Keep me");
    expect(session.state.pending).toBe(0);
  });

  it("recolors and deletes a note", () => {
    show();
    addFromServer("n1", "x");

    fireEvent.click(screen.getByRole("button", { name: "Make it green" }));
    expect(session.state.board.notes.get("n1")?.color).toBe("green");

    fireEvent.click(screen.getByRole("button", { name: "Delete note" }));
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("hides every editing control on a view link (US-02 AC3)", () => {
    show("view");
    addFromServer("n1", "Watch only");

    expect(screen.getByText("View only")).toBeDefined();
    expect(screen.queryByRole("button", { name: "Add note" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete note" })).toBeNull();
    fireEvent.doubleClick(screen.getByRole("article"));
    expect(screen.queryByLabelText("Note text")).toBeNull();
  });

  it("says it is offline and how many changes wait (US-06 AC1)", () => {
    show();
    act(() => {
      server.last.cut();
    });

    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    fireEvent.keyDown(screen.getByLabelText("Note text"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    fireEvent.keyDown(screen.getByLabelText("Note text"), { key: "Escape" });

    expect(screen.getByRole("status").textContent).toBe("Offline");
    expect(screen.getByRole("alert").textContent).toMatch(/2 changes are waiting/);
  });

  it("asks before closing the tab while changes wait (US-06 AC4)", () => {
    show();
    act(() => {
      server.last.cut();
    });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));

    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
  });

  // Rendering 500 notes in jsdom takes seconds: past Vitest's 5 s default on slower CI runners.
  it("refuses a note past the board's limit with a message (US-03 AC4)", () => {
    show();
    act(() => {
      for (let i = 0; i < 500; i++) {
        session.do({
          type: "note.create",
          id: `n${String(i)}`,
          x: 0,
          y: 0,
          text: "",
          color: "blue",
        });
      }
      server.process();
    });

    fireEvent.click(screen.getByRole("button", { name: "Add note" }));

    expect(screen.getByText("This board is full: it holds at most 500 notes.")).toBeDefined();
    expect(screen.queryByLabelText("Note text")).toBeNull();
    expect(session.state.board.notes.size).toBe(500);
  }, 20_000);

  it("shows who is here, where they point and who is typing in which note (US-07)", () => {
    const ben = { id: "ben", name: "Ben" };
    server.people = [{ clientId: "ben-tab", person: ben, cursor: { x: 40, y: 50 }, editing: null }];
    show();
    const mine = server.last;
    addFromServer("n1", "Plan");

    act(() => {
      mine.deliver({
        type: "presence",
        clientId: "ben-tab",
        person: ben,
        cursor: { x: 60, y: 70 },
        editing: "n1",
      });
    });

    expect(screen.getByRole("list", { name: "On this board: Ana (you), Ben" })).toBeDefined();
    expect(screen.getByRole("article", { name: "Note by Ben" }).textContent).toContain(
      "Ben is typing…",
    );
    const cursor = document.querySelector<HTMLElement>(".cursor");
    expect(cursor?.textContent).toBe("Ben");
    expect(cursor?.style.transform).toBe("translate(60px, 70px)");

    act(() => {
      mine.deliver({ type: "left", clientId: "ben-tab" });
    });
    expect(screen.getByRole("list", { name: "On this board: Ana (you)" })).toBeDefined();
    expect(document.querySelector(".cursor")).toBeNull();
  });

  it("tells the others where I point and which note I type in", () => {
    show();

    fireEvent.pointerMove(screen.getByLabelText("Board"), { clientX: 30, clientY: 40 });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    act(() => {
      server.process();
    });

    const id = [...session.state.board.notes.keys()][0];
    expect(server.last.presence).toEqual([
      { cursor: { x: 30, y: 40 }, editing: null },
      { cursor: { x: 30, y: 40 }, editing: id },
    ]);
  });

  it("gives a note my vote and takes it back (US-08 AC1)", () => {
    show();
    addFromServer("n1", "Plan");

    fireEvent.click(screen.getByRole("button", { name: "Vote (0 votes)" }));
    act(() => {
      server.process();
    });
    expect(server.state.board.notes.get("n1")?.votes).toEqual(["ana"]);

    fireEvent.click(screen.getByRole("button", { name: "Take back my vote (1 vote)" }));
    act(() => {
      server.process();
    });
    expect(server.state.board.notes.get("n1")?.votes).toEqual([]);
  });

  it("shows votes on a view link without letting it vote", () => {
    show("view");
    addFromServer("n1", "Plan");

    expect(screen.queryByRole("button", { name: /vote/i })).toBeNull();
  });

  it("downloads the board as Markdown (US-10)", async () => {
    const files: Blob[] = [];
    vi.stubGlobal("URL", {
      createObjectURL: (blob: Blob) => {
        files.push(blob);
        return "blob:board";
      },
      revokeObjectURL: vi.fn(),
    });
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    show();
    addFromServer("n1", "Ship *it*");

    fireEvent.click(screen.getByRole("button", { name: "Export" }));

    expect(click).toHaveBeenCalledOnce();
    expect(click.mock.contexts[0]).toMatchObject({ download: "retro.md" });
    const markdown = await files[0]?.text();
    expect(markdown).toContain("# Retro");
    expect(markdown).toContain("Ship \\*it\\*");
    click.mockRestore();
  });

  it("undoes with Ctrl+Z and redoes with Ctrl+Shift+Z, but not while typing (US-09 AC1)", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    const text = screen.getByLabelText("Note text");

    fireEvent.keyDown(text, { key: "z", ctrlKey: true });
    expect(session.state.board.notes.size).toBe(1);

    fireEvent.keyDown(text, { key: "Escape" });
    act(() => {
      fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    });
    expect(screen.queryByRole("article")).toBeNull();

    act(() => {
      fireEvent.keyDown(window, { key: "Z", ctrlKey: true, shiftKey: true });
    });
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Redo" }).disabled).toBe(true);
  });

  it("turns read-only for everyone while the board is locked (US-11 AC1)", () => {
    show();
    addFromServer("n1", "Plan");

    act(() => {
      server.connections[0]?.deliver({ type: "locked", locked: true });
    });

    expect(screen.getByText(/The facilitator locked this board/)).toBeDefined();
    expect(screen.queryByRole("button", { name: "Add note" })).toBeNull();
    expect(screen.queryByRole("button", { name: /vote/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Lock" })).toBeNull();
  });

  it("gives the facilitator lock, unlock and delete, and asks before deleting", async () => {
    const facilitator = {
      lock: vi.fn(() => Promise.resolve("ok" as const)),
      remove: vi.fn(() => Promise.resolve("network" as const)),
    };
    server.role = "edit";
    session = new BoardSession({
      board: "b1",
      secret: "s",
      me: { id: "ana", name: "Ana" },
      clientId: "ana-tab",
      connect: server.connect,
    });
    render(<BoardView session={session} facilitator={facilitator} />);
    act(() => {
      session.start();
      server.last.open();
      server.process();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Lock" }));
      await Promise.resolve();
    });
    expect(facilitator.lock).toHaveBeenCalledWith(true);

    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    fireEvent.click(screen.getByRole("button", { name: "Delete board" }));
    expect(confirm).toHaveBeenCalledOnce();
    expect(facilitator.remove).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "Delete board" }));
    expect(facilitator.remove).toHaveBeenCalledOnce();
    expect(await screen.findByText(/Could not delete the board/)).toBeDefined();
  });

  it("says the board was deleted (US-11 AC2)", () => {
    show();

    act(() => {
      server.last.fail("deleted");
    });

    expect(screen.getByRole("heading", { name: "This board was deleted" })).toBeDefined();
  });

  it("shows why a board cannot be opened", () => {
    server.refuse = "room-full";
    show();

    expect(screen.getByRole("heading", { name: "This board is full" })).toBeDefined();
  });
});
