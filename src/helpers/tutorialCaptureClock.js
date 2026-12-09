const os = require("node:os");

function nowMs() {
  // Linux hrtime excludes suspend. libuv reads boot time for os.uptime().
  // On macOS hrtime uses the same continuous clock as the native click tap.
  if (process.platform === "linux") return Math.round(os.uptime() * 1000);
  return Number(process.hrtime.bigint() / 1000000n);
}

module.exports = { nowMs };
