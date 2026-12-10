// electron-builder custom mac.sign hook.
//
// Runs the normal @electron/osx-sign pass, then re-signs Parakeet helpers with
// disable-library-validation and re-seals the app. This must happen inside
// sign() — before notarizeIfProvided — because afterSign runs too late and
// would invalidate a notarized ticket.

const { sign } = require("app-builder-lib/out/codeSign/macCodeSign");
const { signMacosParakeetHelpers } = require("./signMacosParakeetHelpers");

module.exports = async function macSign(configuration) {
  await sign(configuration);

  const appPath = configuration.app;
  const identity =
    typeof configuration.identity === "string"
      ? configuration.identity
      : configuration.identity?.name || process.env.CSC_NAME || "-";

  const result = signMacosParakeetHelpers(appPath, { identity });
  if (result.signed.length === 0) {
    console.log("  macSign: no Parakeet helpers to re-sign");
    return;
  }

  console.log(
    `  macSign: signed ${result.signed.length} Parakeet helper file(s) as ${result.identity}` +
      (result.resealed ? " and re-sealed the app" : "")
  );
};
