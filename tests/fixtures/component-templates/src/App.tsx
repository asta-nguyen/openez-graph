import Parent from "./components/Parent.vue";
import * as Layout from "./Header";
import { Header } from "./Header";

function Footer() {
  return <footer />;
}

export function App() {
  return (
    <div>
      <Header />
      <Layout.Logo />
      <Parent />
      <Footer />
    </div>
  );
}
