import { countOpen } from "./components/TodoList.vue";

export function legacyCount() {
  return countOpen([]);
}
