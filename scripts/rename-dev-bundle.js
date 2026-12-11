#!/usr/bin/env node
// Gives the dev-run Electron bundle the Sammā identity so macOS permission
// prompts, the Dock, and the Activity Monitor show Sammā instead of
// "Electron" / com.github.Electron. Idempotent: safe to run on every predev.
// The on-disk bundle stays ASCII Samma.app (matches release productName).
//
// What it does to node_modules/electron/dist:
//   1. renames Electron.app -> Samma.app
//   2. rewrites CFBundleName/CFBundleDisplayName/CFBundleIdentifier via plutil
//   3. replaces Resources/electron.icns with the Sammā icon
//   4. updates electron's path.txt, which hardcodes the app path
//   5. ad-hoc re-signs the bundle (macOS only; an edited Info.plist breaks
//      the original signature, and macOS refuses to launch an unsigned mod)
//
// postinstall reverts all of this on a fresh install, which is why it runs
// from predev:main rather than being done once.

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const DIST = path.join(__dirname, "..", "node_modules", "electron", "dist");
const ELECTRON_APP = path.join(DIST, "Electron.app");
const SAMMA_APP = path.join(DIST, "Samma.app");
const ICON = path.join(__dirname, "..", "src", "assets", "icon.icns");
const PATH_TXT = path.join(DIST, "..", "path.txt");

const BUNDLE_ID = "com.corvolabs.samma";

if (process.platform !== "darwin") {
  console.log("dev-bundle-identity: not macOS, skipping (dev identity only matters on the Mac)");
  process.exit(0);
}

if (!fs.existsSync(DIST)) {
  console.log("dev-bundle-identity: node_modules/electron/dist missing, skipping");
  process.exit(0);
}

const appPath = fs.existsSync(SAMMA_APP)
  ? SAMMA_APP
  : fs.existsSync(ELECTRON_APP)
    ? ELECTRON_APP
    : null;
if (!appPath) {
  console.log("dev-bundle-identity: no Electron app bundle in dist, skipping");
  process.exit(0);
}

// 1. Rename the bundle.
if (appPath === ELECTRON_APP) {
  fs.renameSync(ELECTRON_APP, SAMMA_APP);
  console.log("dev-bundle-identity: renamed Electron.app -> Samma.app");
}

// 2. Rewrite the identity keys. plutil is macOS-native and handles Electron's
//    binary Info.plist without a plist dependency.
const plistPath = path.join(SAMMA_APP, "Contents", "Info.plist");
// CFBundleName must match on-disk helper apps (Electron looks up
// `${CFBundleName} Helper.app`). Keep it ASCII "Samma"; DisplayName carries ā.
for (const [key, value] of [
  ["CFBundleName", "Samma"],
  ["CFBundleDisplayName", "Sammā"],
  ["CFBundleIdentifier", BUNDLE_ID],
]) {
  execFileSync("/usr/bin/plutil", ["-replace", key, "-string", value, plistPath]);
}
console.log(`dev-bundle-identity: Info.plist -> Samma / Sammā / ${BUNDLE_ID}`);

// Rename Electron Helper*.app → Samma Helper*.app so the CFBundleName lookup hits.
const frameworksDir = path.join(SAMMA_APP, "Contents", "Frameworks");
for (const suffix of ["", " (GPU)", " (Plugin)", " (Renderer)"]) {
  const from = path.join(frameworksDir, `Electron Helper${suffix}.app`);
  const to = path.join(frameworksDir, `Samma Helper${suffix}.app`);
  if (!fs.existsSync(from)) continue;
  if (fs.existsSync(to)) {
    fs.rmSync(from, { recursive: true, force: true });
    continue;
  }
  fs.renameSync(from, to);
  const helperPlist = path.join(to, "Contents", "Info.plist");
  const exeName = `Samma Helper${suffix}`;
  const exeDir = path.join(to, "Contents", "MacOS");
  const oldExe = path.join(exeDir, `Electron Helper${suffix}`);
  const newExe = path.join(exeDir, exeName);
  if (fs.existsSync(oldExe) && !fs.existsSync(newExe)) {
    fs.renameSync(oldExe, newExe);
  }
  if (fs.existsSync(helperPlist)) {
    execFileSync("/usr/bin/plutil", [
      "-replace",
      "CFBundleExecutable",
      "-string",
      exeName,
      helperPlist,
    ]);
  }
  console.log(`dev-bundle-identity: helper -> ${path.basename(to)}`);
}

// 3. Swap the app icon.
if (fs.existsSync(ICON)) {
  fs.copyFileSync(ICON, path.join(SAMMA_APP, "Contents", "Resources", "electron.icns"));
  console.log("dev-bundle-identity: icon -> Samma");
}

// 4. Fix electron's dist-path pointer, which still names Electron.app.
if (fs.existsSync(PATH_TXT)) {
  const rel = fs.readFileSync(PATH_TXT, "utf8").trim();
  if (rel.includes("Electron.app")) {
    fs.writeFileSync(PATH_TXT, rel.replace(/Electron\.app/g, "Samma.app"));
    console.log("dev-bundle-identity: path.txt -> Samma.app");
  }
}

// 5. Ad-hoc re-sign so the edited plist is valid.
try {
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", SAMMA_APP], {
    stdio: "inherit",
  });
  console.log("dev-bundle-identity: re-signed (ad-hoc)");
} catch (err) {
  console.warn(
    "dev-bundle-identity: codesign failed; macOS may refuse to launch the dev bundle:",
    err.message
  );
  process.exitCode = 1;
}
