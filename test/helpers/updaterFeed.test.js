const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { CancellationToken } = require("builder-util-runtime");
const { MacUpdater } = require("electron-updater/out/MacUpdater");
const { ElectronAppAdapter } = require("electron-updater/out/ElectronAppAdapter");
const { GitHubProvider } = require("electron-updater/out/providers/GitHubProvider");
const { PublishManager } = require("app-builder-lib/out/publish/PublishManager");
const { Platform } = require("app-builder-lib");
const { Arch } = require("builder-util");
const builder = require("../../electron-builder.json");
const packageVersion = require("../../package.json").version;

function mockProperty(t, object, name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(object, name);
  Object.defineProperty(object, name, {
    value,
    writable: true,
    configurable: true,
    enumerable: true,
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(object, name, descriptor);
    else delete object[name];
  });
}

// Exercise electron-builder's actual afterPack writer and electron-updater's
// actual packaged-config loader, provider factory, channel setter and selection.
async function writePackagedConfig(resourcesPath, arch) {
  let afterPack;
  const packager = {
    config: builder,
    platform: Platform.MAC,
    platformSpecificBuildOptions: builder.mac,
    appInfo: { version: packageVersion, updaterCacheDirName: "samma-updater" },
    info: { config: builder, appInfo: { version: packageVersion, channel: null } },
    expandMacro: (value) => value,
    cancellationToken: new CancellationToken(),
    onAfterPack: (callback) => (afterPack = callback),
    onArtifactCreated() {},
    getResourcesDir: () => resourcesPath,
  };
  new PublishManager(packager, { publish: "never" });
  await afterPack({
    packager,
    electronPlatformName: "darwin",
    appOutDir: resourcesPath,
    arch: Arch[arch],
    targets: [{ name: "dmg" }, { name: "zip" }],
  });
}

const stableRelease = {
  tag_name: "v1.12.4",
  name: "Samma 1.12.4",
  body: "Desktop app update",
  draft: false,
  prerelease: false,
};
const helper = { ...stableRelease, tag_name: "meeting-aec-helper-v1.0.0" };
const newerNonAppReleases = [
  { ...helper, tag_name: "linux-text-monitor-v1.1.0" },
  helper,
  { ...stableRelease, tag_name: "v2.0.0-beta.1", prerelease: true },
  { ...stableRelease, tag_name: "v2.0.0", prerelease: true },
  { ...stableRelease, tag_name: "v3.0.0", draft: true },
];
const feedXml = `<feed><entry><title>Native helper</title><link href="https://github.com/jakebutler/Samma/releases/tag/meeting-aec-helper-v1.0.0"/><content>Helper notes</content></entry></feed>`;

