import { BoardPage } from "./BoardPage.tsx";
import { Home } from "./Home.tsx";
import { Message } from "./Message.tsx";
import { useRoute } from "./navigation.ts";

export function App() {
  const route = useRoute();
  switch (route.page) {
    case "home":
      return <Home />;
    case "board":
      // A new board or secret is a new page: nothing from the previous one is kept.
      return <BoardPage key={`${route.id}#${route.secret}`} id={route.id} secret={route.secret} />;
    case "not-found":
      return (
        <Message title="Page not found">
          This address does not lead anywhere. A board link looks like <code>/b/…#…</code>.
        </Message>
      );
  }
}
