const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

const Whisper = require("../../src/helpers/whisperServer");
const Llama = require("../../src/helpers/llamaServer");
const logger = require("../../src/helpers/debugLogger");
const pidFile = require("../../src/helpers/sidecarPidFile");
const {
  createLocalModelPolicyGate,
  runLocalModelOperation,
} = require("../../src/helpers/localModelPolicyGate");
const {
  withTutorialInference,
  suppressInferenceLog,
} = require("../../src/helpers/tutorialInferenceScope");

// A resident child with real HTTP and separate OS pipes. On a later request it
// flushes the earlier request to both pipes, just as a buffered decoder can.
const script = `#!${process.execPath}
const http = require("node:http");
let previous;
http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    if (req.method === "GET") return res.end("{}");
    if (previous) {
      process.stdout.write(previous);
      process.stderr.write(previous);
    }
    previous ??= body;
    const text = body.includes("PRIVATE_TUTORIAL") ? "PRIVATE_TUTORIAL" : "ordinary";
    res.end(JSON.stringify({ text, choices: [{ finish_reason: "stop", message: { content: text } }] }));
  });
}).listen(Number(process.argv[process.argv.indexOf("--port") + 1]), "127.0.0.1");
`;

for (const [engine, preflightOnly] of [
  ["whisper", false],
  ["llama", false],
  ["llama", true],
]) {
  test(
    `${engine} ${preflightOnly ? "warm preflight" : "tutorial launch"} keeps later diagnostics and drops private pipe bytes`,
    { skip: process.platform === "win32" && engine === "whisper", timeout: 15000 },
    async (t) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tutorial-server-"));
      const binary = path.join(dir, "server.cjs");
      await fs.writeFile(binary, script, { mode: 0o700 });
      t.after(() => fs.rm(dir, { recursive: true, force: true }));
      t.mock.method(pidFile, "write", () => {});
      t.mock.method(pidFile, "clear", () => {});
      let log = "";
      t.mock.method(logger, "shouldLog", () => true);
      t.mock.property(logger, "consoleLoggingEnabled", false);
      t.mock.property(logger, "logStream", {
        write: (s) => {
          log += s;
        },
      });
      const isWhisper = engine === "whisper";
      const server = isWhisper ? new Whisper() : new Llama();
      const scope = isWhisper ? "transcription" : "llm";
      const id = isWhisper
        ? "base"
        : require("../../src/models/modelRegistryData.json").localProviders[0].models[0].id;
      let verdict = { success: true, managed: false };
      const gate = createLocalModelPolicyGate({
        getPolicy: async () => verdict,
        getIdentity: () => 1,
        getAppVersion: () => "1.12.3",
      });
      // Pick an ephemeral port outside the application's fixed server range.
      server.findAvailablePort = async () => {
        const probe = net.createServer().listen(0, "127.0.0.1");
        await once(probe, "listening");
        const { port } = probe.address();
        await new Promise((done) => probe.close(done));
        return port;
      };
      server.localModelPolicy = gate;
      server.localModelIdForPath = () => id;
      server.getServerBinaryPath = () => binary;
      server.getFFmpegPath = () => null;
      server.keepResident = true;
      t.after(() => server.stop());

      const send = (text) =>
        isWhisper
          ? server._postInference(Buffer.from(text), "fixture")
          : server.inference([{ role: "user", content: text }]);
      const authorized = (work) => runLocalModelOperation(server, scope, id, work);
      const started = Promise.withResolvers();
      const finish = Promise.withResolvers();
      const startServer = async () => {
        if (isWhisper) return server._doStart(binary);
        server.port = await server.findAvailablePort();
        server.modelPath = binary;
        return server._startWithBinary(
          process.execPath,
          [binary, "--port", String(server.port)],
          process.env,
          3000
        );
      };
      if (preflightOnly) await authorized(startServer);
      const tutorial = authorized(() =>
        withTutorialInference(binary, async () => {
          if (preflightOnly) {
            // A rejected preflight can expose the prompt to the native process
            // without ever reaching the chat completion endpoint.
            await server.countPromptTokens([{ role: "user", content: "PRIVATE_TUTORIAL" }]);
          } else {
            await startServer();
            await send("PRIVATE_TUTORIAL");
          }
          started.resolve();
          await finish.promise;
        })
      );
      // Surface startup faults immediately.
      await Promise.race([started.promise, tutorial]);

      // Overlap another request on the resident child. Only the native streams
      // are ambiguous. Request-owned diagnostics still identify the later work.
      const pipe = once(server.process.stdout, "data");
      await authorized(() => send("ordinary"));
      assert.match(String((await pipe)[0]), /PRIVATE_TUTORIAL/);
      assert.match(log, new RegExp(engine + "-server (transcription|inference) completed"));
      finish.resolve();
      await tutorial;
      const latePipes = Promise.all([
        once(server.process.stdout, "data"),
        once(server.process.stderr, "data"),
      ]);
      await authorized(() => send("after tutorial"));
      for (const [bytes] of await latePipes) assert.match(String(bytes), /PRIVATE_TUTORIAL/);

      // A callback on the original OS handle now starts new work. An expired
      // tutorial lease must not authorize it under the retained verdict.
      verdict = { success: false, code: "POLICY_UNRESOLVABLE" };
      gate.update(verdict);
      const later = Promise.withResolvers();
      const refused = assert.rejects(later.promise, { code: "POLICY_UNRESOLVABLE" });
      let suppressed;
      server.process.once("close", () => {
        logger.warn("resident close diagnostic");
        suppressed = suppressInferenceLog();
        later.resolve(authorized(() => "ran"));
      });
      await server.stop();
      await refused;
      assert.equal(suppressed, false);
      assert.match(log, /resident close diagnostic/);
      assert.doesNotMatch(log, /PRIVATE_TUTORIAL/);
      if (isWhisper) assert.doesNotMatch(server._lastProcessInfo().stderr, /PRIVATE_TUTORIAL/);
    }
  );
}
