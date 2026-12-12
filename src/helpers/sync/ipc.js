const { createSyncService } = require("./service");
const { isFromWindow } = require("../ipcSender");
const actions = {
  "sync-move-start": "moveStart",
  "sync-move-answer": "moveAnswer",
  "sync-move-resume": "moveResume",
  "sync-move-cancel": "moveCancel",
  "sync-move-delete-source": "moveDeleteSource",
  "sync-move-dismiss": "moveDismiss",
  "sync-cloud-code": "requestCloudCode",
  "sync-cloud-verify": "verifyCloudCode",
  "sync-cloud-delete": "deleteCloud",
  "sync-get-status": "status",
  "sync-set-policy": "setPolicy",
  "sync-purge-history": "purgeHistory",
  "sync-start-browser-setup": "startBrowserSetup",
  "sync-start-setup": "startSetup",
  "sync-answer-setup": "answer",
  "sync-cancel-setup": "cancel",
  "sync-create-pairing-link": "createLink",
  "sync-preview-pairing-link": "preview",
  "sync-join-pairing-link": "join",
  "sync-list-devices": "listDevices",
  "sync-transcript-variant": "transcriptVariant",
  "sync-remove-device": "removeDevice",
  "sync-resume": "resume",
  "sync-turn-off": "turnOff",
  "sync-now": "syncNow",
};

function registerSyncIpc({ ipcMain, owners, service }) {
  for (const [channel, method] of Object.entries(actions)) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (!owners().some((win) => isFromWindow(event, win)))
        throw new Error("sync_window_required");
      try {
        return await service()[method](...args);
      } catch (error) {
        const code = error.code || error.message;
        const allowed = [
          "move_in_progress",
          "move_target_not_empty",
          "move_digest_mismatch",
          "move_conflict",
          "move_not_owner",
          "move_repair_needed",
          "move_unreachable",
          "confirmation_required",
          "account_delete_pending",
          "invalid_code",
          "invalid_email",
          "cooldown",
          "rate_limited",
          "enrollment_closed",
          "device_limit",
          "cloud_unconfigured",
          "invalid_token",
          "invalid_region",
          "unexpected_answer",
          "invalid_answer",
          "invalid_device",
          "binding_required",
          "binding_not_empty",
          "lock_pending",
          "setup_in_progress",
          "join_in_progress",
          "invalid_pairing_link",
          "invalid_invite",
          "invalid_project_url",
          "auth_refused",
          "refused_device",
          "rpc_refused",
          "paused",
          "network",
          "refresh_failed",
          "upgrade_needed",
          "conflict",
          "oauth_denied",
          "oauth_timeout",
          "oauth_state_mismatch",
          "oauth_cancelled",
          "ports_busy",
          "cancelled",
        ];
        throw new Error(allowed.includes(code) ? code : "sync_request_failed");
      }
    });
  }
}
function mainSync(handlers, ipcMain, notify) {
  const { net, clipboard, dialog, app, powerMonitor, BrowserWindow } = require("electron");
  let instance;
  const service = () =>
    (instance ||= createSyncService({
      cloud: (() => {
        const development = !app.isPackaged;
        let local = {};
        if (development) {
          try {
            local = require("dotenv").parse(
              require("node:fs").readFileSync(
                require("node:path").join(app.getAppPath(), ".env.local")
              )
            );
          } catch {
            /* Development configuration is optional. */
          }
        }
        return require("./setup/cloudConfig").cloudConfig(process.env, development, local);
      })(),
      database: handlers.databaseManager,
      isConversationBusy: (id) => handlers.isConversationBusy?.(id),
      getTutorialAssets: (note) => handlers.tutorialPublication.getTutorialAssets(note),
      cacheDir: require("node:path").join(app.getPath("userData"), "sync-attachments"),
      protocol: handlers.oauthProtocol,
      notify,
      online: () => net.isOnline(),
      powerMonitor,
      focusSource: app,
      hasWindow: () => BrowserWindow.getAllWindows().some((win) => win.isVisible()),
      onBrowserAuthorized() {
        const window = handlers.windowManager?.controlPanelWindow;
        if (window && !window.isDestroyed()) {
          window.show();
          window.focus();
        }
      },
      async promptToken() {
        const { i18nMain } = require("../i18nMain");
        const result = await dialog.showMessageBox({
          type: "question",
          message: i18nMain.t("sync.confirmToken"),
          detail: i18nMain.t("sync.tokenPurpose"),
          buttons: [i18nMain.t("sync.cancel"), i18nMain.t("sync.paste")],
          defaultId: 0,
          cancelId: 0,
        });
        if (result.response !== 1) throw new Error("cancelled");
        return clipboard.readText().trim();
      },
    }));
  service.conversationReleased = () => instance?.conversationReleased();
  registerSyncIpc({
    ipcMain,
    service,
    owners: () => [handlers.windowManager?.controlPanelWindow, handlers.windowManager?.mainWindow],
  });
  app?.once?.("will-quit", () => instance?.close());
  return service;
}
function startBoundSync(handlers) {
  const db = handlers.databaseManager.db;
  for (const table of ["sync_setup", "sync_binding"]) {
    if (
      db?.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table) &&
      db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()
    ) {
      handlers.syncService();
      break;
    }
  }
}
module.exports = { registerSyncIpc, mainSync, startBoundSync };
