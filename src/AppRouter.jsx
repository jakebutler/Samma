import React, { Suspense, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import App from "./App.jsx";
import MeetingNotificationOverlay from "./components/MeetingNotificationOverlay.tsx";
import { PermissionGuideOverlay } from "./components/onboarding/PermissionGuideOverlay";
import BackgroundModelDownloadTray from "./components/onboarding/BackgroundModelDownloadTray.tsx";
import { LEGACY_ONBOARDING_STEP_KEY, ONBOARDING_SESSION_KEY } from "./components/onboarding/flow";
import { useControlPanelWindowDrag } from "./hooks/useControlPanelWindowDrag";
import { useTheme } from "./hooks/useTheme";
import { usePolicyStore } from "./stores/policyStore";
import { useSettingsStore } from "./stores/settingsStore";
import { SammaTile } from "./components/brand/SammaMark";
import { resolveSettledControlPanelWindowMode } from "./utils/controlPanelWindowMode.ts";
import { isAgentWindow, isControlPanelWindow } from "./utils/windowContext.ts";

// Either marker means the flow is mid-way: the legacy step key is kept for
// back-compat, the v2 session is what the rebuilt flow actually persists.
const isOnboardingInProgress = () =>
  localStorage.getItem(LEGACY_ONBOARDING_STEP_KEY) !== null ||
  localStorage.getItem(ONBOARDING_SESSION_KEY) !== null;

const ControlPanel = React.lazy(() => import("./components/ControlPanel.tsx"));
const OnboardingFlow = React.lazy(() => import("./components/OnboardingFlow.tsx"));
const AgentWindow = React.lazy(() => import("./components/agent/AgentWindow.tsx"));

export default function AppRouter() {
  useTheme();
  const { t } = useTranslation();
  const deviceReady = usePolicyStore((state) => state.deviceReady);
  const policyCode = usePolicyStore((state) => state.code);
  const policyStatus = usePolicyStore((state) => state.status);
  const localOnly = usePolicyStore((state) => state.localOnly);
  const requireSignIn = usePolicyStore((state) => state.requireSignIn);
  const workspaceRequired = usePolicyStore((state) => state.workspaceRequired);
  useEffect(() => {
    void usePolicyStore.getState().bootstrap();
  }, []);
  useEffect(() => {
    if (
      deviceReady &&
      isControlPanelWindow() &&
      (requireSignIn ||
        policyCode === "DEVICE_POLICY_INVALID" ||
        (localOnly && policyStatus === "error"))
    )
      void window.electronAPI?.setOnboardingWindowMode?.("restore");
  }, [deviceReady, requireSignIn, policyCode, localOnly, policyStatus]);
  if (!deviceReady) return <LoadingFallback />;
  if (policyCode === "DEVICE_POLICY_INVALID") {
    return <LoadingFallback message={t("common.devicePolicyInvalid")} error />;
  }
  if (requireSignIn) return <LoadingFallback error message={t("common.signInPolicyUnsupported")} />;
  if (localOnly && policyStatus === "error") {
    return (
      <LoadingFallback
        error
        message={t(
          workspaceRequired ? "common.deviceWorkspaceUnavailable" : "common.managedPolicyConflict"
        )}
      />
    );
  }
  const params = window.location.search;

  if (params.includes("permission-guide=true")) return <PermissionGuideOverlay />;

  if (params.includes("meeting-notification=true")) {
    return <MeetingNotificationOverlay />;
  }

  // Before MainApp: it reports the onboarding state, which only the dictation
  // window and the control panel may do.
  if (isAgentWindow()) {
    return (
      <Suspense fallback={null}>
        <AgentWindow />
      </Suspense>
    );
  }

  return <MainApp />;
}

function MainApp() {
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [postOnboardingSettingsSection, setPostOnboardingSettingsSection] = useState(undefined);

  const isControlPanel = isControlPanelWindow();
  const isDictationPanel = !isControlPanel;
  // Covers every surface this window hosts: onboarding, reauth, the panel.
  useControlPanelWindowDrag(isControlPanel);

  useEffect(() => {
    // Dictation supplies startup preferences, including on a hidden launch.
    // Opening the control panel can retry a destination that was unavailable.
    const { noteFilesEnabled, noteFilesPath } = useSettingsStore.getState();
    void window.electronAPI?.noteFilesSetEnabled?.(noteFilesEnabled, noteFilesPath || undefined, {
      startup: true,
    });
  }, []);

  useEffect(() => {
    if (isControlPanel) {
      import("./components/ControlPanel.tsx").catch(() => {});

      if (!localStorage.getItem("onboardingCompleted")) {
        import("./components/OnboardingFlow.tsx").catch(() => {});
      }
    }
  }, [isControlPanel]);

  useEffect(() => {
    const resolved = localStorage.getItem("onboardingCompleted") === "true";
    if (isControlPanel) setShowOnboarding(!resolved);
    if (isDictationPanel && !resolved) {
      // Keep the dictation overlay hidden during onboarding — OnboardingFlow
      // shows it explicitly when the user reaches the activation step.
      window.electronAPI?.hideWindow?.();
    }

    setIsLoading(false);
  }, [isControlPanel, isDictationPanel]);

  useEffect(() => {
    if (
      isControlPanel &&
      localStorage.getItem("onboardingCompleted") === "true" &&
      !isOnboardingInProgress()
    )
      void window.electronAPI?.setOnboardingWindowMode?.("restore");
  }, [isControlPanel]);

  const settledControlPanelWindowMode = resolveSettledControlPanelWindowMode({
    isControlPanel,
    isLoading,
    isWaitingForPolicyStart: false,
    showOnboarding,
    needsReauth: false,
  });

  useEffect(() => {
    if (!settledControlPanelWindowMode) return;
    // The main process waits for this renderer decision before showing the
    // control panel, preventing a fresh install from flashing at 1200×800
    // before its route-appropriate window mode is applied.
    void window.electronAPI?.setOnboardingWindowMode?.(settledControlPanelWindowMode);
  }, [settledControlPanelWindowMode]);

  useEffect(() => {
    if (isLoading) return;

    const onboardingCompleted = localStorage.getItem("onboardingCompleted") === "true";
    const normalAppVisible = onboardingCompleted && (!isControlPanel || !showOnboarding);
    // Main starts fail-closed. Only a renderer that has resolved the route and
    // actually committed the normal app may release global hotkeys and popup
    // surfaces; fresh installs and onboarding reloads keep them suppressed.
    void window.electronAPI?.setOnboardingActive?.(!normalAppVisible);
  }, [isControlPanel, isLoading, showOnboarding]);

  const handleOnboardingComplete = (options) => {
    if (options?.openSettings) {
      setPostOnboardingSettingsSection("transcription");
    }
    setShowOnboarding(false);
    localStorage.setItem("onboardingCompleted", "true");
  };

  if (isLoading) {
    return <LoadingFallback />;
  }

  if (isControlPanel && showOnboarding) {
    return (
      <Suspense fallback={<LoadingFallback />}>
        <OnboardingFlow onComplete={handleOnboardingComplete} />
        <BackgroundModelDownloadTray placement="onboarding" />
      </Suspense>
    );
  }

  return isControlPanel ? (
    <Suspense fallback={<LoadingFallback />}>
      <ControlPanel initialSettingsSection={postOnboardingSettingsSection} />
      <BackgroundModelDownloadTray />
    </Suspense>
  ) : (
    <App />
  );
}

function LoadingFallback({ message, error = false, action }) {
  const { t } = useTranslation();
  const fallbackMessage = message || t("common.loading");

  return (
    <div className="min-h-screen bg-background flex items-center justify-center">
      <div className="flex flex-col items-center gap-4 animate-[scale-in_300ms_ease-out]">
        <SammaTile
          animated={!error}
          speed={5}
          className="size-14 rounded-[15px] shadow-(--shadow-brand-tile)"
        />
        {fallbackMessage && (
          <p className="text-[13px] font-medium text-muted-foreground dark:text-foreground/60 tracking-[-0.01em]">
            {fallbackMessage}
          </p>
        )}
        {action}
      </div>
    </div>
  );
}
