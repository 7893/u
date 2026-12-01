/** Shared workspace session, selection, and delivery state. */
export const appState = {
  role: "friend",
  activeSpace: "default",
  spaces: [],
  manifestData: null,
  downloadCounts: {},
  inboxReceipts: [],
  activeTab: "all",
  searchQuery: "",
  selectedFiles: new Map(),
  selectedInboxFiles: new Map(),
  authEpoch: 0,
  onSessionExpired: null,
};

export function spaceQuerySuffix(spaceId = appState.activeSpace) {
  if (appState.role === "admin" && spaceId) {
    return `?space=${encodeURIComponent(spaceId)}`;
  }
  return "";
}

export function selectionKey(item) {
  return `${item.kind}:${item.path}`;
}

export function getSelectedItems() {
  return Array.from(appState.selectedFiles.values());
}

export function getSelectedInboxItems() {
  return Array.from(appState.selectedInboxFiles.values());
}

export function setAuthContext(payload) {
  if (!payload || typeof payload !== "object") return;
  appState.role = payload.role === "admin" ? "admin" : "friend";
  appState.spaces = Array.isArray(payload.spaces) ? payload.spaces : [];
  if (payload.space) {
    appState.activeSpace = payload.space;
  } else if (appState.spaces.length) {
    appState.activeSpace = appState.spaces[0].id;
  }
}

export function resetWorkspaceState() {
  appState.authEpoch += 1;
  appState.manifestData = null;
  appState.downloadCounts = {};
  appState.inboxReceipts = [];
  appState.activeTab = "all";
  appState.searchQuery = "";
  appState.selectedFiles.clear();
  appState.selectedInboxFiles.clear();
}
