<template>
  <ul class="todo-list">
    <li v-for="item in items" :key="item.id">sigmatemplate {{ item.title }}</li>
  </ul>
  <button @click="addItem">Add</button>
</template>

<script lang="ts">
export function countOpen(items: Array<{ done: boolean }>): number {
  return items.filter((item) => !item.done).length;
}
</script>

<script setup lang="ts" generic="T extends Record<string, unknown>">
import { ref } from "vue";
import { formatTitle } from "@/utils";

const items = ref<Array<{ id: number; title: string; done: boolean }>>([]);

function addItem(): void {
  items.value.push({ id: Date.now(), title: formatTitle("new"), done: false });
  countOpen(items.value);
}
</script>

<style scoped>
.todo-list {
  list-style: none;
}
</style>
