const { createMarketplaceBrowserHost, resolveListing } = require('./marketplace-browser-host');
const { isOpenableUrl } = require('./marketplace-egress-guard');
const { classifyListingUrl, siteById } = require('./marketplace-sites');
const { parseArgs: parseGoofishArgs, runGoofishSearchTask } = require('./collect-goofish-search-explorer');
const { parseArgs: parseFacebookArgs, runFacebookCollectTask } = require('./collect-marketplace-homepage');

const COLLECTORS = {
  goofish: { parseArgs: parseGoofishArgs, runTask: runGoofishSearchTask },
  facebook: { parseArgs: parseFacebookArgs, runTask: runFacebookCollectTask },
};
const BLOCKED_STOP_REASONS = new Set(['browser_crashed', 'challenge', 'access_blocked', 'auth_required', 'no_results_signed_out']);

function createMarketplaceTaskBrowser({
  site = 'goofish',
  runTask = COLLECTORS[site]?.runTask,
  parseArgs = COLLECTORS[site]?.parseArgs,
  capture,
  ...options
}) {
  const adapter = siteById(site);
  if (!adapter || !runTask || !parseArgs) throw new Error('Unsupported marketplace browser adapter.');
  return createMarketplaceBrowserHost({
    ...options,
    site,
    locale: adapter.locale,
    prepareJob(job) {
      if (job?.kind === 'collect_search_results') {
        const args = parseArgs(job.args);
        return async (context) => {
          const result = await runTask(context, args);
          const reason = result.cycleSummary.collectionStats.stopReason;
          if (String(reason).split(',').some((part) => BLOCKED_STOP_REASONS.has(part))) {
            throw Object.assign(new Error(`${adapter.label} collect stopped: ${reason}`), { collectorStopReason: reason });
          }
          return result;
        };
      }
      if (job?.kind === 'resolve_backlog_listing') {
        const listing = job.listing;
        const listingSite = isOpenableUrl(listing?.href) && classifyListingUrl(listing.href);
        if (listingSite?.type !== 'detail') {
          throw Object.assign(new Error('Expected a supported marketplace listing URL.'), { code: 'DETAIL_INACCESSIBLE' });
        }
        const captureDetail = capture || siteById(listingSite.site).captureDetail;
        return (context) => resolveListing(context, listing, captureDetail);
      }
      throw new Error('Unsupported marketplace browser job.');
    },
  });
}

module.exports = { createMarketplaceTaskBrowser };
