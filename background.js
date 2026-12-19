// Clicking the toolbar icon (or pressing the shortcut) opens a side panel for *that tab only* and asks it
// to summarize the page. Each tab gets its own panel, so panels can be closed independently.
// Nothing runs on pages until then.

async function disableGlobalPanel() {
  // No window-wide panel: panels are enabled per tab when you click the icon.
  await chrome.sidePanel?.setOptions?.({ enabled: false }).catch(() => {});
  await chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: false }).catch(() => {});
}
chrome.runtime.onInstalled.addListener(() => {
  disableGlobalPanel();
  // Right-click menu: summarize selected text, or a link without opening it.
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'summarize-selection', title: 'Summarize selection', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'summarize-link', title: 'Summarize link', contexts: ['link'] });
  });
  chrome.storage.local.remove(['usage', 'modelHealth']); // leftovers from older versions
});
chrome.runtime.onStartup.addListener(disableGlobalPanel);

chrome.action.onClicked.addListener((tab) => openPanel(tab));

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id || tab.id < 0) return;
  if (info.menuItemId === 'summarize-selection' && info.selectionText) {
    openPanel(tab, { type: 'selection', text: info.selectionText, url: tab.url, title: `Selection from: ${tab.title || tab.url}` });
  } else if (info.menuItemId === 'summarize-link' && info.linkUrl) {
    openPanel(tab, { type: 'link', url: info.linkUrl });
  }
});

// source: what to summarize instead of the page (see summarize() in sidepanel.js)
function openPanel(tab, source = null) {
  const request = { tabId: tab.id, windowId: tab.windowId, ts: Date.now(), ...(source && { source }) };

  if (chrome.sidePanel?.open) {
    // Both calls go out immediately (no await) so open() still counts as a response to the click.
    chrome.sidePanel.setOptions({ tabId: tab.id, path: `sidepanel.html?tabId=${tab.id}`, enabled: true });
    chrome.sidePanel.open({ tabId: tab.id }).catch((err) => {
      console.warn('sidePanel.open failed, using a window instead', err);
      openFallbackWindow(tab);
    });
  } else {
    openFallbackWindow(tab);
  }

  // The tab's panel listens for this, both when it is already open and on startup.
  chrome.storage.session.set({ request });
}

// Forget a closed tab's unfinished summaries (so nothing tries to resume them).
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const all = await chrome.storage.session.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith('job:') && all[k]?.tabId === tabId);
  if (stale.length) await chrome.storage.session.remove(stale);
});

// If the browser doesn't support extension side panels, show the same UI in a small window.
function openFallbackWindow(tab) {
  chrome.windows.create({
    url: chrome.runtime.getURL(`sidepanel.html?tabId=${tab.id}`),
    type: 'popup',
    width: 480,
    height: 820,
  });
}
