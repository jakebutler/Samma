const { randomUUID, randomBytes, createHash } = require("node:crypto");
const { applyMigrations } = require("./migrationRunner");
const { authLock, verifyBackend } = require("./verify");

const { isUuid } = require("../ids");
function fail(code) {
  throw Object.assign(new Error(code), { code });
}
function uuid(value) {
  if (!isUuid(value)) fail("invalid_identity");
  return value;
}
const scopes = {
  listProjects: "projects:read",
  getProject: "projects:read",
  listOrganizations: "organizations:read",
  getOrganization: "organizations:read",
  createProject: "projects:write",
  restoreProject: "projects:write",
  getAuthConfig: "auth:read",
  updateAuthConfig: "auth:write",
  getApiKeys: "secrets:read",
  runQuery: "database:write",
};

function createSetup({
  db,
  grant,
  management,
  migrations,
  secret,
  transport,
  redeemCloudPair,
  counts,
  localCounts,
  dictationCount,
  deviceName = "Mac",
  bind,
  verify = verifyBackend,
  changed = () => {},
  moving = false,
}) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS sync_setup (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)"
  );
  const read = () =>
    JSON.parse(db.prepare("SELECT state FROM sync_setup WHERE id=1").get()?.state || "null");
  const save = (s) => {
    const previous = read();
    if (previous?.cancelRequested && previous.status !== "cancelled" && s.status !== "cancelled")
      s.cancelRequested = true;
    db.prepare("INSERT OR REPLACE INTO sync_setup(id,state) VALUES(1,?)").run(JSON.stringify(s));
    changed();
  };
  function progress() {
    const s = read();
    if (!s) return null;
    return {
      cloud: s.backend?.mode === "cloud",
      step: s.step,
      status: s.status,
      question: s.question || null,
      history: s.history !== false,
      organization: s.org,
      region: s.region,
      forgotToken: s.status === "complete" && (s.forgotPersonalToken ?? (!!s.intent && !s.care)),
      cancelPending: !!s.cancelRequested && s.status !== "cancelled",
      counts: s.counts || (s.step === "confirm" && localCounts ? localCounts() : null),
      errorCode: s.errorCode || null,
      choices:
        s.question === "library"
          ? s.choices.map(({ ref, library, libraryName }) => ({ ref, library, libraryName }))
          : s.choices || null,
    };
  }
  let running;
  async function run() {
    const s = read();
    if (!s || ["complete", "cancelled"].includes(s.status) || (s.question && !s.cancelRequested))
      return progress();
    if (s.cancelRequested) s.question = null;

    async function call(method, ...args) {
      try {
        const api = management(await grant.getAccessToken());
        return await api[method](...args);
      } catch (e) {
        if ([401, 403].includes(e.status)) fail("permission:" + scopes[method]);
        throw e;
      }
    }
    const sql = (query) => call("runQuery", s.ref, query);
    function next(step) {
      Object.assign(s, { step, status: "running", errorCode: null });
      save(s);
    }
    function ask(question, choices) {
      Object.assign(s, { question, choices, status: "waiting" });
      save(s);
    }
    const projects = () => call("listProjects");
    async function discover(recover) {
      const found = [];
      const paused = [];
      for (const p of await projects()) {
        if (p.status === "INACTIVE" && !recover) paused.push(p.ref || p.id);
        if (p.status !== "ACTIVE_HEALTHY") continue;
        const ref = p.ref || p.id;
        if (moving && !recover && s.sourceUrl === "https://" + ref + ".supabase.co") continue;
        const [marker] = await call(
          "runQuery",
          ref,
          "select obj_description('public'::regnamespace,'pg_namespace') as marker, to_regclass('samma.instance') is not null as installed"
        );
        if (recover && marker?.marker === "samma-install:" + s.intent) return ref;
        if (!recover && /^samma-install:[a-f0-9-]{36}$/.test(marker?.marker) && marker.installed) {
          for (const row of await call(
            "runQuery",
            ref,
            "select library_id from samma.instance,samma.libraries where mode='own' and state='active'" +
              (moving
                ? " and last_seq=0 and not exists(select from samma.blobs) and not exists(select from samma.writer_receipts)"
                : "")
          ))
            found.push({
              ref,
              library: uuid(row.library_id),
              libraryName: p.name || "Samma",
              actualRegion: p.region,
              marker: marker.marker,
            });
        }
      }
      if (!recover) s.paused = paused;
      return recover ? null : found;
    }
    async function checkPlan() {
      const orgs = await call("listOrganizations");
      let active = 0,
        selectedFree = false;
      const all = await projects();
      for (const org of orgs) {
        const detail = await call("getOrganization", org.slug);
        if (!detail.plan) fail("unknown_plan");
        if (detail.plan !== "free") continue;
        if (org.slug === s.org) selectedFree = true;
        active += all.filter(
          (p) =>
            (p.organization_slug === org.slug || p.organization_id === org.id) &&
            p.status !== "INACTIVE"
        ).length;
      }
      if (!selectedFree) fail("free_plan_required");
      if (active >= 2) fail("free_project_limit");
    }
    try {
      while (!s.question && !["complete", "cancelled"].includes(s.status)) {
        if (
          read()?.cancelRequested &&
          !(s.sent && ["create", "wait", "install", "lock", "verify"].includes(s.step))
        ) {
          if (s.binding && secret("device-session").get()) {
            try {
              await transport(s.backend).removeDevice(s.binding.device_id);
            } catch (e) {
              if (e.code !== "refused_device") throw e;
            }
          }
          await grant.revoke();
          secret("setup-invite").forget();
          secret("device-session").forget();
          s.status = "cancelled";
          s.question = null;
          save(s);
          return progress();
        }
        switch (s.step) {
          case "cloud_enrol":
            if (!s.cloudConsentAt) fail("consent_required");
            s.binding ||= s.paired
              ? await redeemCloudPair(s.backend)
              : await transport(s.backend).cloudEnroll(deviceName);
            save(s);
            if (s.paired) {
              secret("joining").forget();
              secret("pair-link").forget();
            }
            next(moving ? "release" : "import");
            break;
          case "authorize": {
            const orgs = await call("listOrganizations");
            s.orgs = orgs.map(({ slug }) => slug);
            next("discover");
            break;
          }
          case "discover": {
            if (s.wakeRef) {
              const project = await call("getProject", s.wakeRef);
              if (project.status !== "ACTIVE_HEALTHY") {
                if (project.status === "INACTIVE" && !s.restoreSent) {
                  await call("restoreProject", s.wakeRef);
                  s.restoreSent = true;
                }
                s.status = "waiting";
                save(s);
                return progress();
              }
              s.wakeRef = null;
              s.restoreSent = false;
            }
            const found = await discover(false);
            if (found.length) ask("library", found);
            else if (s.paused.length && !s.skipPaused)
              ask("paused_projects", [...s.paused, "continue"]);
            else next("confirm");
            break;
          }
          case "confirm":
            if (!s.org) {
              ask("organization", s.orgs);
              break;
            }
            await checkPlan();
            if (!s.confirmed) ask("confirm_create", [true, false]);
            else next("create");
            break;
          case "create": {
            if (s.sent) {
              s.ref = await discover(true);
              if (!s.ref) {
                s.status = "waiting";
                save(s);
                return progress();
              }
            } else {
              await checkPlan();
              if (read()?.cancelRequested) break;
              s.sent = true;
              save(s);
              try {
                const p = await call("createProject", {
                  name: "Samma",
                  organization_slug: s.org,
                  db_pass: randomBytes(36).toString("base64url"),
                  region_selection: { type: "smartGroup", code: s.region },
                  db_sql: "comment on schema public is 'samma-install:" + uuid(s.intent) + "'",
                });
                s.ref = p.ref || p.id;
              } catch (e) {
                if (e.code?.startsWith("permission:") || (e.status >= 400 && e.status < 500))
                  s.sent = false;
                throw e;
              }
            }
            if (!s.ref) fail("finding_project");
            next("wait");
            break;
          }
          case "wait": {
            const p = await call("getProject", s.ref);
            if (p.status === "INIT_FAILED") fail("init_failed");
            if (p.status !== "ACTIVE_HEALTHY") {
              s.status = "waiting";
              save(s);
              return progress();
            }
            s.actualRegion = p.region;
            next("install");
            break;
          }
          case "install": {
            const [marker] = await sql(
              "select obj_description('public'::regnamespace,'pg_namespace') as marker"
            );
            if (marker?.marker !== (s.marker || "samma-install:" + s.intent))
              fail("install_marker_mismatch");
            if (
              s.marker &&
              !(
                await sql(
                  `select 1 from samma.instance,samma.libraries where mode='own' and state='active' and library_id='${uuid(s.library)}'`
                )
              ).length
            )
              fail("identity_mismatch");
            await applyMigrations({ query: sql, migrations, appliedBy: "Samma setup" });
            if (!s.marker)
              await sql(
                `insert into samma.libraries(library_id,policy) values ('${uuid(s.library)}','{"dictation_history":${s.history !== false}}') on conflict(library_id) do nothing`
              );
            next("lock");
            break;
          }
          case "lock": {
            const current = await call("getAuthConfig", s.ref);
            const lock = authLock(current);
            if (Object.entries(lock).some(([k, v]) => current[k] !== v))
              await call("updateAuthConfig", s.ref, lock);
            const keys = await call("getApiKeys", s.ref);
            if (!keys[0]?.api_key) fail("publishable_key_missing");
            s.backend = {
              url: "https://" + s.ref + ".supabase.co",
              publishableKey: keys[0].api_key,
            };
            next("verify");
            break;
          }
          case "verify":
            await verify({
              api: Object.fromEntries(Object.keys(scopes).map((m) => [m, (...a) => call(m, ...a)])),
              ref: s.ref,
              ...s.backend,
            });
            next("enrol");
            break;
          case "enrol": {
            const invite = secret("setup-invite");
            let code = invite.get();
            if (!code) {
              code = randomBytes(16).toString("hex");
              invite.set(code);
            }
            const hash = createHash("sha256").update(code).digest("hex");
            await sql(`insert into samma.invites(code_hash,library_id) values(decode('${hash}','hex'),'${uuid(s.library)}')
              on conflict(code_hash) do update set expires_at=now()+interval '10 minutes' where samma.invites.redeemed_by is null`);
            const client = transport(s.backend);
            if (!secret("device-session").get()) await client.signup(code);
            s.binding = await client.redeem(code, deviceName);
            if (s.binding.library_id !== s.library) fail("identity_mismatch");
            next(moving ? "release" : "import");
            break;
          }
          case "import":
            s.counts = await counts(s);
            ask("import", ["include", "skip"]);
            break;
          case "release":
            if (s.care === undefined) {
              ask("backend_care", [true, false]);
              break;
            }
            try {
              await bind(s);
            } catch (e) {
              if (e.code !== "import_changed") throw e;
              next("import");
              break;
            }
            if (!s.care) {
              if (s.forgotPersonalToken === undefined) {
                s.forgotPersonalToken = !!secret("management").get();
                save(s);
              }
              await grant.revoke();
            }
            secret("setup-invite").forget();
            s.status = "complete";
            save(s);
            break;
          default:
            fail("invalid_step");
        }
      }
    } catch (e) {
      s.status = "error";
      if (s.step === "create" && s.sent) {
        s.status = "waiting";
        s.errorCode = null;
        save(s);
        return progress();
      }
      s.errorCode =
        /^(?:permission:[a-z]+:(read|write)|free_plan_required|free_project_limit|unknown_plan|invalid_identity|init_failed|identity_mismatch|invalid_step|auth_refused|refresh_failed|verification_failed|network|install_marker_mismatch|publishable_key_missing|account_changed|device_limit|rate_limited|paused|library_erased|enrollment_closed)$/.test(
          e.code || ""
        )
          ? e.code
          : "setup_request_failed";
      if (s.errorCode === "free_plan_required") {
        s.org = null;
        s.question = "organization";
        s.choices = s.orgs;
      }
      if (e.status === 0 || e.status >= 500) s.errorCode = "network";
      save(s);
    }
    return progress();
  }
  function advance() {
    if (!running)
      running = run().finally(() => {
        running = null;
      });
    return running;
  }
  return {
    progress,
    advance,
    destination() {
      const s = read();
      if (!moving || s?.status !== "complete") fail("invalid_step");
      return {
        binding: s.binding,
        backend: { ...s.backend, region: s.actualRegion || s.region, care: !!s.care },
      };
    },
    startCloud(s) {
      save({
        ...s,
        step: "confirm",
        question: "cloud_consent",
        choices: [true],
        status: "waiting",
        care: false,
      });
      return progress();
    },
    async adoptPair(s) {
      if (s.backend?.mode === "cloud") return this.startCloud(s);
      save({ ...s, step: "import", status: "running", care: false });
      return advance();
    },
    start(region = "americas", destination) {
      if (!["americas", "emea", "apac"].includes(region)) fail("invalid_region");
      if (!read() || read().status === "cancelled")
        save({
          step: "authorize",
          status: "running",
          intent: randomUUID(),
          library: destination?.libraryId ?? randomUUID(),
          sourceUrl: destination?.sourceUrl,
          region,
        });
      return advance();
    },
    async answer(question, value) {
      if (running) await running;
      const s = read();
      // This choice stays on the confirmation screen and survives a quit.
      // Older persisted setups may still have a standalone history question.
      if (s?.question === "confirm_create" && question === "dictation_history") {
        if (typeof value !== "boolean") fail("invalid_answer");
        s.history = value;
        save(s);
        return progress();
      }
      if (!s || s.question !== question) fail("unexpected_answer");
      if (question === "library") {
        const chosen = s.choices.find((x) => x.library === value);
        if (!chosen) fail("invalid_answer");
        Object.assign(s, chosen, { step: "install" });
      } else {
        if (!s.choices.includes(value)) fail("invalid_answer");
        if (question === "paused_projects") {
          if (value === "continue") s.skipPaused = true;
          else s.wakeRef = value;
        }
        if (question === "cloud_consent") {
          s.cloudConsentAt = Date.now();
          s.question = "cloud_confirm";
          s.counts = { ...localCounts(), dictations: dictationCount() };
          save(s);
          return progress();
        }
        if (question === "cloud_confirm") s.step = "cloud_enrol";
        if (question === "organization") s.org = value;
        if (question === "dictation_history") s.history = value;
        if (question === "confirm_create") {
          if (!value) return this.cancel();
          s.confirmed = true;
        }
        if (question === "import") {
          s.importChoice = value;
          s.step = "release";
        }
        if (question === "backend_care") s.care = value;
      }
      Object.assign(s, { question: null, choices: null, status: "running" });
      save(s);
      return advance();
    },
    async cancel() {
      const s = read();
      if (!s || ["cancelled", "complete"].includes(s.status)) return progress();
      s.cancelRequested = true;
      s.question = null;
      save(s);
      if (running) await running;
      return advance();
    },
  };
}
module.exports = { createSetup };
