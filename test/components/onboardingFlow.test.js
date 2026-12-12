const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

const load = () => import("../../src/components/onboarding/flow.ts");

// Accounts are deleted outright in this fork: every launch is a guest session,
// the auth step exists on no route, and the account-only steps (languages,
// use-cases, notes, required-models) are gone with it.
test("the route keeps permissions and the hotkey before setup choice", async () => {
  const { getOnboardingRoute } = await load();
  // finalizeOnboarding registers the dictation hotkey on every path, so every
  // user must grant the mic and see the key they are getting.
  assert.deepEqual(getOnboardingRoute({ setupMode: null, agentAllowed: true }), [
    "permissions",
    "dictation-hotkey",
    "assistant-hotkey",
    "assistant-demo",
    "setup-choice",
  ]);
});

test("policy removes assistant states", async () => {
  const { getOnboardingRoute } = await load();
  const route = getOnboardingRoute({ setupMode: null, agentAllowed: false });
  assert.equal(route.includes("assistant-hotkey"), false);
  assert.equal(route.includes("assistant-demo"), false);
  assert.equal(route.at(-1), "setup-choice");
});

test("setup choice appends the selected two-stage BYOK route", async () => {
  const { getOnboardingRoute } = await load();
  assert.deepEqual(getOnboardingRoute({ setupMode: "byok", agentAllowed: true }), [
    "permissions",
    "dictation-hotkey",
    "assistant-hotkey",
    "assistant-demo",
    "setup-choice",
    "byok-dictation",
    "byok-assistant",
  ]);
});

test("choosing local appends one step", async () => {
  const { getOnboardingRoute } = await load();
  assert.deepEqual(getOnboardingRoute({ setupMode: "local", agentAllowed: true }).slice(-2), [
    "setup-choice",
    "local-setup",
  ]);
  // The one screen covers the assistant row itself, so the policy keeps the step.
  assert.deepEqual(
    getOnboardingRoute({ setupMode: "local", agentAllowed: false }).slice(-1),
    ["local-setup"]
  );
  assert.equal(getOnboardingRoute({ setupMode: "local", agentAllowed: true }).includes("local-dictation"), false);
  assert.equal(getOnboardingRoute({ setupMode: "local", agentAllowed: true }).includes("local-assistant"), false);
});

// Builds before this one saved sessions on the two-stage local picker, with the
// picker's model draft in resume.localModels.
test("a session saved on an old local stage resumes on local-setup", async () => {
  const flow = await load();
  const { createOnboardingSession, getOnboardingRoute, parseOnboardingSession } = flow;
  const { reconcileStepWithRoute } = flow;
  const localRoute = getOnboardingRoute({ setupMode: "local", agentAllowed: true });
  for (const stepId of ["local-dictation", "local-assistant"]) {
    const saved = {
      ...createOnboardingSession(),
      currentStepId: stepId,
      setupMode: "local",
      history: ["permissions", "setup-choice"],
    };
    saved.resume = {
      ...saved.resume,
      localModels: { [stepId]: { provider: "qwen", modelId: "qwen3.5-4b-q4_k_m" } },
    };
    const parsed = parseOnboardingSession(JSON.stringify(saved));
    assert.ok(parsed, `${stepId} still parses`);
    assert.equal(parsed.currentStepId, stepId);
    assert.equal(reconcileStepWithRoute(parsed.currentStepId, localRoute), "local-setup");
  }
});

test("progress gains one dot when local is chosen", async () => {
  const { getOnboardingProgress, getOnboardingRoute } = await load();
  for (const context of [{ agentAllowed: true }, { agentAllowed: false }]) {
    const cloud = getOnboardingRoute({ ...context, setupMode: "cloud" });
    const local = getOnboardingRoute({ ...context, setupMode: "local" });
    const cloudTotal = getOnboardingProgress("setup-choice", cloud).total;
    assert.deepEqual(getOnboardingProgress("local-setup", local), {
      index: cloudTotal,
      total: cloudTotal + 1,
    });
  }
});

