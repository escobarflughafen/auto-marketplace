'use strict';

// t(key, vars): the page's words, from the strings the server embedded in
// <script id="ui-strings"> (see scripts/marketplace-ui-strings.js). "{name}" in a string
// is filled from vars; a string with plural forms ({"one": ..., "other": ...}) picks its
// form from vars.count. A key with no string shows as the key itself, so a missing one is
// easy to spot. Plain scripts call window.t; modules import t from i18n.js. In Node (the
// tests) this file exports createMarketplaceStrings instead.
(function setUpStrings(root) {
  function createMarketplaceStrings({ lang = 'en', strings = {} } = {}) {
    let plurals;
    try {
      plurals = new Intl.PluralRules(lang);
    } catch {
      plurals = new Intl.PluralRules('en');
    }

    function lookup(key) {
      let value = strings;
      for (const part of String(key).split('.')) {
        if (!value || typeof value !== 'object' || !(part in value)) return undefined;
        value = value[part];
      }
      return value;
    }

    function t(key, vars = {}) {
      let value = lookup(key);
      if (value && typeof value === 'object') {
        value = value[plurals.select(Number(vars.count))] ?? value.other;
      }
      if (typeof value !== 'string') return String(key);
      return value.replace(/\{(\w+)\}/g, (whole, name) => (
        Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
      ));
    }

    return Object.freeze({ lang, strings, t });
  }

  if (typeof module === 'object' && module.exports) {
    module.exports = { createMarketplaceStrings };
    return;
  }
  let data = {};
  try {
    data = JSON.parse(root.document?.getElementById('ui-strings')?.textContent || '{}');
  } catch {
    data = {};
  }
  root.MarketplaceStrings = createMarketplaceStrings(data);
  root.t = root.MarketplaceStrings.t;
}(typeof globalThis === 'object' ? globalThis : this));
