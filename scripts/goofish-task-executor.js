const { createMarketplaceTaskBrowser } = require('./marketplace-browser-jobs');

// One-release compatibility for callers that pass collector args or a listing directly.
function createMarketplaceBrowserTaskExecutor(options) {
  const host = createMarketplaceTaskBrowser(options);
  return {
    ...host,
    run: (args) => host.run({ kind: 'collect_search_results', args }),
    resolve: (listing) => host.run({ kind: 'resolve_backlog_listing', listing }),
  };
}

module.exports = { createMarketplaceBrowserTaskExecutor, createGoofishTaskExecutor: createMarketplaceBrowserTaskExecutor };