test("a confirmed enterprise workspace ends the route at the last guided step", async () => {
  const { getOnboardingRoute } = await load();
  const route = getOnboardingRoute({
    setupMode: null,
    agentAllowed: true,
    skipSetupChoice: true,
  });
  assert.equal(route.at(-1), "assistant-demo");
  assert.equal(route.includes("setup-choice"), false);
  assert.equal(
    getOnboardingRoute({ setupMode: null, agentAllowed: false, skipSetupChoice: true }).at(-1),
    "dictation-hotkey"
  );
});

test("the setup decision step is whichever step precedes setup choice", async () => {
  const { getOnboardingRoute, isSetupDecisionStep } = await load();
  const withChoice = getOnboardingRoute({ setupMode: null, agentAllowed: true });
  assert.equal(isSetupDecisionStep("assistant-demo", withChoice), true);
  assert.equal(isSetupDecisionStep("dictation-hotkey", withChoice), false);

  const managed = getOnboardingRoute({ setupMode: null, agentAllowed: false, skipSetupChoice: true });
  assert.equal(isSetupDecisionStep("dictation-hotkey", managed), true);

  // Provider steps finish their own setup mode; workspace resolution is moot there.
  const byok = getOnboardingRoute({ setupMode: "byok", agentAllowed: true });
  assert.equal(isSetupDecisionStep("byok-assistant", byok), false);
  assert.equal(isSetupDecisionStep("assistant-demo", byok), true);
});

test("macOS accessibility features stay deferred until the permissions screen", async () => {
  const { shouldInitializeMacAccessibilityFeatures } = await load();

  assert.equal(shouldInitializeMacAccessibilityFeatures("auth"), false);
  assert.equal(shouldInitializeMacAccessibilityFeatures("required-models"), false);
  assert.equal(shouldInitializeMacAccessibilityFeatures("permissions"), true);
  assert.equal(shouldInitializeMacAccessibilityFeatures("dictation-hotkey"), true);
});

test("onboarding permission checks use the resolved macOS feature gate", () => {
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");

  assert.ok(
    source.indexOf("const currentStepId = reconcileStepWithRoute") <
      source.indexOf("const permissions = usePermissions")
  );
  assert.ok(
    source.includes(
      "macAccessibilityChecksEnabled: shouldInitializeMacAccessibilityFeatures(currentStepId)"
    )
  );
});

