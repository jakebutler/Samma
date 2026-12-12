const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { uuidv4 } = require("../../../src/helpers/sync/ids");
const { hashJson, sha256 } = require("../../../src/helpers/sync/canonicalJson");
const { createHttpTransport } = require("../../../src/helpers/sync/transport/httpTransport");
const { startPgCluster } = require("../harness/pgCluster");
const { FakeServer } = require("../fakeServer");
const bytes = Buffer.from("fixture");
const entry = { hash: sha256(bytes), size: bytes.length, mime: "image/png", epoch: 1 };

test("Storage authenticates TUS, GET and DELETE, bounds streams and rejects foreign Location", async () => {
  const calls = [];
  const origin = "https://fixture.supabase.co";
  const location = "/storage/v1/upload/resumable/fixture";
  const args = { ...entry, libraryId: uuidv4() };
  let status = 200;
  let count = 0;
  const transport = createHttpTransport({
    url: origin,
    publishableKey: "fixture",
    sessions: { get: () => "fixture", set() {} },
    fetch: async (url, options) => {
      if (url.includes("/auth/"))
        return Response.json({ access_token: "fixture" + ++count, refresh_token: "fixture" });
      calls.push({ url, ...options });
      if (status !== 200) return new Response(null, { status });
      if (options.method === "POST")
        return new Response(null, { status: 201, headers: { location } });
      if (options.method === "HEAD")
        return new Response(null, { headers: { "upload-offset": "0" } });
      if (options.method === "PATCH")
        return new Response(null, {
          status: 204,
          headers: { "upload-offset": String(bytes.length) },
        });
      if (options.headers.Authorization === "Bearer fixture1")
        return new Response(null, { status: 401 });
      return new Response(bytes);
    },
  });
  const { url } = await transport.createAttachmentUpload(args);
  assert.equal(url, origin + location);
  const first = calls[0];
  assert.equal(first.url, origin + "/storage/v1/upload/resumable");
  assert.equal(first.headers["x-upsert"], "false");
  assert.equal(first.headers["Tus-Resumable"], "1.0.0");
  assert.equal(first.headers["Upload-Length"], String(bytes.length));
  const metadata = Object.fromEntries(
    first.headers["Upload-Metadata"].split(",").map((pair) => {
      const [key, value] = pair.split(" ");
      return [key, Buffer.from(value, "base64").toString()];
    })
  );
  assert.deepEqual(metadata, {
    bucketName: "samma-attachments",
    objectName: args.libraryId + "/" + args.hash,
    contentType: entry.mime,
  });
  assert.equal((await transport.headAttachmentUpload({ url })).offset, 0);
  assert.equal(
    (await transport.patchAttachmentUpload({ url, offset: 0, bytes })).offset,
    bytes.length
  );
  assert.deepEqual(calls.at(-1).body, bytes);
  assert.equal(calls.at(-1).headers["Upload-Offset"], "0");
  assert.deepEqual((await transport.getAttachment(args)).bytes, bytes);
  assert.equal(calls.at(-1).headers.Authorization, "Bearer fixture2");
  const name = "samma-attachments/" + args.libraryId + "/" + args.hash;
  assert.equal(calls.at(-1).url, origin + "/storage/v1/object/authenticated/" + name);
  assert.equal(
    (await transport.getAttachment({ ...args, size: 1 })).status,
    "attachment_size_mismatch"
  );
  assert.equal((await transport.deleteAttachment(args)).status, "ok");
  assert.equal(calls.at(-1).url, origin + "/storage/v1/object/samma-attachments");
  assert.deepEqual(JSON.parse(calls.at(-1).body), { prefixes: [args.libraryId + "/" + args.hash] });
  for (const [http, code] of [
    [409, "already_exists"],
    [413, "413"],
    [429, "429"],
    [410, "not_found"],
  ]) {
    status = http;
    assert.equal((await transport.createAttachmentUpload(args)).status, code);
  }
  assert.ok(calls.every((call) => call.redirect === "error" && call.headers.Authorization));
  const before = calls.length;
  assert.throws(
    () => transport.headAttachmentUpload({ url: "https://foreign.invalid" + location }),
    /invalid_upload_url/
  );
  assert.throws(
    () => transport.headAttachmentUpload({ url: origin + location + "/../../outside" }),
    /invalid_upload_url/
  );
  assert.throws(
    () => transport.getAttachment({ ...args, hash: "../other" }),
    /invalid_attachment_path/
  );
  assert.equal(calls.length, before);
});

// The client and migration are independently landable. Exercise both through
// their real transports when the schema-10 migration is in this checkout.
if (
  fs
    .readdirSync(path.join(__dirname, "../../../resources/sync/migrations"))
    .some((file) => file.endsWith("_attachments.sql"))
)
  test("fake ledger, missing-object receipts, GC and moved purge match local PostgreSQL", async (t) => {
    const pg = await startPgCluster(t);
    if (!pg) return;
    const libraryId = await pg.createLibrary();
    const device = await pg.enrol(libraryId);
    const server = new FakeServer({ libraryId });
    const fake = server.transport({ deviceId: device.deviceId });
    const both = async (method, args = entry) => {
      const actual = await device.transport[method](args);
      assert.deepEqual(await fake[method](args), actual, method);
      return actual;
    };
    await both("attachmentReserve", { ...entry, epoch: 2 });
    await both("attachmentReserve", { ...entry, mime: "text/html" });
    await both("attachmentReserve");
    await both("attachmentInventory");
    await both("attachmentStored");
    const id = uuidv4();
    const items = [
      {
        id,
        entity: "attachment",
        op: "create",
        set: { hash: entry.hash, size: entry.size, mime: entry.mime },
        expected: { lifecycle_rev: 0 },
      },
    ];
    const push = () =>
      both("push", {
        epoch: 1,
        writerId: uuidv4(),
        writerVersion: 1,
        batchNo: 1,
        requestHash: hashJson(items),
        items,
      });
    assert.equal((await push()).results[0].code, "attachment_missing");
    await pg.asOwner(
      "INSERT INTO storage.objects(bucket_id,name,metadata) VALUES ('samma-attachments',$1,$2)",
      [libraryId + "/" + entry.hash, { size: entry.size }]
    );
    server.objects.set(entry.hash, bytes);
    await both("attachmentStored");
    await both("attachmentInventory");
    await both("attachmentGc");
    await both("attachmentForget");
    assert.equal((await push()).results[0].outcome, "applied");
    await both("attachmentGc");
    await both("attachmentPurgeMoved");
    for (const state of ["frozen", "moved"]) {
      await pg.asOwner("UPDATE samma.libraries SET state=$1 WHERE library_id=$2", [
        state,
        libraryId,
      ]);
      server.state = state;
      await both("attachmentGc");
      await both("attachmentPurgeMoved");
      await both("attachmentReserve");
      await both("attachmentForget");
    }
    await pg.asOwner("DELETE FROM storage.objects WHERE name=$1", [libraryId + "/" + entry.hash]);
    await fake.deleteAttachment({ ...entry, libraryId });
    await both("attachmentForget");
    await both("attachmentPurgeMoved");
  });
