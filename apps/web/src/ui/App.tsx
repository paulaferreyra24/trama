import { LIMITS } from "@trama/board";

export function App() {
  return (
    <main className="landing">
      <h1>Trama</h1>
      <p>
        A realtime board for retrospectives and brainstorms. Open a link, pick a name and add sticky
        notes with up to {LIMITS.participantsPerBoard} people at once.
      </p>
      <p className="muted">Boards arrive in the next milestones.</p>
    </main>
  );
}
