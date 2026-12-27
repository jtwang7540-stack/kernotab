const MENU_ID = 'kernotab-explain';
// The side panel picks this up on load, or live via storage.onChanged if it's already open.
const PENDING_KEY = 'kernotab_pending_explain';

function setUp() {
  // Open the KernoTab side panel when the toolbar icon is clicked.
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((err) => console.error('KernoTab: setPanelBehavior failed', err));

  // Right-click on highlighted text -> "Explain with KernoTab".
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: 'Explain with KernoTab',
      contexts: ['selection'],
    });
  });
}

chrome.runtime.onInstalled.addListener(setUp);
chrome.runtime.onStartup.addListener(setUp);

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== MENU_ID) return;
  const text = (info.selectionText || '').trim();
  if (!text) return;

  // sidePanel.open() must run straight away, inside the click's user gesture (no await before it).
  const target = tab?.id != null && tab.id >= 0 ? { tabId: tab.id } : { windowId: tab?.windowId };
  if (target.tabId != null || target.windowId != null) {
    chrome.sidePanel.open(target).catch((err) => console.warn('KernoTab: could not open side panel', err));
  }

  chrome.storage.session
    .set({
      [PENDING_KEY]: {
        text,
        title: tab?.title || '',
        url: info.pageUrl || tab?.url || '',
        at: Date.now(), // makes every click a new value, so repeat selections still fire onChanged
      },
    })
    .catch((err) => console.error('KernoTab: could not pass the selection to the panel', err));
});
