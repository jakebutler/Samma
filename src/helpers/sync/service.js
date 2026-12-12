const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { createMoveController } = require("./move");
const { createSyncEngine } = require("./engine");
const { createSyncSchema } = require("./localSchema");
const { createSessionTransport, createRealtimeSession } = require("./realtimeSession");
const { createTutorialAttachments, observeTutorials } = require("./tutorialAttachments");
const { createHttpTransport } = require("./transport/httpTransport");
const { readInventory, contentHash } = require("./inventory");
const { canonicalJson } = require("./canonicalJson");
const { loadMigrations, applyMigrations } = require("./setup/migrationRunner");
const { createSetup } = require("./setup/setup");
const { createSecretStore, createPatGrant } = require("./setup/secretStore");
const { createManagementApi } = require("./setup/managementApi");
const { verifyBackend } = require("./setup/verify");
const { parsePairing, encodePairing } = require("./setup/pairing");
const { isUuid } = require("./ids");
const { importable: adapters } = require("./adapters");
const { ATTACHMENTS_SCHEMA_VERSION } = require("./attachments");
const accountEntities = require("./accountEntities");
const { historyEnabled } = require("./policy");
const { createPullSchedule } = require("./pullSchedule");

function createSyncService({
  database,
  getTutorialAssets,
  cacheDir,
  attachments,
  protocol,
  notify,
  online = () => true,
  timers = globalThis,
  now = () => Date.now(),
  powerMonitor,
  focusSource,
  hasWindow = () => true,
  makeRealtime,
  promptToken,
  onBrowserAuthorized = () => {},
  createOAuth = require("./setup/supabaseOAuth").createSupabaseOAuth,
  management = (accessToken) => createManagementApi({ accessToken }),
  makeTransport = createSessionTransport,
  cloud = require("./setup/cloudConfig").cloudConfig(),
  secretCrypto,
  writerIdStore = {
    get(key) {
      const { Entry } = require("@napi-rs/keyring");
      return new Entry(
        "Samma sync writer",
        createHash("sha256").update(key).digest("hex")
      ).getPassword();
    },
    set(key, value) {
      const { Entry } = require("@napi-rs/keyring");
      new Entry("Samma sync writer", createHash("sha256").update(key).digest("hex")).setPassword(
        value
      );
    },
  },
  makeEngine = createSyncEngine,
  isConversationBusy,
  payloadKinds,
  purgeAttachments,
  verify = verifyBackend,
}) {
  const db = database.db;
  const deviceName =
    require("node:os")
      .hostname()
      .replace(/\.local$/i, "")
      .slice(0, 200) || "Mac";
  const secret = createSecretStore(db, secretCrypto);
  createSyncSchema(database);
  const pat = createPatGrant(secret("management"));
  const refreshStore = secret("management-oauth");
  let oauth = createOAuth({ refreshStore });
  const activeGrant = () => (refreshStore.get() ? oauth : pat);
  const grant = {
    getAccessToken: () => activeGrant().getAccessToken(),
    revoke: () => activeGrant().revoke(),
  };
  let browserAttempt,
    otpEmail,
    resendAt = 0;
  const migrations = loadMigrations(path.resolve(__dirname, "../../../resources/sync/migrations"));
  // Version 6 adds a device-list display field. Existing version 5 libraries can still sync.
  const requiredSchema = 5;
  const current = () => db.prepare("SELECT * FROM sync_binding").get();
  let tutorials;
  function tutorialSync(binding, backend = JSON.parse(binding?.backend || "{}")) {
    if (
      !getTutorialAssets ||
      binding?.state !== "active" ||
      binding.account_id !== database.activeAccountId ||
      !(backend?.migrationVersion >= ATTACHMENTS_SCHEMA_VERSION)
    )
      return null;
    return (tutorials ||= createTutorialAttachments({
      database,
      attachments: attachments || require("./attachments"),
      getTutorialAssets,
      cacheDir,
      current: () => (leaving || stopped ? null : current()),
    }));
  }
  let sessionGeneration = 0;
  const client = (backend, sessionKey = "device-session", onAccessToken) => {
    const generation = sessionGeneration;
    const session = secret(sessionKey);
    return makeTransport({
      ...backend,
      appVersion: require("../../../package.json").version,
      minSchemaVersion: requiredSchema,
      onAccessToken,
      sessions: {
        get: () => (generation === sessionGeneration ? session.get() : null),
        set(value) {
          if (generation !== sessionGeneration) throw new Error("binding_required");
          session.set(value);
        },
      },
    });
  };
  let engine,
    device,
    realtime,
    timer,
    worker,
    setupTimer,
    retryAt = 0,
    failures = 0,
    lastCheck = 0,
    lastSynced = 0,
    leaving = false,
    busy = false;
  let state = "idle",
    reason = null,
    stopped = false;
  // The receipt participates in the same SQLite transaction as the adapter write.
  db.exec(
    "CREATE TEMP TABLE IF NOT EXISTS sync_remote_applied (id TEXT PRIMARY KEY, entity TEXT NOT NULL)"
  );
  const rememberApply = db.prepare(
    "INSERT OR REPLACE INTO temp.sync_remote_applied(id,entity) VALUES(?,?)"
  );
  // Transport errors can include arbitrary server details. Expose only known reason categories.
  function summarizeHolds(info) {
    const summary = {};
    for (const reasons of [info?.heldReasons, info?.inboxReasons]) {
      for (const [code, count] of Object.entries(reasons || {})) {
        if (code === "policy_paused") continue;
        let category = "review";
        if (["request_too_large", "batch_too_large", "item_too_large", "too_large"].includes(code))
          category = "size";
        else if (["blob_missing", "blob_upload_incomplete", "missing_blob"].includes(code))
          category = "attachment";
        else if (["missing_parent", "folder_graph", "awaiting_ack"].includes(code))
          category = "dependency";
        else if (["unknown_entity", "invalid_local_fields", "invalid_request"].includes(code))
          category = "format";
        summary[category] = (summary[category] || 0) + count;
      }
    }
    return summary;
  }
  function status() {
    const info = engine?.status();
    const suspended = info?.state === "suspended";
    const progress = setup.progress();
    const denied = progress?.errorCode === "verification_failed";
    const binding = current();
    let backend;
    try {
      backend = JSON.parse(binding?.backend || "{}") || {};
    } catch {
      backend = {};
    }
    const projectRef = /^https:\/\/([a-z0-9-]+)\.supabase\.co\/?$/.exec(backend.url)?.[1];
    const safety =
      binding &&
      db
        .prepare(
          `
      SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE s.seq > 0 AND s.deleted=0
        AND d.item_id IS NULL AND i.item_id IS NULL AND m.item_id NOT IN (
          SELECT json_extract(j.value,'$.id') FROM sync_ops o,json_each(o.items) j WHERE o.state <> 'done')) AS saved
      FROM sync_membership m LEFT JOIN sync_shadow s USING(entity,item_id)
      LEFT JOIN sync_dirty d USING(entity,item_id) LEFT JOIN sync_inbox i USING(entity,item_id)
      WHERE m.library_id=? AND d.held_reason IS NOT 'policy_paused'`
        )
        .get(binding.library_id);
    return {
      cloudAvailable: !!cloud,
      oauthAvailable: oauth.available,
      library: binding
        ? {
            name: backend.libraryName,
            cloud: backend.mode === "cloud",
            cloudOwner: !!backend.cloudOwner,
            projectRef: backend.mode === "cloud" ? undefined : projectRef,
            deviceId: binding.device_id,
            dictationHistory: historyEnabled(binding),
            policyRev: binding.policy_rev,
            region: backend.region || null,
          }
        : null,
      lastSynced: lastSynced || null,
      pairingAvailable: !!db.prepare("SELECT 1 FROM sync_secrets WHERE name='pair-link'").get(),
      safety: safety || null,
      attachmentStatus: tutorialSync(binding, backend)?.status(backend) ?? null,
      state: suspended || denied ? "needs_action" : state,
      reason: suspended ? "suspended" : denied ? "verification_failed" : reason,
      pending: info
        ? db
            .prepare(
              `SELECT COUNT(*) AS n FROM (
        SELECT item_id FROM sync_dirty WHERE held_reason IS NULL
        UNION SELECT json_extract(j.value,'$.id') FROM sync_ops o,json_each(o.items) j WHERE o.state<>'done'
      )`
            )
            .get().n
        : 0,
      heldReasons: summarizeHolds(info),
      held: (info?.held || 0) - (info?.policyPaused || 0) + (info?.inbox || 0),
      policyPaused: info?.policyPaused || 0,
      purgingHistory: !!info?.purgingHistory,
      setup: progress,
      move: move.status(),
    };
  }
  const changed = () => notify("sync-status-changed", status());
  function attach(binding) {
    realtime = createRealtimeSession({
      binding,
      makeRealtime,
      active: () => !stopped && !leaving && current()?.state === "active",
      wake: () => schedule(0),
    });
    device = client(binding.backend, "device-session", realtime.onAccessToken);
    engine = makeEngine({
      db: database,
      transport: device,
      binding,
      writerIdStore,
      isConversationBusy,
      onRemoteApply: (entity, id) => {
        if (adapters[entity]) rememberApply.run(id, entity);
      },
    });
  }
  function flush() {
    const b = current();
    if (b?.state === "active")
      for (const { id, entity } of db.prepare("SELECT * FROM temp.sync_remote_applied").all()) {
        if (accountEntities.entities[entity]) {
          notify(entity + "-synced", { itemId: id, origin: "remote" });
          continue;
        }
        const row = adapters[entity].readRow(db, id);
        if (row && row.account_id === b.account_id && row.space_id === b.space_id)
          notify(entity + "-synced", { ...row, origin: "remote" });
      }
    db.exec("DELETE FROM temp.sync_remote_applied");
  }
  function schedule(delay = 350) {
    if (stopped || !engine || leaving) return;
    timers.clearTimeout(timer);
    timer = timers.setTimeout(
      () => {
        if (worker) {
          void worker.then(() => schedule(0));
        } else void syncNow();
      },
      Math.max(delay, retryAt - now())
    );
    timer.unref?.();
  }
  async function maintain(b, backend, restore) {
    const ref = new URL(backend.url).hostname.split(".")[0];
    const api = management(await grant.getAccessToken());
    if (restore) {
      const project = await api.getProject(ref);
      if (project.status === "INACTIVE") await api.restoreProject(ref);
      if (project.status !== "ACTIVE_HEALTHY") return false;
    }
    await applyMigrations({
      migrations,
      appliedBy: "Samma backend care",
      query: (q) => api.runQuery(ref, q),
    });
    await verify({ api, ref, ...backend });
    if (current()?.device_id !== b.device_id) throw new Error("binding_changed");
    lastCheck = Date.now();
    return true;
  }
  async function tick() {
    const b = current();
    if (leaving || busy || !engine || b?.state !== "active") {
      changed();
      return status();
    }
    const backend = JSON.parse(b.backend);
    state = "syncing";
    reason = null;
    changed();
    try {
      if (!online()) {
        const images = tutorialSync(b, backend);
        if (images) await images.beforePush(images.context(b, device), false);
        throw Object.assign(new Error(), { code: "network" });
      }
      if (moving()) {
        if (
          move.cancelling() ||
          !move.status().error ||
          ["move_unreachable", "rate_limited"].includes(move.status().error)
        )
          await continueMove();
        if (moving()) {
          state = move.status().error ? "needs_action" : "idle";
          reason = move.status().error;
          if (reason === "rate_limited") retryAt = Date.now() + 60000;
          return status();
        }
        return tick();
      }
      const pendingUpgrade = (backend.migrationVersion || 0) < migrations.at(-1).version;
      if ((backend.migrationVersion || 0) < requiredSchema && !backend.care)
        throw Object.assign(new Error(), { code: "upgrade_needed" });
      if (backend.care && (pendingUpgrade || Date.now() - lastCheck > 86400000)) {
        // Check the device endpoint first so a sleeping project takes the restore path.
        const hello = await device.hello(b.epoch, {});
        if (hello.state !== "moved") await maintain(b, backend, false);
        if (pendingUpgrade)
          db.prepare("UPDATE sync_binding SET backend=? WHERE device_id=?").run(
            JSON.stringify({ ...backend, migrationVersion: migrations.at(-1).version }),
            b.device_id
          );
      }
      const images = tutorialSync(current());
      const transfers = images?.context(b, device);
      if (images) {
        await images.beforePush(transfers);
        await images.upload(transfers);
      }
      let result = await engine.syncUntilQuiet();
      if (result.status === "moved") {
        await move.follow(result.moved_to);
        if (move.status()?.state !== "switched")
          throw Object.assign(new Error(), { code: move.status()?.error || "move_unreachable" });
        // The transfer context belongs to the source binding; the next tick
        // runs image transfers on the destination.
        result = await engine.syncUntilQuiet();
      } else if (
        images &&
        ["quiet", "ok", "outbound_held", "inbox_pending", "library_full"].includes(result.status)
      )
        await images.afterPull(transfers);
      // An old invite status must never prevent ordinary sync on the destination.
      await move.refreshPending().catch(() => {});
      if (result.status === "max_rounds") {
        schedule(0);
        return status();
      }
      if (!["quiet", "ok"].includes(result.status))
        throw Object.assign(new Error(), { code: result.status });
      lastSynced = Date.now();
      failures = 0;
      retryAt = 0;
      state = "idle";
    } catch (e) {
      const code = e.code;
      state = code === "network" ? "offline" : "needs_action";
      reason =
        code === "outbound_held" || code === "inbox_pending"
          ? "held_items"
          : [
                "move_unreachable",
                "move_repair_needed",
                "rate_limited",
                "library_full",
                "paused",
                "upgrade_needed",
                "verification_failed",
                "refused_device",
                "refresh_failed",
                "suspended",
                "network",
              ].includes(code)
            ? code
            : "sync_failed";
      retryAt = now() + Math.min(300000, 1000 * 2 ** Math.min(failures++, 9));
      if (backend.mode === "cloud" && ["network", "paused"].includes(code))
        reason = "cloud_unavailable";
      if (code === "refused_device" || code === "refresh_failed") realtime.disable();
      if (code === "suspended") realtime.stop();
      if (code === "rate_limited") retryAt = Math.max(retryAt, now() + 60000);
      if (code === "upgrade_needed" && backend.care) {
        lastCheck = 0;
        schedule(1000);
      }
      if (code === "paused" && backend.care) {
        try {
          await maintain(b, backend, true);
          retryAt = now() + 5000;
        } catch (err) {
          if (err.status === 402) reason = "restore_payment_required";
        }
      }
      if (state === "offline" || (code === "paused" && backend.care)) schedule(0);
    } finally {
      flush();
      changed();
    }
    return status();
  }
  function syncNow() {
    if (reason === "rate_limited" && retryAt > now()) return Promise.resolve(status());
    if (!worker)
      worker = tick().finally(() => {
        worker = null;
      });
    return worker;
  }
  function snapshot(s) {
    const space = database.getPrivateSpaceId();
    if (s.space && (s.space !== space || s.account !== database.activeAccountId))
      throw Object.assign(new Error(), { code: "account_changed" });
    s.space = space;
    s.account = database.activeAccountId;
    const rows = {};
    for (const entity of Object.keys(adapters).filter((key) => adapters[key].table))
      rows[entity] = accountEntities.entities[entity]
        ? accountEntities.importRows(db, entity, s.account)
        : db
            .prepare(
              `SELECT * FROM ${entity}s WHERE space_id=? AND deleted_at IS NULL AND (account_id IS NULL OR account_id IS ?) ORDER BY id`
            )
            .all(space, s.account);
    return rows;
  }
  function snapshotVersion(rows) {
    const hash = createHash("sha256");
    for (const [entity, records] of Object.entries(rows)) {
      for (const row of records)
        hash.update(
          canonicalJson([
            entity,
            row.id,
            row[adapters[entity].column],
            adapters[entity].toFields(db, row),
            ...(entity === "note" ? [row.transcript] : []),
          ])
        );
    }
    return hash.digest("hex");
  }
  async function counts(s) {
    const rows = snapshot(s);
    s.snapshotVersion = snapshotVersion(rows);
    const inv = await readInventory({ transport: client(s.backend), epoch: s.binding.epoch });
    if (inv.status !== "ok") throw new Error("inventory_failed");
    const tally = {
      ...Object.fromEntries(
        Object.entries(rows).map(([entity, items]) => [adapters[entity].plural, items.length])
      ),
      identical: 0,
      different: 0,
      deleted: 0,
      localOnly: 0,
    };
    s.imports = Object.fromEntries(Object.values(adapters).map((adapter) => [adapter.plural, []]));
    for (const [entity, records] of Object.entries(rows))
      for (const row of records) {
        s.imports[adapters[entity].plural].push({
          id: row.id,
          clientId: row[adapters[entity].column],
        });
        const itemId = accountEntities.entities[entity]
          ? accountEntities.itemIdentity(db, entity, row.id, s.binding.library_id)
          : row[adapters[entity].column];
        const remote = inv.items.get(itemId);
        if (!remote) {
          tally.localOnly++;
        } else if (remote.deleted) tally.deleted++;
        else if (
          contentHash({
            entity,
            fields: require("./blobs").encodeFields(
              db,
              adapters[entity].toFields(db, row, s.binding.library_id)
            ),
          }) === remote.content_hash
        )
          tally.identical++;
        else tally.different++;
      }
    return tally;
  }
  function bind(s) {
    if (
      !s.binding ||
      !["library_id", "instance_id", "device_id"].every((k) => isUuid(s.binding[k])) ||
      !Number.isSafeInteger(s.binding.epoch) ||
      s.binding.epoch < 1
    )
      throw new Error("invalid_binding");
    if (s.backend.mode === "cloud" && !s.cloudConsentAt) throw new Error("consent_required");
    const rows = snapshot(s);
    if (!current() && snapshotVersion(rows) !== s.snapshotVersion)
      throw Object.assign(new Error("import_changed"), { code: "import_changed" });
    const binding = {
      ...s.binding,
      backend: {
        ...s.backend,
        region: s.actualRegion || s.region,
        care: !!s.care,
        migrationVersion: migrations.at(-1).version,
        libraryName: s.libraryName || "Samma",
      },
    };
    db.transaction(() => {
      if (current()?.device_id === binding.device_id) return;
      if (current()) throw new Error("binding_not_empty");
      attach(binding);
      if (s.importChoice === "include") {
        const imports = {};
        for (const [entity, records] of Object.entries(rows)) {
          const ids = new Map(records.map((r) => [r.id, r[adapters[entity].column]]));
          imports[adapters[entity].plural] = (s.imports[adapters[entity].plural] || [])
            .filter((r) => ids.has(r.id) && ids.get(r.id) === r.clientId)
            .map((r) => r.id);
        }
        engine.importLocal(imports);
      }
    })();
    if (!engine) attach(binding);
    installWakeups();
    schedule(0);
  }
  const setupOptions = {
    db,
    grant,
    management,
    migrations,
    secret,
    transport: client,
    redeemCloudPair: async (backend) => {
      const invite = pairing(secret("joining").get());
      const deviceClient = client(backend);
      if (!secret("device-session").get()) await deviceClient.signup(invite.code);
      return deviceClient.redeem(invite.code, deviceName);
    },
    counts,
    deviceName,
    dictationCount: () =>
      accountEntities.importRows(db, "dictation", database.activeAccountId).length,
    localCounts: () =>
      Object.fromEntries(
        Object.entries(snapshot({})).map(([entity, rows]) => [adapters[entity].plural, rows.length])
      ),
    bind,
    verify,
    changed,
  };
  const setup = createSetup(setupOptions);
  const move = createMoveController({
    db,
    secret,
    client,
    cloud,
    deviceName,
    changed,
    payloadKinds,
    purgeAttachments,
    migrationVersion: migrations.at(-1).version,
    stopped: () => stopped,
    source: () => device,
    sync: () => engine.syncUntilQuiet(),
    switched(binding) {
      sessionGeneration++;
      oauth = createOAuth({ refreshStore });
      attach(binding);
      lastCheck = lastSynced = failures = retryAt = 0;
      reason = null;
      state = "idle";
    },
  });
  const moving = () => {
    const m = move.status();
    return m?.role === "mover" && !["aborted", "switched"].includes(m.state);
  };
  const cloudMove = () =>
    move.staging() && move.status().target.mode === "cloud" && !setup.progress();
  // Use the same setup checkpoints/questions with a separate session and management
  // grant. Cancellation and refresh rotation must never mutate the source session.
  const movePat = createPatGrant(secret("move-management"));
  const moveRefresh = secret("move-management-oauth");
  const moveOAuth = createOAuth({ refreshStore: moveRefresh });
  const moveGrant = () => (moveRefresh.get() ? moveOAuth : movePat);
  const moveSetup = createSetup({
    ...setupOptions,
    moving: true,
    secret: (key) => secret(key === "device-session" ? "move-session" : "move-" + key),
    grant: {
      getAccessToken: () => moveGrant().getAccessToken(),
      revoke: () => moveGrant().revoke(),
    },
    transport: (backend) => client(backend, "move-session"),
    bind() {}, // Adoption waits for setup to finish, including grant release.
  });
  async function startOwnDestination() {
    if (!secret("move-management").get() && !moveRefresh.get()) {
      if (secret("management").get()) secret("move-management").set(secret("management").get());
      else if (moveOAuth.available) {
        browserAttempt = new AbortController();
        try {
          await moveOAuth.authorize(browserAttempt.signal);
          onBrowserAuthorized();
        } finally {
          browserAttempt = null;
        }
      } else {
        const token = await promptToken();
        if (!/^sbp_[a-zA-Z0-9_-]+$/.test(token)) throw new Error("invalid_token");
        secret("move-management").set(token);
      }
    }
    const b = current();
    return moveSetup.start(move.status().target.region, {
      libraryId: b.library_id,
      sourceUrl: JSON.parse(b.backend).url,
    });
  }
  async function continueMove(answer, interactive = false) {
    if (move.staging()) {
      let p = moveSetup.progress();
      if (move.cancelling()) {
        if (p && p.status !== "complete") p = await moveSetup.cancel();
        if (p && !["complete", "cancelled"].includes(p.status)) return;
      } else {
        if (!p) {
          if (cloudMove()) return;
          try {
            p = await startOwnDestination();
          } catch (error) {
            // A rejected browser grant or token prompt has no setup step to resume.
            if (!moveSetup.progress() && !stopped) {
              if (!move.cancelling()) move.requestCancel();
              await move.resume();
            }
            throw error;
          }
        } else p = answer ? await moveSetup.answer(...answer) : await moveSetup.advance();
        if (p.status === "cancelled") {
          if (!move.cancelling()) move.requestCancel();
        } else if (p.status === "complete") {
          move.prepared(moveSetup.destination());
          // Release the setup IPC while the ordinary worker copies pages.
          // Settings must remain able to cancel during a long transfer.
          if (interactive) {
            schedule(0);
            return;
          }
        } else {
          clearTimeout(setupTimer);
          if (!stopped && ((p.status === "waiting" && !p.question) || p.errorCode === "network"))
            setupTimer = setTimeout(() => schedule(0), 5000);
          return;
        }
      }
    }
    await move.resume();
    flush();
  }
  async function moveAction(action) {
    if (busy || leaving) throw new Error("move_in_progress");
    busy = true;
    try {
      if (worker) await worker;
      if (current()?.state !== "active") throw new Error("binding_required");
      await action();
    } finally {
      busy = false;
      if (move.cancelling() && !move.status().error) schedule(0);
      changed();
    }
    if (["aborted", "switched"].includes(move.status()?.state)) return syncNow();
    return status();
  }
  function installWakeups() {
    db.function("sync_binding_wakeup", (next) => {
      if (next !== "active") queueMicrotask(() => realtime?.stop());
      schedule(0);
      return 0;
    });
    if (getTutorialAssets) observeTutorials(db);
    db.function("sync_local_wakeup", () => {
      schedule();
      return 0;
    });
    db.exec(
      "CREATE TEMP TRIGGER IF NOT EXISTS sync_wake_binding AFTER UPDATE OF state ON sync_binding WHEN OLD.state<>NEW.state BEGIN SELECT sync_binding_wakeup(NEW.state); END"
    );
    for (const event of ["INSERT", "UPDATE"])
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS sync_wake_${event} AFTER ${event} ON sync_dirty
        WHEN sync_origin()='user' BEGIN SELECT sync_local_wakeup(); END`);
  }
  // A quit between OTP verification and saving the setup intent leaves only a staging token.
  secret("cloud-signin").forget();
  const existing = current();
  if (existing) {
    try {
      attach({ ...existing, backend: JSON.parse(existing.backend) });
      installWakeups();
      schedule(0);
    } catch (e) {
      if (!(e instanceof SyntaxError) && e.code !== "invalid_project_url") throw e;
      state = "needs_action";
      reason = "binding_configuration";
    }
  }
  const stopSchedule = createPullSchedule({
    timers,
    now,
    powerMonitor,
    focusSource,
    hasWindow,
    online,
    wake() {
      if (reason !== "rate_limited") retryAt = 0;
      schedule(0);
    },
  });
  function runSetup(action) {
    return action.then((p) => {
      clearTimeout(setupTimer);
      if (!stopped && ((p?.status === "waiting" && !p.question) || p?.errorCode === "network")) {
        setupTimer = setTimeout(() => void runSetup(setup.advance()), 5000);
        setupTimer.unref?.();
      }
      return p;
    });
  }
  const prior = setup.progress();
  if (
    !moving() &&
    prior &&
    (["running", "waiting"].includes(prior.status) || prior.errorCode === "network") &&
    (!prior.question || prior.cancelPending)
  )
    void runSetup(setup.advance());
  function assertAvailable() {
    if (current() || busy) throw new Error("binding_not_empty");
  }
  async function guarded(fn, destination = false) {
    if (!destination) assertAvailable();
    else if (busy || leaving || current()?.state !== "active") throw new Error("move_in_progress");
    busy = true;
    try {
      return await fn();
    } finally {
      busy = false;
    }
  }
  async function disconnect(erase, deleteAccount = false) {
    const b = current();
    const unsettledMove = () => {
      const progress = move.status();
      // A follower that can't switch must still be able to leave the library.
      return progress?.role === "mover" && !["aborted", "switched"].includes(progress.state);
    };
    if (unsettledMove()) throw new Error("move_in_progress");
    if (!b || leaving || busy) throw new Error("binding_required");
    leaving = true;
    try {
      timers.clearTimeout(timer);
      realtime?.stop();
      if (worker) await worker;
      if (current()?.device_id !== b.device_id || unsettledMove())
        throw new Error("move_in_progress");
      if (erase) await device.deleteCloud(deleteAccount);
      else
        try {
          await device?.removeDevice(b.device_id);
        } catch {
          /* Local disconnect works offline. */
        }
      if (refreshStore.get()) await oauth.revoke();
      db.transaction(() => {
        if (getTutorialAssets) db.exec("DELETE FROM temp.sync_tutorial_changes");
        for (const table of [
          "binding",
          "moves",
          "membership",
          "dirty",
          "ops",
          "shadow",
          "history",
          "inbox",
          "deferred_links",
          "blobs",
          "transcript_editions",
          "blob_chunks",
          "cancelled_creates",
          "evicted",
          "decisions",
          "setup",
          "secrets",
          "remote_applied",
        ])
          db.exec("DELETE FROM sync_" + table);
      })();
      sessionGeneration++;
      realtime?.disable();
      engine = device = realtime = null;
      state = "idle";
      reason = null;
      lastSynced = lastCheck = failures = retryAt = 0;
      changed();
      return status();
    } finally {
      leaving = false;
      if (engine) schedule(0);
    }
  }
  // A random token held in memory ties a preview to the join that follows it,
  // so a join confirms the invitation the user actually saw.
  let previewed = null;
  const invitationId = (p) => {
    const link = encodePairing(protocol, p);
    if (previewed?.link !== link) previewed = { id: randomUUID(), link };
    return previewed.id;
  };
  const previewedAs = (p, id) =>
    previewed?.id === id && previewed.link === encodePairing(protocol, p);
  function pairing(link) {
    const invite = parsePairing(protocol, link || secret("pair-link").get());
    if (invite.mode === "cloud" && !cloud) throw new Error("cloud_unconfigured");
    if (invite.mode === "cloud" && invite.url !== cloud.url)
      throw new Error("invalid_pairing_link");
    return invite;
  }
  async function policyAction(method, value) {
    if (busy || leaving || !engine || current()?.state !== "active")
      throw new Error("binding_required");
    busy = true;
    try {
      const result = await engine[method](value);
      if (result.status !== "ok") throw new Error(result.status);
      schedule(0);
      return status();
    } finally {
      busy = false;
      flush();
      changed();
    }
  }
  return {
    status,
    syncNow,
    setPolicy: (change) => policyAction("setPolicy", change),
    purgeHistory: (confirmation) => policyAction("purgeHistory", confirmation),
    conversationReleased() {
      if (reason === "held_items") retryAt = 0;
      if (worker) worker.finally(() => schedule(0));
      else schedule(0);
    },
    moveStart: (target) =>
      moveAction(async () => {
        if (moving()) throw new Error("move_in_progress");
        const b = current();
        const backend = JSON.parse(b.backend);
        if (backend.mode === "cloud" && !backend.cloudOwner) throw new Error("move_not_owner");
        if (backend.mode === "cloud" && target?.mode === "cloud") throw new Error("move_conflict");
        const h = await device.hello(b.epoch, {});
        if (
          h.library_id !== b.library_id ||
          h.instance_id !== b.instance_id ||
          h.state !== "active"
        )
          throw new Error("move_conflict");
        if (!(h.schema_version >= 12)) {
          if (!backend.care || migrations.at(-1).version < 12) throw new Error("upgrade_needed");
          await maintain(b, backend, false);
        }
        const moveId = randomUUID();
        if (backend.mode === "cloud") {
          // Confirm live ownership before creating an own project. A restored
          // Mac may still have an obsolete local owner flag.
          try {
            if ((await device.moveStatus({ moveId })).status !== "not_found")
              throw new Error("move_conflict");
          } catch (error) {
            if (error.code === "not_owner") throw new Error("move_not_owner");
            throw error;
          }
        }
        if (current()?.generation !== b.generation) throw new Error("binding_required");
        move.begin(target, "mover", moveId);
        await continueMove(null, true);
      }),
    moveAnswer: (question, answer) =>
      moveAction(async () => {
        if (!move.staging() || !moveSetup.progress()) throw new Error("unexpected_answer");
        await continueMove([question, answer], true);
      }),
    moveResume: () =>
      move.status()?.role === "follower" ? syncNow() : moveAction(() => continueMove(null, true)),
    async moveCancel() {
      move.requestCancel();
      otpEmail = null;
      browserAttempt?.abort();
      if (busy || worker) {
        if (move.staging() && moveSetup.progress()) await moveSetup.cancel();
        schedule(0);
        return status();
      }
      return moveAction(() => continueMove());
    },
    moveDeleteSource: (confirm) => moveAction(() => move.deleteSource(confirm)),
    moveDismiss: () => moveAction(() => move.dismiss()),
    readTutorialAttachment(note, ref) {
      const binding = current();
      const images = tutorialSync(binding);
      if (!images) throw new Error("not_found");
      return images.read(binding, device, note, ref);
    },
    requestCloudCode: (email) =>
      guarded(async () => {
        if (!cloud) throw new Error("cloud_unconfigured");
        if (
          secret("joining").get() ||
          (setup.progress() && !["cancelled", "complete"].includes(setup.progress().status))
        )
          throw new Error("setup_in_progress");
        if (
          typeof email !== "string" ||
          email.length > 254 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
        )
          throw new Error("invalid_email");
        if (Date.now() < resendAt) throw new Error("cooldown");
        resendAt = Date.now() + 60000;
        await client(cloud, "cloud-signin").requestCode(email);
        otpEmail = email;
      }, cloudMove()),
    verifyCloudCode: (token) =>
      guarded(async () => {
        if (
          !cloud ||
          !otpEmail ||
          secret("joining").get() ||
          (setup.progress() && !["cancelled", "complete"].includes(setup.progress().status))
        )
          throw new Error("invalid_code");
        const scope = {};
        snapshot(scope);
        await client(cloud, "cloud-signin").verifyCode(otpEmail, token);
        otpEmail = null;
        return db.transaction(() => {
          const signin = secret("cloud-signin");
          const destination = cloudMove();
          secret(destination ? "move-session" : "device-session").set(signin.get());
          signin.forget();
          return (destination ? moveSetup : setup).startCloud({
            ...scope,
            ...(destination && { library: current().library_id }),
            backend: { ...cloud, cloudOwner: true },
            region: "us-east-1",
          });
        })();
      }, cloudMove()),
    startBrowserSetup: () =>
      guarded(async () => {
        if (!oauth.available || secret("joining").get()) throw new Error("auth_refused");
        browserAttempt = new AbortController();
        try {
          try {
            await oauth.authorize(browserAttempt.signal);
          } catch (error) {
            if (browserAttempt.signal.aborted) throw new Error("cancelled");
            throw error;
          }
          pat.revoke();
          if (browserAttempt.signal.aborted) {
            await oauth.revoke();
            throw new Error("cancelled");
          }
        } finally {
          browserAttempt = null;
        }
        onBrowserAuthorized();
        return runSetup(setup.start());
      }),
    startSetup: (region) =>
      guarded(async () => {
        if (
          setup.progress()?.status !== "cancelled" &&
          (setup.progress()?.cloud || setup.progress()?.step === "import")
        )
          return runSetup(setup.advance());
        if (secret("joining").get()) throw new Error("join_in_progress");
        if (
          (secret("management").get() || refreshStore.get()) &&
          !setup.progress()?.errorCode?.startsWith("permission:")
        )
          return runSetup(setup.start(region));
        const token = await promptToken();
        if (!/^sbp_[a-zA-Z0-9_-]+$/.test(token)) throw new Error("invalid_token");
        if (refreshStore.get()) await oauth.revoke();
        secret("management").set(token);
        return runSetup(setup.start(region));
      }),
    answer: (q, a) => guarded(() => runSetup(setup.answer(q, a))),
    async cancel() {
      otpEmail = null;
      if (browserAttempt) {
        browserAttempt.abort();
        return setup.progress();
      }
      if (current()) throw new Error("binding_not_empty");
      if (
        busy &&
        (!setup.progress() || ["complete", "cancelled"].includes(setup.progress().status))
      )
        throw new Error("setup_in_progress");
      const result = await runSetup(setup.cancel());
      if (!result || result.status === "cancelled") {
        secret("joining").forget();
        secret("device-session").forget();
        secret("pair-link").forget();
        changed();
      }
      return result;
    },
    createLink: async () => {
      const b = current();
      if (leaving || b?.state !== "active") throw new Error("binding_required");
      const backend = JSON.parse(b.backend);
      return encodePairing(protocol, {
        url: backend.url,
        publishable_key: backend.publishableKey,
        ...(backend.mode === "cloud" && { mode: "cloud" }),
        code: await device.createInvite(),
        library_name: backend.libraryName,
        region: backend.region,
        notes: db
          .prepare("SELECT COUNT(*) AS n FROM sync_shadow WHERE entity='note' AND deleted=0")
          .get().n,
      });
    },
    preview(link) {
      const p = pairing(link);
      return {
        libraryName: p.library_name,
        url: p.url,
        ...(cloud?.url === p.url && { cloud: true }),
        ...(!link && { previewId: invitationId(p) }),
        ...(p.notes !== undefined && { notes: p.notes }),
        ...(p.region && { region: p.region }),
      };
    },
    receiveLink(link) {
      pairing(link);
      secret("pair-link").set(link);
      changed();
      notify("sync-pairing-available", { available: true });
    },
    join: (link, previewId) => {
      if (move.status()?.state === "move_repair_needed")
        return moveAction(async () => {
          const invite = pairing(link);
          if (previewId !== undefined && !previewedAs(invite, previewId))
            throw new Error("invalid_pairing_link");
          const result = await engine.syncUntilQuiet();
          if (result.status !== "moved") throw new Error("move_repair_needed");
          await move.follow(result.moved_to, invite);
          if (move.status()?.error) throw new Error(move.status().error);
        });
      return guarded(async () => {
        if (setup.progress() && !["cancelled", "complete"].includes(setup.progress().status))
          throw new Error("setup_in_progress");
        const p = pairing(link),
          old = secret("joining").get();
        if (previewId !== undefined && !previewedAs(p, previewId))
          throw new Error("invalid_pairing_link");
        if (old && old !== encodePairing(protocol, p)) throw new Error("join_in_progress");
        const backend = {
          url: p.url,
          publishableKey: p.publishable_key,
          ...(p.url === cloud?.url && { mode: "cloud" }),
        };
        const scope = {};
        snapshot(scope);
        if (!old) secret("joining").set(encodePairing(protocol, p));
        if (backend.mode === "cloud") {
          setup.startCloud({
            ...scope,
            backend,
            paired: true,
            region: p.region,
            libraryName: p.library_name,
          });
          return status();
        }
        const c = client(backend);
        if (!secret("device-session").get()) {
          try {
            await c.signup(p.code);
          } catch (e) {
            if (["invalid_invite", "auth_refused"].includes(e.code)) secret("joining").forget();
            throw e;
          }
        }
        const binding = await c.redeem(p.code, deviceName);
        await runSetup(
          setup.adoptPair({
            ...scope,
            binding,
            backend,
            region: p.region,
            libraryName: p.library_name,
          })
        );
        secret("joining").forget();
        secret("pair-link").forget();
        return status();
      });
    },
    async transcriptVariant(localId) {
      const binding = current();
      if (leaving || binding?.state !== "active" || !Number.isSafeInteger(localId)) return null;
      const id = adapters.transcript_edition.variantDevice(db, localId);
      if (!id) return null;
      const devices = await device.listDevices().catch(() => []);
      if (
        current()?.generation !== binding.generation ||
        adapters.transcript_edition.variantDevice(db, localId) !== id
      )
        return null;
      return { name: devices.find((d) => d.device_id === id)?.name || null };
    },
    listDevices: () => {
      if (leaving || current()?.state !== "active") throw new Error("binding_required");
      return device.listDevices();
    },
    removeDevice: (id) => {
      if (leaving || current()?.state !== "active" || !isUuid(id) || id === current()?.device_id)
        throw new Error("invalid_device");
      return device.removeDevice(id);
    },
    deleteCloud(confirm, deleteAccount = false) {
      if (confirm !== "DELETE" || !JSON.parse(current()?.backend || "{}").cloudOwner)
        throw new Error("confirmation_required");
      return disconnect(true, deleteAccount === true);
    },
    turnOff: () => disconnect(false),
    resume: async () => {
      if (leaving || !engine) throw new Error("binding_required");
      await engine.resume(database.getPrivateSpaceId());
      schedule(0);
      return status();
    },
    close() {
      browserAttempt?.abort();
      stopped = true;
      stopSchedule();
      realtime?.stop();
      timers.clearTimeout(timer);
      clearTimeout(setupTimer);
    },
  };
}
module.exports = { createSyncService };