test("no onboarding route hands an older build's pending pick to the tray", () => {
  // The tray applies a pending pick, switching cleanup and the assistant on, only
  // while this flag is set. The local route has already written the user's own
  // switches by then, so no finish may set it.
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");
  assert.doesNotMatch(source, /setItem\(\s*"localSetupPending"/);
  assert.doesNotMatch(source, /hasPendingLocalModels/);
});

test("the local setup step is wired through its helpers", () => {
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");
  // Plan inputs and Proceed live in localSetupFlow.ts, where they are tested.
  assert.match(source, /planLocalSetup\(\{/);
  assert.match(source, /proceedWithLocalSetup\(localSetupPlan, handOff, \(beforeComplete\) =>/);
  assert.match(source, /finalizeOnboarding\("local", beforeComplete\)/);
  // A policy refresh that is loading or failed keeps the plan the step is using.
  assert.match(source, /const localSetupPlan = computedLocalSetupPlan \?\? latchedLocalSetupPlan;/);
  assert.doesNotMatch(source, /buildLocalSetupPlan|applyLocalSetupSettings/);
  // The space read runs only around the choice.
  const steps = String.raw`currentStepId === "setup-choice" \|\| currentStepId === "local-setup"`;
  assert.match(source, new RegExp(String.raw`useLocalSetupSpace\(\s*${steps}\s*\)`));
  // A policy that couldn't be read gets a line instead of a blank card.
  const placeholder = String.raw`<LocalSetupStepPlaceholder\s+message=\{policy\.status === "error"`;
  assert.match(source, new RegExp(String.raw`${placeholder} \? t\("common\.policyUnresolved"\)`));
  // Back during the finish would unmount the step and cancel what Proceed handed on.
  assert.match(source, /backDisabled=\{isFinishing\}/);
});

test("each step asks for its window size, local setup a taller one", async () => {
  const { getOnboardingWindowMode } = await load();
  assert.equal(getOnboardingWindowMode("permissions"), "compact");
  assert.equal(getOnboardingWindowMode("local-setup"), "local-setup");
  for (const id of [
    "dictation-hotkey",
    "assistant-hotkey",
    "assistant-demo",
    "setup-choice",
    "byok-dictation",
    "byok-assistant",
  ]) {
    assert.equal(getOnboardingWindowMode(id), "expanded", id);
  }
});

test("onboarding sizes the window from the current step", () => {
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");
  // The plan placeholder renders on local-setup too, so it gets the same size.
  assert.match(source, /const windowMode = getOnboardingWindowMode\(currentStepId\);/);
  assert.match(source, /setOnboardingWindowMode\?\.\(windowMode\);\s*\}, \[windowMode\]\);/);
});

test("an off-route assistant step clamps to its neighbour, not the end of the route", async () => {
  const { getOnboardingRoute, reconcileStepWithRoute } = await load();
  // agentAllowed false is what a failed policy fetch produces, and it drops both
  // assistant steps from the route. Clamping to route.at(-1) would teleport a
  // user on either step to the route's end; the nearest neighbour keeps them
  // where they were in the flow, with ties going to the earlier step.
  const route = getOnboardingRoute({ setupMode: null, agentAllowed: false });
  assert.equal(route.includes("assistant-hotkey"), false);
  assert.equal(reconcileStepWithRoute("assistant-hotkey", route), "setup-choice");
  assert.equal(reconcileStepWithRoute("assistant-demo", route), "setup-choice");

  // With the agent allowed the steps are on the route and pass through untouched.
  const agentRoute = getOnboardingRoute({ setupMode: null, agentAllowed: true });
  assert.equal(reconcileStepWithRoute("assistant-hotkey", agentRoute), "assistant-hotkey");
});

test("route helpers recover from ineligible steps", async () => {
  const { getNextOnboardingStep, getOnboardingRoute, reconcileStepWithRoute } = await load();
  const route = getOnboardingRoute({ setupMode: null, agentAllowed: true });
  assert.equal(reconcileStepWithRoute("assistant-demo", route), "assistant-demo");
  assert.equal(getNextOnboardingStep("permissions", route), "dictation-hotkey");
  assert.equal(getNextOnboardingStep("setup-choice", route), null);
});

test("progress counts every step the user is shown, once each", async () => {
  const { getOnboardingProgress, getOnboardingRoute } = await load();
  const route = getOnboardingRoute({ setupMode: null, agentAllowed: true });

  // The compact steps render in a frame with no footer, so they carry no row and
  // must not inflate the total.
  assert.equal(getOnboardingProgress("permissions", route), null);

  const counted = route.filter((stepId) => getOnboardingProgress(stepId, route) !== null);
  assert.deepEqual(
    counted.map((stepId) => getOnboardingProgress(stepId, route).index),
    counted.map((_, index) => index)
  );
  assert.deepEqual(getOnboardingProgress("dictation-hotkey", route), { index: 0, total: 4 });
  assert.deepEqual(getOnboardingProgress("setup-choice", route), { index: 3, total: 4 });
});

test("progress total tracks the conditional parts of the route", async () => {
  const { getOnboardingProgress, getOnboardingRoute } = await load();
  const context = { setupMode: null, agentAllowed: true };

  // Dropping the assistant pair shortens the row rather than leaving two dots
  // that can never fill.
  const noAgent = getOnboardingRoute({ ...context, agentAllowed: false });
  assert.equal(getOnboardingProgress("dictation-hotkey", noAgent).total, 2);
  assert.deepEqual(getOnboardingProgress("setup-choice", noAgent), { index: 1, total: 2 });

  // Picking a non-cloud mode appends the provider pair, so the row grows by two
  // at that moment and the last provider step is what fills it.
  const byok = getOnboardingRoute({ ...context, setupMode: "byok" });
  assert.deepEqual(getOnboardingProgress("setup-choice", byok), { index: 3, total: 6 });
  assert.deepEqual(getOnboardingProgress("byok-assistant", byok), { index: 5, total: 6 });
});

test("an off-route step has no position to report", async () => {
  const { getOnboardingProgress, getOnboardingRoute } = await load();
  const route = getOnboardingRoute({ setupMode: "byok", agentAllowed: true });
  assert.deepEqual(getOnboardingProgress("setup-choice", route), { index: 3, total: 6 });
  assert.equal(getOnboardingProgress("local-setup", route), null);
});

test("the tray suppression predicate matches only a step that owns its downloads", async () => {
  const { createOnboardingSession, isDownloadOwningOnboardingStepActive } = await load();
  const on = (currentStepId) =>
    isDownloadOwningOnboardingStepActive(
      JSON.stringify({ ...createOnboardingSession(), currentStepId })
    );

  assert.equal(isDownloadOwningOnboardingStepActive(null), false);
  assert.equal(isDownloadOwningOnboardingStepActive("not json"), false);
  assert.equal(on("permissions"), false);
  // A completed/cleared session (the post-onboarding state) never suppresses.
  assert.equal(on("setup-choice"), false);
});

test("tray ignores local-setup downloads", async () => {
  const { createOnboardingSession, isDownloadOwningOnboardingStepActive } = await load();
  const session = { ...createOnboardingSession(), setupMode: "local" };
  const on = (currentStepId) =>
    isDownloadOwningOnboardingStepActive(JSON.stringify({ ...session, currentStepId }));
  assert.equal(on("local-setup"), true);
  assert.equal(on("setup-choice"), false);
});

test("SetupChoiceStep sends Local straight to its step, with no warning dialog", () => {
  const source = readFileSync("src/components/onboarding/SetupChoiceStep.tsx", "utf8");
  assert.doesNotMatch(source, /warnings\.local|warnings\.\$\{/);
  assert.doesNotMatch(source, /onboarding-setup-warning-hero/);
  assert.match(source, /onClick=\{\(\) => onSelect\("local"\)\}/);
  assert.match(source, /setupChoice\.local\.features\.setup/);
  assert.doesNotMatch(source, /setupChoice\.local\.features\.models/);
});

test("a session written before the resume flags infers its hotkey confirmations", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const preResumeSession = (currentStepId) => {
    const { resume, ...session } = { ...createOnboardingSession(), currentStepId };
    void resume;
    return JSON.stringify(session);
  };

  // The shipped build persists this shape. Read back as "never confirmed", a
  // macOS session resuming past the hotkey step lets finalizeOnboarding replace
  // the chord the user confirmed on that build, with no screen ever showing it.
  const past = parseOnboardingSession(preResumeSession("setup-choice"));
  assert.equal(past.resume.dictationHotkeyConfirmed, true);
  assert.equal(past.resume.assistantHotkeyConfirmed, true);

  // Not yet reached is genuinely unconfirmed: the step still has to be shown, and
  // onboarding stays free to open it on the platform's onboarding chord.
  const before = parseOnboardingSession(preResumeSession("permissions"));
  assert.equal(before.resume.dictationHotkeyConfirmed, false);
  assert.equal(before.resume.assistantHotkeyConfirmed, false);

  // Standing on the step is not having finished it.
  const on = parseOnboardingSession(preResumeSession("dictation-hotkey"));
  assert.equal(on.resume.dictationHotkeyConfirmed, false);
  assert.equal(on.resume.assistantHotkeyConfirmed, false);

  // Nothing else is inferred — a demo the user never ran must still gate Continue.
  assert.equal(past.resume.dictationDemoCompleted, false);
  assert.equal(past.resume.assistantDemoCompleted, false);
});

test("a confirmed enterprise workspace skips the setup choice", async () => {
  const { shouldSkipOnboardingSetupChoice } = await load();
  const base = {
    isSignedIn: true,
    authPath: "account",
    setupMode: null,
    activeWorkspace: { plan: "enterprise", status: "active" },
  };

  assert.equal(shouldSkipOnboardingSetupChoice(base), true);
  assert.equal(shouldSkipOnboardingSetupChoice({ ...base, setupMode: "cloud" }), true);
  assert.equal(shouldSkipOnboardingSetupChoice({ ...base, setupMode: "local" }), false);
  assert.equal(shouldSkipOnboardingSetupChoice({ ...base, authPath: "guest" }), false);
  assert.equal(shouldSkipOnboardingSetupChoice({ ...base, isSignedIn: false }), false);
  assert.equal(shouldSkipOnboardingSetupChoice({ ...base, activeWorkspace: null }), false);
});

test("enterprise workspace entitlement requires a current paid entitlement", async () => {
  const { isEnterpriseWorkspaceEntitled } = await load();
  assert.equal(isEnterpriseWorkspaceEntitled({ plan: "enterprise", status: "active" }), true);
  assert.equal(isEnterpriseWorkspaceEntitled({ plan: "enterprise", status: "trialing" }), true);
  assert.equal(isEnterpriseWorkspaceEntitled({ plan: "enterprise", status: "past_due" }), false);
  assert.equal(isEnterpriseWorkspaceEntitled({ plan: "pro", status: "active" }), false);
  assert.equal(isEnterpriseWorkspaceEntitled(null), false);
});

test("a fresh multi-workspace account resolves its enterprise workspace", async () => {
  const { resolveEnterpriseWorkspaceForOnboarding } = await load();
  const personal = { id: "personal", plan: "pro", status: "active" };
  const enterprise = { id: "enterprise", plan: "enterprise", status: "trialing" };

  assert.equal(resolveEnterpriseWorkspaceForOnboarding(null, [personal, enterprise]), enterprise);
  assert.equal(resolveEnterpriseWorkspaceForOnboarding(personal, [personal, enterprise]), null);
  assert.equal(
    resolveEnterpriseWorkspaceForOnboarding(enterprise, [personal, enterprise]),
    enterprise
  );
});

test("versioned sessions reject malformed or old data", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  assert.equal(parseOnboardingSession(null), null);
  assert.equal(parseOnboardingSession("not json"), null);
  assert.equal(parseOnboardingSession('{"version":1,"currentStepId":"auth"}'), null);

  const session = createOnboardingSession();
  assert.deepEqual(parseOnboardingSession(JSON.stringify(session)), session);

  const legacyV2 = { ...session };
  delete legacyV2.selfHostedRequested;
  delete legacyV2.screenContextRequested;
  delete legacyV2.resume;
  assert.equal(parseOnboardingSession(JSON.stringify(legacyV2)).selfHostedRequested, false);
  assert.equal(parseOnboardingSession(JSON.stringify(legacyV2)).screenContextRequested, false);
  assert.deepEqual(
    parseOnboardingSession(JSON.stringify(legacyV2)).resume,
    createOnboardingSession().resume
  );
  assert.equal(
    parseOnboardingSession(JSON.stringify({ ...session, selfHostedRequested: "yes" })),
    null
  );
  assert.equal(
    parseOnboardingSession(JSON.stringify({ ...session, screenContextRequested: "yes" })),
    null
  );
});

// The permissions step's Enable click must survive the quit-and-reopen macOS
// asks for after granting Screen Recording, or the OS permission lands with
// the Voice Assistant setting still off.
test("a session keeps the screen-context request latch across a relaunch", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const session = { ...createOnboardingSession(), screenContextRequested: true };
  assert.equal(parseOnboardingSession(JSON.stringify(session)).screenContextRequested, true);
});

