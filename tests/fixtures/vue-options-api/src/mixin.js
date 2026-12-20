function track(event) {
  return event;
}

export default {
  methods: {
    notify() {
      track("notify");
    },
  },
};