async function setup(
  t,
  {
    arch = "arm64",
    translated = false,
    probeFails = false,
    releases = [...newerNonAppReleases, stableRelease],
    pages,
    version = "1.12.4",
    requestError,
    currentVersion = "1.12.3",
    personal = false,
  } = {}
) {
  const resourcesPath = await fs.mkdtemp(path.join(os.tmpdir(), "samma-updater-feed-"));
  t.after(() => fs.rm(resourcesPath, { recursive: true, force: true }));
  await writePackagedConfig(resourcesPath, arch);
  if (personal) {
    await fs.writeFile(
      path.join(resourcesPath, "PERSONAL-UNNOTARIZED"),
      "PERSONAL / UNNOTARIZED\n"
    );
  }
  mockProperty(t, process, "platform", "darwin");
  mockProperty(t, process, "arch", arch);
  mockProperty(t, process, "resourcesPath", resourcesPath);
  mockProperty(t, process.env, "NODE_ENV", "test");
  // Even a developer's token must not switch a public feed to the private provider.
  mockProperty(t, process.env, "GH_TOKEN", "unused-test-token");
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: true,
    getVersion: () => currentVersion,
    getName: () => "Samma",
    whenReady: async () => {},
  });
  const nativeUpdater = new EventEmitter();
  const originalLoad = Module._load;
  let autoUpdater;
  let manager;
  t.mock.method(Module, "_load", function (request, parent, isMain) {
    if (request === "electron") return { app, autoUpdater: nativeUpdater };
    if (request === "electron-updater") return { autoUpdater };
    if (request === "child_process") {
      return {
        execSync() {
          if (probeFails) throw new Error("unknown sysctl key");
          return translated ? "1\n" : "0\n";
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  });
  autoUpdater = new MacUpdater(undefined, new ElectronAppAdapter(app));
  autoUpdater.stagingUserIdPromise = { value: Promise.resolve("test-staging-id") };
  t.mock.method(autoUpdater, "setFeedURL", () => assert.fail("must use packaged feed config"));
  const modulePath = require.resolve("../../src/updater.js");
  delete require.cache[modulePath];
  const UpdateManager = require(modulePath);
  manager = new UpdateManager();
  t.after(() => manager.cleanup());
  const urls = [];
  const expectedArch = arch === "arm64" || translated ? "arm64" : "x64";
  const channelPrefix = personal ? "personal-unnotarized" : "latest";
  const zipName = personal
    ? `Samma-${version}-${expectedArch}-PERSONAL-UNNOTARIZED.zip`
    : `Samma-${version}-${expectedArch}.zip`;
  autoUpdater.httpExecutor = {
    async request(options) {
      const url = `${options.protocol}//${options.hostname}${options.path}`;
      urls.push(url);
      if (url === "https://github.com/jakebutler/Samma/releases.atom") return feedXml;
      if (url === "https://github.com/jakebutler/Samma/releases/latest") {
        return JSON.stringify({ tag_name: helper.tag_name });
      }
      if (url.includes(`/releases/download/${helper.tag_name}/`)) {
        throw new Error("Helper release has no desktop update manifest");
      }
      const api = new URL(url);
      if (
        api.origin === "https://api.github.com" &&
        api.pathname === "/repos/jakebutler/Samma/releases"
      ) {
        if (requestError === "api") throw new Error("GitHub API unavailable");
        assert.equal(api.searchParams.get("per_page"), "100");
        return JSON.stringify(
          pages ? (pages[Number(api.searchParams.get("page")) - 1] ?? []) : releases
        );
      }
      if (
        url ===
        `https://github.com/jakebutler/Samma/releases/download/v1.12.4/${channelPrefix}-${expectedArch}-mac.yml`
      ) {
        if (requestError === "manifest") throw new Error("missing architecture manifest");
        return `version: ${version}\nfiles:\n  - url: ${zipName}\n    sha512: dGVzdA==\n`;
      }
      assert.fail(`unexpected update request: ${url}`);
    },
  };
  return { manager, autoUpdater, urls, expectedArch, channelPrefix, zipName };
}

for (const scenario of [
  { name: "native arm64", arch: "arm64" },
  { name: "native x64", arch: "x64" },
  { name: "x64 on Rosetta", arch: "x64", translated: true },
  { name: "Intel without Rosetta sysctl", arch: "x64", probeFails: true },
]) {
  test(`packaged public GitHub feed selects stable ${scenario.name} manifest past helper releases`, async (t) => {
    const { manager, autoUpdater, urls, expectedArch } = await setup(t, scenario);
    assert.equal(autoUpdater.clientPromise, null, "provider is loaded lazily from app-update.yml");
    assert.equal(autoUpdater.allowPrerelease, false);
    assert.equal(autoUpdater.allowDowngrade, false, "reset after the real channel setter");
    assert.equal(autoUpdater.autoDownload, false);
    assert.equal(autoUpdater.channel, `latest-${expectedArch}`);
    const result = await manager.checkForUpdates();
    assert.equal(result.updateAvailable, true);
    assert.equal(result.version, "1.12.4");
    assert.equal(result.releaseNotes, stableRelease.body, "never borrow helper release notes");
    const provider = await autoUpdater.clientPromise;
    assert.ok(provider instanceof GitHubProvider);
    assert.equal(provider.options.owner, "jakebutler");
    assert.equal(provider.options.repo, "Samma");
    assert.equal(provider.options.private, false);
    const files = MacUpdater.filterFilesForArch(
      provider.resolveFiles(autoUpdater.updateInfoAndProvider.info),
      expectedArch === "arm64"
    );
    assert.equal(files.length, 1);
    assert.equal(
      files[0].url.href,
      `https://github.com/jakebutler/Samma/releases/download/v1.12.4/Samma-1.12.4-${expectedArch}.zip`
    );
    assert.equal(urls.length, 3, "Atom, stable releases list, exact architecture manifest only");
  });
}

test("helper releases cannot hide an app release on the next API page", async (t) => {
  const { manager, urls } = await setup(t, { pages: [Array(100).fill(helper), [stableRelease]] });
  assert.equal((await manager.checkForUpdates()).updateAvailable, true);
  assert.ok(
    urls.includes("https://api.github.com/repos/jakebutler/Samma/releases?per_page=100&page=2")
  );
});

test("a maintenance release listed first cannot hide a newer stable version on another page", async (t) => {
  const maintenance = { ...stableRelease, tag_name: "v1.12.3" };
  const { manager } = await setup(t, {
    pages: [[maintenance, ...Array(99).fill(helper)], [stableRelease]],
  });
  assert.equal((await manager.checkForUpdates()).version, "1.12.4");
});

test("a repository with only helpers or prereleases offers no update", async (t) => {
  const { manager, urls } = await setup(t, { releases: newerNonAppReleases });
  await assert.rejects(manager.checkForUpdates(), { code: "ERR_UPDATER_NO_PUBLISHED_VERSIONS" });
  assert.equal(urls.length, 2);
});

for (const version of ["2.0.0-beta.1", "2.0.0-alpha.1", "1.12.5", "not-a-version"]) {
  test(`a stable tag cannot advertise a different manifest version (${version})`, async (t) => {
    const { manager } = await setup(t, { version });
    await assert.rejects(manager.checkForUpdates(), { code: "ERR_UPDATER_INVALID_VERSION" });
    assert.equal(manager.updateAvailable, false);
  });
}

test("an older stable manifest cannot downgrade an architecture channel", async (t) => {
  const { autoUpdater } = await setup(t);
  assert.equal(await autoUpdater.isUpdateAvailable({ version: "1.12.2" }), false);
});

for (const requestError of ["api", "manifest"]) {
  test(`${requestError} failure never falls back to helper, shared or prerelease channels`, async (t) => {
    const { manager, urls } = await setup(t, { requestError });
    await assert.rejects(manager.checkForUpdates(), /unavailable|missing architecture manifest/);
    assert.equal(manager.updateAvailable, false);
    assert.ok(
      urls.every(
        (url) =>
          !url.includes("latest-mac.yml") &&
          !url.includes("beta-mac.yml") &&
          !url.includes("/releases/latest")
      )
    );
  });
}

test("a prerelease app version does not enable prerelease feeds", async (t) => {
  const { manager, autoUpdater } = await setup(t, { currentVersion: "1.12.3-beta.1" });
  assert.equal(autoUpdater.allowPrerelease, false);
  assert.equal((await manager.checkForUpdates()).version, "1.12.4");
});

for (const arch of ["arm64", "x64"]) {
  test(`a personal ${arch} build requests personal-unnotarized-${arch}-mac.yml, not latest-${arch}`, async (t) => {
    const { manager, autoUpdater, urls, expectedArch, zipName } = await setup(t, {
      arch,
      personal: true,
    });
    assert.equal(expectedArch, arch);
    assert.equal(autoUpdater.channel, `personal-unnotarized-${arch}`);
    const result = await manager.checkForUpdates();
    assert.equal(result.updateAvailable, true);
    assert.ok(
      urls.includes(
        `https://github.com/jakebutler/Samma/releases/download/v1.12.4/personal-unnotarized-${arch}-mac.yml`
      )
    );
    assert.equal(
      urls.some((url) => url.includes(`latest-${arch}-mac.yml`)),
      false
    );
    assert.equal(zipName, `Samma-1.12.4-${arch}-PERSONAL-UNNOTARIZED.zip`);
    const provider = await autoUpdater.clientPromise;
    const files = MacUpdater.filterFilesForArch(
      provider.resolveFiles(autoUpdater.updateInfoAndProvider.info),
      arch === "arm64"
    );
    assert.equal(files[0].url.pathname.endsWith(`/${zipName}`), true);
  });
}
