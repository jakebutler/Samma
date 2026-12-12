const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createDb } = require("../../helpers/harness/db");
const { createSetup } = require("../../../src/helpers/sync/setup/setup");

test("a new controller resumes each persisted step and each failed call, including a committed create with no reply", async (t) => {
  const database = createDb(t);
  if (!database) return;
  const db = database.db,
    ref = "fixture",
    secrets = new Map(),
    seen = new Set(),
    failed = new Set();
  let marker,
    library,
    locked = false,
    creates = 0,
    installed = 0,
    enrolled = 0,
    bound = 0,
    revoked = false;
  const secret = (key) => ({
    get: () => secrets.get(key),
    set: (v) => secrets.set(key, v),
    forget: () => secrets.delete(key),
  });
  function once(name, fn) {
    return (...args) => {
      if (!failed.has(name)) {
        failed.add(name);
        throw Object.assign(new Error("temporary"), { status: 503 });
      }
      return fn(...args);
    };
  }
  const api = {
    listOrganizations: once("listOrganizations", () => [{ id: "o", slug: "personal" }]),
    getOrganization: once("getOrganization", () => ({ plan: "free" })),
    listProjects: once("listProjects", () =>
      creates ? [{ ref, status: "ACTIVE_HEALTHY", organization_slug: "personal" }] : []
    ),
    createProject(opts) {
      creates++;
      marker = opts.db_sql.match(/samma-install:[\w-]+/)[0];
      throw new Error("lost reply");
    },
    getProject: once("getProject", () => ({ status: "ACTIVE_HEALTHY" })),
    runQuery: (_ref, sql) => {
      const type = sql.startsWith("select obj_description")
        ? "marker"
        : sql.includes("insert into samma.libraries")
          ? "library"
          : "invite";
      return once(type, () => {
        if (type === "marker") return [{ marker, installed: !!library }];
        if (type === "library") {
          assert.match(sql, /"dictation_history":false/);
          const id = sql.match(/values \('([\w-]+)'/)[1];
          if (!library) {
            installed++;
            library = id;
          }
          assert.equal(id, library);
        }
        return [];
      })();
    },
    getAuthConfig: once("getAuthConfig", () => ({})),
    updateAuthConfig: once("updateAuthConfig", () => {
      locked = true;
    }),
    getApiKeys: once("getApiKeys", () => [{ api_key: "public" }]),
  };
  const grant = {
    getAccessToken: () => "fixture",
    revoke: () => {
      revoked = true;
    },
  };
  const config = {
    db,
    grant,
    management: () => api,
    migrations: [],
    secret,
    verify: once("verify", () => assert.equal(locked, true)),
    transport: () => ({
      signup: once("signup", () => {
        secrets.set("device-session", "session");
      }),
      redeem: once("redeem", () => {
        assert.ok(locked);
        enrolled++;
        return { library_id: library, device_id: randomUUID() };
      }),
    }),
    counts: once("counts", () => ({ localOnly: 2 })),
    bind: once("bind", () => {
      bound++;
    }),
    changed() {
      const s = JSON.parse(db.prepare("SELECT state FROM sync_setup").get().state);
      if (s.status === "running" && !seen.has(s.step)) {
        seen.add(s.step);
        throw new Error("simulated quit after checkpoint");
      }
    },
  };
  let p;
  const answers = {
    organization: "personal",
    confirm_create: true,
    import: "skip",
    backend_care: false,
  };
  for (let i = 0; i < 100; i++) {
    const setup = createSetup(config);
    p = setup.progress();
    if (p?.status === "complete") break;
    try {
      if (!p) await setup.start();
      else if (p.question === "confirm_create" && p.history) {
        const updated = await setup.answer("dictation_history", false);
        assert.equal(updated.question, "confirm_create");
        assert.equal(updated.history, false);
      } else if (p.question) await setup.answer(p.question, answers[p.question]);
      else await setup.advance();
    } catch (e) {
      assert.equal(e.message, "simulated quit after checkpoint");
    }
  }
  assert.equal(p.status, "complete", JSON.stringify({ p, creates, seen: [...seen], marker }));
  assert.deepEqual([creates, installed, enrolled, bound], [1, 1, 1, 1]);
  assert.ok(revoked && locked);
  assert.equal(seen.size, 11);
  assert.equal(secret("setup-invite").get(), undefined);
});

for (const [label, plan, active, expected] of [
  ["paid organization", "pro", 0, "free_plan_required"],
  ["two active free projects", "free", 2, "free_project_limit"],
  ["missing organization permission", null, 0, "permission:organizations:read"],
])
  test("setup stops before project creation for " + label, async (t) => {
    const database = createDb(t);
    if (!database) return;
    let creates = 0;
    const setup = createSetup({
      db: database.db,
      grant: { getAccessToken: () => "fixture" },
      management: () => ({
        listOrganizations: () => [{ slug: "personal", id: "org" }],
        listProjects: () =>
          Array.from({ length: active }, (_, i) => ({
            ref: "p" + i,
            status: "ACTIVE_HEALTHY",
            organization_slug: "personal",
          })),
        runQuery: () => [{ marker: null, installed: false }],
        getOrganization: () => {
          if (!plan) throw Object.assign(new Error("denied"), { status: 403 });
          return { plan };
        },
        createProject: () => {
          creates++;
        },
      }),
    });
    assert.equal((await setup.start()).question, "organization");
    const result = await setup.answer("organization", "personal");
    assert.equal(result.errorCode, expected);
    assert.equal(creates, 0);
    assert.ok(!JSON.stringify(result).includes("fixture"));
  });

test("cancel after create finishes locking the project and forgets the grant before enrolling", async (t) => {
  const database = createDb(t);
  if (!database) return;
  const db = database.db;
  let locked = false,
    forgot = false;
  const config = {
    db,
    secret: () => ({
      forget() {},
      get() {
        return null;
      },
    }),
    grant: {
      getAccessToken: () => "fixture",
      revoke: () => {
        forgot = true;
      },
    },
    management: () => ({
      getAuthConfig: () => ({}),
      updateAuthConfig: () => {
        locked = true;
      },
      getApiKeys: () => [{ api_key: "public" }],
    }),
    verify: async () => assert.ok(locked),
    transport: () => assert.fail("cancelled setup enrolled"),
  };
  const setup = createSetup(config);
  db.prepare("INSERT INTO sync_setup VALUES(1,?)").run(
    JSON.stringify({
      step: "lock",
      status: "running",
      sent: true,
      ref: "fixture",
      library: randomUUID(),
    })
  );
  assert.equal((await setup.cancel()).status, "cancelled");
  assert.ok(locked && forgot);
});
