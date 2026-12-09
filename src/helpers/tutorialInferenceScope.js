const { AsyncLocalStorage } = require("node:async_hooks");

const requests = new AsyncLocalStorage();
const privateProcesses = new WeakSet();

function withTutorialInference(whisperModelPath, work) {
  return requests.run({ whisperModelPath }, work);
}

function suppressInferenceLog() {
  return !!requests.getStore();
}

// Child handles and maintenance timers belong to the resident server. Their
// callbacks can run long after the launching request has released its lease.
function asResidentServer(work, ...args) {
  const { withoutLocalModelOperation } = require("./localModelPolicyGate");
  return requests.run(undefined, withoutLocalModelOperation, work, ...args);
}

// Native pipes do not tag requests. Even after HTTP cancellation, a decoder
// can still print private output. Drop raw bytes from the first private POST
// until this particular child exits, including bytes used in crash diagnostics.
function markTutorialServer(child) {
  if (!requests.getStore()) return;
  if (!child) throw Object.assign(new Error("Local server changed"), { code: "LOCAL_MODEL_BUSY" });
  privateProcesses.add(child);
}

function allowServerStdio(child) {
  return !!child && !privateProcesses.has(child);
}

function assertTutorialEndpoint(server) {
  const request = requests.getStore();
  if (
    request &&
    (server.isRemote ||
      server.hostname !== "127.0.0.1" ||
      server.modelPath !== request.whisperModelPath)
  )
    throw Object.assign(new Error("Whisper endpoint changed"), { code: "LOCAL_MODEL_BUSY" });
}

module.exports = {
  withTutorialInference,
  suppressInferenceLog,
  asResidentServer,
  markTutorialServer,
  allowServerStdio,
  assertTutorialEndpoint,
};
