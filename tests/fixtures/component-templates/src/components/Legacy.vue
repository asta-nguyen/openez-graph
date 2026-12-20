<template>
  <button @click="save()">{{ total() }}</button>
</template>

<script>
export default {
  methods: {
    save() {},
    total() {
      return 1;
    },
  },
};
</script>
