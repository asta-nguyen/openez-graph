import TodoList, { countOpen } from "./components/TodoList.vue";
import Counter from "./components/Counter.svelte";

export function mountApp(): number {
  return countOpen([]);
}

export const components = { TodoList, Counter };
