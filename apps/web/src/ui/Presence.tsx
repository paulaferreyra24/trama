import type { Author, ClientId } from "@trama/board";
import type { Presence } from "@trama/protocol";
import { colorOf } from "./people.ts";

const MAX_SHOWN = 6;

/** Who is on the board: a dot per person, me first (US-07 AC1). */
export function PeopleList(props: { people: readonly Author[]; me: Author }) {
  const { people, me } = props;
  const shown = people.slice(0, MAX_SHOWN);
  const names = people.map((person) =>
    person.id === me.id ? `${person.name} (you)` : person.name,
  );
  return (
    <ul
      className="people"
      aria-label={`On this board: ${names.join(", ")}`}
      title={names.join(", ")}
    >
      {shown.map((person) => (
        <li
          key={person.id}
          className="person"
          style={{ background: colorOf(person.id) }}
          aria-label={person.id === me.id ? `${person.name} (you)` : person.name}
        >
          {initialOf(person.name)}
        </li>
      ))}
      {people.length > shown.length && (
        <li className="person more">+{people.length - shown.length}</li>
      )}
    </ul>
  );
}

/** Other people's pointers on the surface, with their names (US-07 AC2). */
export function Cursors(props: { people: ReadonlyMap<ClientId, Presence> }) {
  return (
    <>
      {[...props.people.values()].map((presence) =>
        presence.cursor === null ? null : (
          <div
            key={presence.clientId}
            className="cursor"
            style={{
              transform: `translate(${String(presence.cursor.x)}px, ${String(presence.cursor.y)}px)`,
              color: colorOf(presence.person.id),
            }}
            aria-hidden="true"
          >
            <svg width="16" height="20" viewBox="0 0 16 20">
              <path
                d="M1 1 L1 16 L5 12 L8 19 L11 18 L8 11 L14 11 Z"
                fill="currentColor"
                stroke="#fff"
              />
            </svg>
            <span className="cursor-name" style={{ background: colorOf(presence.person.id) }}>
              {presence.person.name}
            </span>
          </div>
        ),
      )}
    </>
  );
}

function initialOf(name: string): string {
  const first = new Intl.Segmenter().segment(name.trim())[Symbol.iterator]().next();
  return first.done === true ? "?" : first.value.segment.toUpperCase();
}
