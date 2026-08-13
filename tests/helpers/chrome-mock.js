export function createChromeMock(initial = {}) {
  const values = { ...initial };
  const downloads = [];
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
    downloads: {
      calls: downloads,
      async download(options) {
        downloads.push(options);
        return downloads.length;
      },
    },
    snapshot() {
      return { ...values };
    },
  };
}
