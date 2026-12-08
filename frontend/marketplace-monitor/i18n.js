// t() for modules: the page's strings, set up by strings.js before any module runs.
// Where there are none (a module loaded on its own), the key comes back as it is.
export function t(key, vars = {}) {
  const strings = globalThis.MarketplaceStrings;
  return strings ? strings.t(key, vars) : String(key);
}
