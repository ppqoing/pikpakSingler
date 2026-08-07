export function createChromeMock(initial = {}) {
  const values = { ...initial };
  return {
    storage: {
      local: {
        async get(key) {
          return { [key]: values[key] };
        },
        async set(next) {
          Object.assign(values, next);
        },
        async remove(keys) {
          for (const key of keys) delete values[key];
        },
      },
    },
    snapshot() {
      return { ...values };
    },
  };
}
