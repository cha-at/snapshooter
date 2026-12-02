/**
 * The side panel is the extension's only UI, so clicking the toolbar icon
 * should open it. `openPanelOnActionClick` must be re-applied after an
 * extension update or browser restart, hence the repeated (cheap) calls.
 */
async function enablePanelOnActionClick() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (error) {
    console.warn('Could not enable side panel on action click:', error);
  }
}

chrome.runtime.onInstalled.addListener(enablePanelOnActionClick);
chrome.runtime.onStartup.addListener(enablePanelOnActionClick);
enablePanelOnActionClick();