test("v2 sessions retain safe within-step state without accepting secrets", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const session = createOnboardingSession();
  session.currentStepId = "byok-dictation";
  session.resume.dictationHotkeyConfirmed = true;
  session.resume.dictationDemoCompleted = true;
  session.resume.auth = {
    ...session.resume.auth,
    authMode: "sign-up",
    email: "person@example.com",
    fullName: "Person Example",
  };
  session.resume.byok["byok-dictation"] = {
    selectedProvider: "openai",
    selectedModel: "gpt-4o-mini-transcribe",
    baseUrl: "https://self-hosted.example.com",
    customModel: "whisper-local",
  };

  const serialized = JSON.stringify(session);
  assert.doesNotMatch(serialized, /password|apiKey|cortiClientId|clientSecret/);
  assert.deepEqual(parseOnboardingSession(serialized), session);

  // Corti's client id is one of the safeStorage-encrypted secrets, so a draft
  // written by an older build has to be dropped rather than read back.
  const legacyDraft = JSON.parse(serialized);
  legacyDraft.resume.byok["byok-dictation"].cortiClientId = "client-id";
  assert.deepEqual(parseOnboardingSession(JSON.stringify(legacyDraft)), session);

  const malformedDraft = JSON.parse(serialized);
  malformedDraft.resume.auth.authMode = "unknown";
  malformedDraft.resume.byok["byok-dictation"].selectedProvider = 42;
  const parsed = parseOnboardingSession(JSON.stringify(malformedDraft));
  assert.equal(parsed.resume.auth.authMode, null);
  assert.equal(parsed.resume.byok["byok-dictation"].selectedProvider, "");
});

