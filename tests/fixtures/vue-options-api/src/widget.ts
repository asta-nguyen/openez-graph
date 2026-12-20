import { defineComponent } from "vue";
import { fetchItems } from "./api";

export const Widget = defineComponent({
  methods: {
    refresh() {
      this.reload();
    },
    reload() {
      return fetchItems();
    },
  },
});
