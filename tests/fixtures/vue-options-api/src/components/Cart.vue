<template>
  <button @click="addItem">Add</button>
</template>

<script>
import { fetchItems, save } from "../api";

export default {
  name: "Cart",
  data() {
    return { items: [], user: { name: "" } };
  },
  computed: {
    total() {
      return this.count();
    },
    label: {
      get() {
        return this.describe();
      },
      set(value) {
        this.rename(value);
      },
    },
  },
  watch: {
    items() {
      this.persist();
    },
    "user.name": {
      handler() {
        this.persist();
      },
      deep: true,
    },
  },
  async mounted() {
    this.items = await fetchItems();
  },
  methods: {
    count() {
      return this.items.length;
    },
    describe() {
      return `${this.total} items`;
    },
    persist() {
      save(this.items);
    },
    save() {
      this.persist();
    },
    rename(value) {
      this.user.name = value;
    },
  },
};
</script>