test("an old build's local model drafts are parsed past and dropped", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const session = createOnboardingSession();
  const old = JSON.parse(JSON.stringify(session));
  old.resume.localModels = {
    "local-dictation": { provider: "oruk", modelId: "orukeet-v0.1.0" },
    "local-assistant": { provider: "qwen", modelId: false },
  };
  const parsed = parseOnboardingSession(JSON.stringify(old));
  assert.deepEqual(parsed, session);
  assert.equal("localModels" in parsed.resume, false);
});

test("an explicit restart clears every persisted route choice and returns to permissions", async () => {
  const { resetOnboardingProgress } = await load();
  const values = new Map([
    ["onboardingSessionV2", '{"currentStepId":"permissions"}'],
    ["onboardingCompleted", "true"],
    ["authenticationSkipped", "true"],
    ["skipAuth", "true"],
    ["localSetupPending", "true"],
    ["pendingLocalModelSelectionsV1", '{"assistant":{"provider":"qwen","modelId":"qwen-9b"}}'],
    ["signInPromptedAt", "1700000000000"],
  ]);
  const storage = {
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };

  resetOnboardingProgress(storage);

  assert.equal(values.get("onboardingCurrentStep"), "0");
  assert.equal(values.has("onboardingSessionV2"), false);
  assert.equal(values.has("onboardingCompleted"), false);
  assert.equal(values.has("authenticationSkipped"), false);
  assert.equal(values.has("skipAuth"), false);
  assert.equal(values.has("localSetupPending"), false);
  assert.equal(values.has("pendingLocalModelSelectionsV1"), false);
  assert.equal(values.has("signInPromptedAt"), false, "a restart is not a sign-in");
});

