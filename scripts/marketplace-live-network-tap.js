'use strict';

// Passive network tap for the Live browser view. While the page lists a browser, this
// keeps a DevTools connection on each of its tabs and holds on to the API responses a
// site adapter asks for (sites.tapsResponse(url)): Goofish keeps its listings in API
// responses, not in the page, so "Collect this page" can read what the tab already loaded
// (every feed page scrolled so far) instead of reloading it.
//
// Nothing is sent to the page: Network.enable / Page.enable only, and response bodies are
// read after they arrived. What a tab holds is dropped when its main frame navigates to
// another document; on an in-page route change (pushState) only the last few seconds are
// kept, since the new route's first response may come just before the change is reported.

const DEFAULT_MAX_PER_TAB = 60;
const DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const ROUTE_CHANGE_GRACE_MS = 3000;

function createNetworkTap({ CdpConnection, fetchJson, wants, maxPerTab = DEFAULT_MAX_PER_TAB, maxBodyBytes = DEFAULT_MAX_BODY_BYTES, log = () => {} }) {
  const browsers = new Map(); // browser id -> { port, cdp, tabs: Map targetId -> tab, starting }

  function closeTab(entry, targetId) {
    const tab = entry.tabs.get(targetId);
    if (!tab) return;
    entry.tabs.delete(targetId);
    tab.cdp?.close();
  }

  async function attachTab(browserId, entry, targetInfo) {
    const targetId = targetInfo.targetId;
    if (entry.tabs.has(targetId) || entry.closed) return;
    const tab = { targetId, responses: [], pending: new Map(), cdp: null, url: targetInfo.url || '' };
    entry.tabs.set(targetId, tab);
    try {
      const cdp = new CdpConnection(`ws://127.0.0.1:${entry.port}/devtools/page/${targetId}`);
      tab.cdp = cdp;
      await cdp.open();
      cdp.on('close', () => { if (entry.tabs.get(targetId) === tab) entry.tabs.delete(targetId); });
      cdp.on('Network.responseReceived', ({ requestId, response, type }) => {
        if (type && !/^(XHR|Fetch|Script|Other)$/i.test(type)) return;
        if (!response?.url || !wants(response.url)) return;
        tab.pending.set(requestId, { url: response.url, status: response.status });
      });
      cdp.on('Network.loadingFailed', ({ requestId }) => tab.pending.delete(requestId));
      cdp.on('Network.loadingFinished', async ({ requestId, encodedDataLength }) => {
        const seen = tab.pending.get(requestId);
        if (!seen) return;
        tab.pending.delete(requestId);
        if (encodedDataLength > maxBodyBytes) return;
        try {
          const result = await cdp.send('Network.getResponseBody', { requestId });
          const body = result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body;
          if (body.length > maxBodyBytes) return;
          tab.responses.push({ url: seen.url, status: seen.status, body, at: Date.now() });
          if (tab.responses.length > maxPerTab) tab.responses.splice(0, tab.responses.length - maxPerTab);
        } catch { /* body gone (navigated away): nothing to keep */ }
      });
      cdp.on('Page.frameNavigated', ({ frame }) => {
        if (frame.parentId) return;
        tab.url = frame.url;
        tab.responses = []; // a new document starts empty
      });
      cdp.on('Page.navigatedWithinDocument', ({ frameId, url }) => {
        if (tab.mainFrameId && frameId !== tab.mainFrameId) return;
        tab.url = url;
        const since = Date.now() - ROUTE_CHANGE_GRACE_MS;
        tab.responses = tab.responses.filter((r) => r.at >= since);
      });
      await cdp.send('Page.enable');
      const tree = await cdp.send('Page.getFrameTree').catch(() => null);
      tab.mainFrameId = tree?.frameTree?.frame?.id || '';
      await cdp.send('Network.enable', { maxTotalBufferSize: 50 * 1024 * 1024, maxResourceBufferSize: maxBodyBytes });
    } catch (error) {
      closeTab(entry, targetId);
      log(`live_view_tap_attach_failed browser=${browserId} target=${targetId} error=${JSON.stringify(String(error?.message || error))}`);
    }
  }

  async function start(browserId, port) {
    const entry = { port, cdp: null, tabs: new Map(), closed: false };
    browsers.set(browserId, entry);
    try {
      const version = await fetchJson(`http://127.0.0.1:${port}/json/version`);
      const cdp = new CdpConnection(version.webSocketDebuggerUrl);
      entry.cdp = cdp;
      await cdp.open();
      cdp.on('close', () => stop(browserId, entry));
      cdp.on('Target.targetCreated', ({ targetInfo }) => { if (targetInfo.type === 'page') attachTab(browserId, entry, targetInfo); });
      cdp.on('Target.targetDestroyed', ({ targetId }) => closeTab(entry, targetId));
      await cdp.send('Target.setDiscoverTargets', { discover: true }); // reports the open tabs first
      log(`live_view_tap_started browser=${browserId}`);
    } catch (error) {
      stop(browserId, entry);
      log(`live_view_tap_failed browser=${browserId} error=${JSON.stringify(String(error?.message || error))}`);
    }
  }

  function stop(browserId, entry = browsers.get(browserId)) {
    if (!entry || entry.closed) return;
    entry.closed = true;
    if (browsers.get(browserId) === entry) browsers.delete(browserId);
    for (const targetId of [...entry.tabs.keys()]) closeTab(entry, targetId);
    entry.cdp?.close();
  }

  return {
    // Idempotent: called for every browser the live view lists.
    ensure(browserId, port) {
      const entry = browsers.get(browserId);
      if (entry && entry.port === port) return;
      if (entry) stop(browserId, entry);
      start(browserId, port);
    },
    // Browsers no longer listed are let go.
    retain(browserIds) {
      for (const id of [...browsers.keys()]) if (!browserIds.includes(id)) stop(id);
    },
    responses(browserId, targetId) {
      const tab = browsers.get(browserId)?.tabs.get(targetId);
      return tab ? tab.responses.slice() : [];
    },
    count(browserId, targetId) {
      const tab = browsers.get(browserId)?.tabs.get(targetId);
      return tab ? tab.responses.length : -1;
    },
    shutdown() {
      for (const id of [...browsers.keys()]) stop(id);
    },
  };
}

module.exports = { createNetworkTap, ROUTE_CHANGE_GRACE_MS };
