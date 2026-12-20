<template>
  <section>
    <Child @ping="onPing" :label="format(title)" />
    <child-item v-for="item in items" :key="item">{{ shout(item) }}</child-item>
    <Transition><p>{{ title.toUpperCase() }}</p></Transition>
  </section>
</template>

<script setup lang="ts">
import Child from "./Child.vue";
import ChildItem from "./ChildItem.vue";
import { format } from "../utils";

const title = "Hello";
const items = ["a", "b"];

function onPing(): void {}

function shout(text: string): string {
  return `${text}!`;
}
</script>