test("legacy numeric steps migrate conservatively", async () => {
  const { migrateLegacyOnboardingStep } = await load();
  assert.equal(migrateLegacyOnboardingStep(null), "permissions");
  assert.equal(migrateLegacyOnboardingStep("0"), "permissions");
  // Old steps 1-2 predate the old permissions step, so they must resume at
  // the new flow's permissions step rather than past it.
  assert.equal(migrateLegacyOnboardingStep("1"), "permissions");
  assert.equal(migrateLegacyOnboardingStep("2"), "permissions");
  assert.equal(migrateLegacyOnboardingStep("4"), "dictation-hotkey");
  assert.equal(migrateLegacyOnboardingStep("999"), "setup-choice");
});

test("the required-models step is whichever step owns its downloads", async () => {
  const { canLeaveRequiredModels } = await load();
  const check = (loading, missing, refused) =>
    canLeaveRequiredModels({ loading, missing, refused });
  assert.equal(check(true, [], []), false);
  assert.equal(check(false, ["base"], []), false);
  assert.equal(check(false, [], []), true);
  // The organization refused this model, so waiting for it would never end.
  assert.equal(check(false, ["base"], ["base"]), true);
  assert.equal(check(false, ["base", "small"], ["base"]), false);
});

test("a rotated token keeps a step that owns downloads up through the policy refetch", async () => {
  const { createOnboardingSession, keepsOnboardingStepThroughPolicyRefetch } = await load();
  const session = (currentStepId) =>
    JSON.stringify({ ...createOnboardingSession(), currentStepId });
  const keeps = (overrides) =>
    keepsOnboardingStepThroughPolicyRefetch({
      showOnboarding: true,
      sessionValue: session("local-setup"),
      policyAccountId: "account",
      lastResolvedAccountId: "account",
      ...overrides,
    });

  assert.equal(keeps({}), true);
  assert.equal(keeps({ sessionValue: session("required-models") }), true);
  assert.equal(keeps({ sessionValue: session("setup-choice") }), false, "nothing to lose elsewhere");
  assert.equal(keeps({ showOnboarding: false }), false);
  assert.equal(keeps({ lastResolvedAccountId: "someone-else" }), false, "another account reloads");
  assert.equal(keeps({ policyAccountId: null, lastResolvedAccountId: null }), false, "suspended");
});
