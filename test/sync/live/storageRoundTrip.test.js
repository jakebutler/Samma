// Opt-in live round trip for tutorial images in Supabase Storage (protocol §10).
// Runs only with SAMMA_SYNC_LIVE=1 and a development project's .env.local (the
// repository root's, or the file named by SAMMA_SYNC_ENV_FILE). It refuses the
// Samma Cloud project and any project not in "own" mode, never prints project
// details, and removes every throwaway library, object and user it created.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomBytes, randomUUID, createHash } = require("node:crypto");
const {
  createHttpTransport,
  projectOrigin,
} = require("../../../src/helpers/sync/transport/httpTransport");
const { createManagementApi } = require("../../../src/helpers/sync/setup/managementApi");
const { TUS_CHUNK } = require("../../../src/helpers/sync/attachments");

const root = path.resolve(__dirname, "../../..");
const envFile = process.env.SAMMA_SYNC_ENV_FILE || path.join(root, ".env.local");
const BUCKET = "samma-attachments";
const sha = (value) => createHash("sha256").update(value).digest("hex");

test(
  "development project: Storage upload, inventory, gc and forget round trip",
  { skip: process.env.SAMMA_SYNC_LIVE !== "1" || !fs.existsSync(envFile), timeout: 300000 },
  async (t) => {
    const env = require("dotenv").parse(fs.readFileSync(envFile));
    const url = projectOrigin(String(env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, ""));
    const ref = new URL(url).hostname.split(".")[0];
    const cloudUrl = String(env.NEXT_PUBLIC_SAMMA_CLOUD_SUPABASE_URL || "").replace(/\/$/, "");
    assert.ok(ref !== env.SAMMA_CLOUD_PROJECT_REF && url !== cloudUrl, "refusing Samma Cloud");
    const key = env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    const secret = env.SUPABASE_SECRET_KEY;
    assert.ok(key && secret && env.SUPABASE_ACCESS_TOKEN, "missing development credentials");
    const api = createManagementApi({ accessToken: env.SUPABASE_ACCESS_TOKEN });
    const query = (sql) => api.runQuery(ref, sql);
    const [instance] = await query("select mode,schema_version from samma.instance");
    assert.equal(instance.mode, "own", "refusing a project that is not a development install");
    assert.ok(instance.schema_version >= 13, "project needs schema 13");

    const libraries = [];
    const users = [];
    const exists = async (library, hash) =>
      (
        await query(
          `select count(*)::int n from storage.objects where bucket_id='${BUCKET}' and name='${library}/${hash}'`
        )
      )[0].n === 1;
    async function device(library, name) {
      const code = randomBytes(16).toString("hex");
      await query(
        `insert into samma.invites(code_hash,library_id) values(decode('${sha(code)}','hex'),'${library}')`
      );
      let saved;
      let userId;
      const transport = createHttpTransport({
        url,
        publishableKey: key,
        sessions: {
          get: () => saved,
          set: (value) => {
            saved = value;
          },
        },
        fetch: async (endpoint, options) => {
          const response = await fetch(endpoint, options);
          if (endpoint.endsWith("/signup") && response.ok) {
            const result = await response.clone().json();
            if (/^[a-f0-9-]{36}$/.test(result.user?.id)) users.push((userId = result.user.id));
          }
          return response;
        },
      });
      await transport.signup(code);
      assert.ok(userId, "signup returned no user");
      await query(`select samma.dev_enrol('${library}','${userId}',null,'${name}')`);
      const hello = await transport.hello(1, {});
      assert.equal(hello.status, "ok");
      assert.equal(hello.library_id, library);
      return { transport, epoch: hello.epoch };
    }
    async function push(client, items) {
      const reply = await client.transport.push({
        epoch: client.epoch,
        writerId: randomUUID(),
        writerVersion: 1,
        batchNo: 1,
        requestHash: sha(JSON.stringify(items)),
        items,
      });
      assert.equal(reply.status, "ok");
      return reply.results[0];
    }

    try {
      const libA = randomUUID();
      const libB = randomUUID();
      libraries.push(libA, libB);
      await query(`insert into samma.libraries(library_id) values ('${libA}'),('${libB}')`);
      const a = await device(libA, "live storage A");
      const b = await device(libB, "live storage B");
      const at = a.transport;
      const bt = b.transport;
      const epoch = a.epoch;

      // Two TUS chunks, so the upload resumes from a HEAD offset.
      const bytes = Buffer.concat([
        Buffer.from("89504e470d0a1a0a", "hex"),
        randomBytes(TUS_CHUNK + 1048576),
      ]);
      const hash = sha(bytes);
      const size = bytes.length;
      const mime = "image/png";
      const object = { libraryId: libA, hash, size, mime };

      await t.test("uploads outside a reservation or library are refused", async () => {
        assert.equal(
          (await bt.attachmentReserve({ epoch: b.epoch, hash, size, mime })).status,
          "ok"
        );
        for (const client of [bt, at]) {
          const created = await client.createAttachmentUpload(object);
          if (created.status === "ok") {
            const patched = await client
              .patchAttachmentUpload({
                url: created.url,
                offset: 0,
                bytes: bytes.subarray(0, TUS_CHUNK),
              })
              .catch((error) => ({ status: error.code }));
            assert.notEqual(patched.status, "ok");
          }
        }
        assert.equal(await exists(libA, hash), false);
      });

      await t.test("reserve, resumable upload and stored", async () => {
        assert.deepEqual(await at.attachmentReserve({ epoch, hash, size, mime }), {
          status: "ok",
          state: "reserved",
        });
        const created = await at.createAttachmentUpload(object);
        assert.equal(created.status, "ok");
        assert.deepEqual(
          await at.patchAttachmentUpload({
            url: created.url,
            offset: 0,
            bytes: bytes.subarray(0, TUS_CHUNK),
          }),
          { status: "ok", offset: TUS_CHUNK }
        );
        const head = await at.headAttachmentUpload({ url: created.url });
        assert.equal(head.offset, TUS_CHUNK);
        assert.deepEqual(
          await at.patchAttachmentUpload({
            url: created.url,
            offset: head.offset,
            bytes: bytes.subarray(head.offset),
          }),
          { status: "ok", offset: size }
        );
        assert.deepEqual(await at.attachmentStored({ epoch, hash }), {
          status: "ok",
          state: "stored",
        });
        assert.notEqual((await at.createAttachmentUpload(object)).status, "ok", "write-once");
      });

      const itemId = randomUUID();
      const fields = {
        note: randomUUID(),
        ref: "img/live.png",
        hash,
        size,
        mime,
        origin_device: randomUUID(),
      };
      let created;
      await t.test("manifest items need a stored object", async () => {
        created = await push(a, [
          {
            id: itemId,
            entity: "attachment",
            op: "create",
            expected: { lifecycle_rev: 0 },
            set: fields,
          },
        ]);
        assert.equal(created.outcome, "applied");
        const missing = await push(a, [
          {
            id: randomUUID(),
            entity: "attachment",
            op: "create",
            expected: { lifecycle_rev: 0 },
            set: { ...fields, hash: randomBytes(32).toString("hex") },
          },
        ]);
        assert.notEqual(missing.outcome, "applied");
      });

      await t.test("inventory and download stay within the library", async () => {
        assert.deepEqual((await at.attachmentInventory({ epoch })).items, [
          { hash, size, mime, state: "stored" },
        ]);
        const other = await bt.attachmentInventory({ epoch: b.epoch });
        assert.equal(
          other.items.some((item) => item.hash === hash && item.state === "stored"),
          false
        );
        const downloaded = await at.getAttachment(object);
        assert.equal(downloaded.status, "ok");
        assert.equal(sha(downloaded.bytes), hash);
        assert.notEqual((await bt.getAttachment(object)).status, "ok");
      });

      // Storage answers 200 when RLS refuses a delete, and its CDN can serve
      // bytes after a delete, so deletes are checked in storage.objects.
      await t.test("gc waits for the grace period, then delete and forget", async () => {
        assert.deepEqual((await at.attachmentGc({ epoch })).deletable, []);
        await at.deleteAttachment({ libraryId: libA, hash });
        assert.equal(await exists(libA, hash), true, "referenced object deleted");
        const removed = await push(a, [
          {
            id: itemId,
            entity: "attachment",
            op: "delete",
            expected: { lifecycle_rev: created.lifecycle_rev, seq: created.seq, fields: {} },
          },
        ]);
        assert.equal(removed.outcome, "applied");
        assert.deepEqual((await at.attachmentGc({ epoch })).deletable, []);
        assert.equal((await at.attachmentForget({ epoch, hash })).status, "invalid_request");
        await query(
          `update samma.attachments set unreferenced_since=now()-interval '8 days' where library_id='${libA}' and hash='${hash}'`
        );
        assert.deepEqual((await at.attachmentGc({ epoch })).deletable, [hash]);
        await bt.deleteAttachment({ libraryId: libA, hash });
        assert.equal(await exists(libA, hash), true, "another library deleted the object");
        assert.equal((await at.deleteAttachment({ libraryId: libA, hash })).status, "ok");
        assert.equal(await exists(libA, hash), false, "collector delete left the object");
        assert.deepEqual(await at.attachmentForget({ epoch, hash }), { status: "ok" });
        assert.deepEqual((await at.attachmentInventory({ epoch })).items, []);
      });
    } finally {
      const failures = [];
      const list = libraries.map((id) => `'${id}'`).join(",");
      if (list) {
        try {
          const left = await query(
            `select name from storage.objects where bucket_id='${BUCKET}' and split_part(name,'/',1) in (${list})`
          );
          if (left.length) {
            const response = await fetch(`${url}/storage/v1/object/${BUCKET}`, {
              method: "DELETE",
              redirect: "error",
              headers: {
                apikey: secret,
                Authorization: "Bearer " + secret,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ prefixes: left.map((row) => row.name) }),
            });
            if (!response.ok) failures.push("objects");
          }
        } catch {
          failures.push("objects");
        }
      }
      for (const library of libraries) {
        try {
          await query(`do $$ declare t record; begin
            for t in select c.relname from pg_class c join pg_attribute a
              on a.attrelid=c.oid and a.attname='library_id' and not a.attisdropped
              where c.relnamespace='samma'::regnamespace and c.relkind='r'
                and c.relname not in ('libraries','devices')
              order by c.relname='blobs' loop
              execute format('delete from samma.%I where library_id=$1', t.relname) using '${library}'::uuid;
            end loop;
            delete from samma.devices where library_id='${library}';
            delete from samma.libraries where library_id='${library}';
          end $$`);
        } catch {
          failures.push("library");
        }
      }
      for (const id of users) {
        try {
          await query(`delete from auth.users where id='${id}'`);
        } catch {
          failures.push("user");
        }
      }
      if (list) {
        const [rest] = await query(`select
          (select count(*)::int from samma.libraries where library_id::text in (${list})) libraries,
          (select count(*)::int from storage.objects where bucket_id='${BUCKET}'
            and split_part(name,'/',1) in (${list})) objects`);
        assert.deepEqual(rest, { libraries: 0, objects: 0 }, "throwaway data left behind");
      }
      assert.deepEqual(failures, [], "throwaway cleanup failed");
    }
  }
);
