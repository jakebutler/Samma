import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { AlertTriangle, Check, Eye, Gift, Plus, RefreshCw, Star, Wrench, X } from "../icons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/dialog";
import ApiKeyInput from "../ui/ApiKeyInput";
import { GetApiKeyLink } from "../ui/GetApiKeyLink";
import { Progress } from "../ui/progress";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { usePanelVisible } from "../ui/usePanelVisible";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import type { ModelCapability } from "../../config/inferenceScopes";
import { isLlmSelectionAllowed } from "../../stores/policyRules";
import { selectPolicyEffectiveSettings, useSettingsStore } from "../../stores/settingsStore";
import {
  disableFreeMode,
  enableFreeMode,
  resolvedSelections,
} from "../../stores/openRouterFreeMode";
import {
  fetchFreeModeUsage,
  getFreeModeRevision,
  getFreeRosterRefreshState,
  readFreeHealth,
  readFreeModeAccountLimit,
  readFreeModeAnswer,
  readFreeModeSettings,
  readFreeRoster,
  refreshFreeRoster,
  ensureFreeRosterFresh,
  subscribeFreeMode,
  updateFreeModeSettings,
  type FreeModeUsage,
} from "../../services/ai/openRouterFreeState";
import {
  canServe,
  freeModelChain,
  rankFreeModels,
  type FreeModel,
} from "../../utils/openRouterFreeModels";
import { scopesOnFreeMode, type FreeModeScope } from "../../utils/openRouterFreeModePlan";
import { createExternalLinkHandler } from "../../utils/externalLinks";

const OPENROUTER_KEYS_URL = "https://openrouter.ai/keys";
const OPENROUTER_PRIVACY_URL = "https://openrouter.ai/settings/privacy";

// The three kinds of request Free mode orders its models for.
const CHAINS = [
  { id: "text", needs: [] },
  { id: "tools", needs: ["tools"] },
  { id: "vision", needs: ["tools", "image"] },
] as const satisfies readonly { id: string; needs: readonly ModelCapability[] }[];

type ChainId = (typeof CHAINS)[number]["id"];

// The order a feature's own requests mostly follow, shown first on its tab.
const FEATURE_CHAIN: Record<FreeModeScope, ChainId> = {
  dictationCleanup: "text",
  dictationTranslation: "text",
  noteFormatting: "text",
  dictationAgent: "tools",
  chatIntelligence: "tools",
};

const COOLDOWN_REASONS = new Set([
  "PROVIDER_RATE_LIMITED",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_TIMEOUT",
  "PROVIDER_MODEL_NOT_FOUND",
  "PROVIDER_ACCESS_DENIED",
]);

// Re-read the clock while the card shows, so "back in a minute" counts down.
function useNow(active: boolean, everyMs = 15_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [active, everyMs]);
  return now;
}

function relativeTime(target: number, now: number, language: string): string {
  const seconds = Math.round((target - now) / 1000);
  const format = new Intl.RelativeTimeFormat(language, { numeric: "auto" });
  const magnitude = Math.abs(seconds);
  if (magnitude < 60) return format.format(seconds, "second");
  if (magnitude < 3600) return format.format(Math.round(seconds / 60), "minute");
  if (magnitude < 86_400) return format.format(Math.round(seconds / 3600), "hour");
  return format.format(Math.round(seconds / 86_400), "day");
}

interface OpenRouterFreeModeCardProps {
  /** The feature whose tab the card sits on; its switch covers this feature only. */
  scope: FreeModeScope;
  /** The features that have a tab, so the card never names one the user can't open. */
  visibleScopes: readonly FreeModeScope[];
  onOpenSpeechToText?: () => void;
}

export default function OpenRouterFreeModeCard({
  scope,
  visibleScopes,
  onOpenSpeechToText,
}: OpenRouterFreeModeCardProps) {
  const { t, i18n } = useTranslation();
  const feature = t(`settingsPage.llms.tabs.${scope}`);
  const visible = usePanelVisible();
  const now = useNow(visible);
  const policyState = usePolicySnapshot();
  const allowed = isLlmSelectionAllowed(policyState, { mode: "providers", provider: "openrouter" });

  const apiKey = useSettingsStore((s) => s.openrouterApiKey);
  const setApiKey = useSettingsStore((s) => s.setOpenrouterApiKey);
  const onScopes = useSettingsStore(
    useShallow((settings) =>
      scopesOnFreeMode(resolvedSelections(selectPolicyEffectiveSettings(settings, policyState)))
    )
  );
  const transcriptionLocal = useSettingsStore(
    (settings) => selectPolicyEffectiveSettings(settings, policyState).transcriptionMode === "local"
  );

  const revision = useSyncExternalStore(subscribeFreeMode, getFreeModeRevision);
  const state = useMemo(
    () => ({
      roster: readFreeRoster(),
      settings: readFreeModeSettings(),
      health: readFreeHealth(now),
      answer: readFreeModeAnswer(),
      accountLimit: readFreeModeAccountLimit(now),
      refresh: getFreeRosterRefreshState(),
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [revision, now]
  );
  const { roster, settings, health, answer, accountLimit, refresh } = state;

  const on = onScopes.includes(scope);
  const alsoOn = onScopes.filter((other) => other !== scope && visibleScopes.includes(other));
  const hasKey = Boolean(apiKey.trim());

  const [chainId, setChainId] = useState<ChainId>(FEATURE_CHAIN[scope]);
  const [confirming, setConfirming] = useState(false);
  const [usage, setUsage] = useState<FreeModeUsage | null>(null);

  // The list is refreshed when the card is first shown with the feature on Free mode.
  useEffect(() => {
    if (visible && on) ensureFreeRosterFresh();
  }, [visible, on]);

  // Today's count follows the key, and each answer or limit, which moves it.
  const answeredAt = answer?.at ?? 0;
  const limitedAt = accountLimit?.at ?? 0;
  useEffect(() => {
    if (!visible || !on || !hasKey) {
      setUsage(null);
      return;
    }
    let stale = false;
    void fetchFreeModeUsage(apiKey).then((result) => {
      if (!stale) setUsage(result);
    });
    return () => {
      stale = true;
    };
  }, [visible, on, hasKey, apiKey, answeredAt, limitedAt]);

  const handleToggle = useCallback(
    (next: boolean) => {
      if (!next) {
        disableFreeMode(scope);
        return;
      }
      if (!allowed) return;
      if (readFreeModeSettings().privacyAcknowledged) enableFreeMode(scope);
      else setConfirming(true);
    },
    [allowed, scope]
  );

  const confirmEnable = useCallback(() => {
    updateFreeModeSettings({ privacyAcknowledged: true });
    enableFreeMode(scope);
    setConfirming(false);
  }, [scope]);

  const chain = CHAINS.find(({ id }) => id === chainId) ?? CHAINS[0];
  const rows = useMemo(() => {
    const ranked = rankFreeModels(roster, chain.needs, settings);
    const order = freeModelChain(roster, chain.needs, settings, health, now);
    const inChain = order
      .map((id) => ranked.find((model) => model.id === id))
      .filter((model): model is FreeModel => Boolean(model));
    const standby = ranked.filter((model) => !order.includes(model.id));
    const excluded = (roster?.models ?? []).filter(
      (model) => settings.excluded.includes(model.id) && canServe(model, chain.needs)
    );
    return { inChain, standby, excluded };
  }, [roster, chain, settings, health, now]);

  const togglePin = (id: string) =>
    updateFreeModeSettings({ pinned: settings.pinned === id ? "" : id });
  const exclude = (id: string) =>
    updateFreeModeSettings({
      excluded: [...settings.excluded.filter((other) => other !== id), id],
      ...(settings.pinned === id ? { pinned: "" } : {}),
    });
  const include = (id: string) =>
    updateFreeModeSettings({ excluded: settings.excluded.filter((other) => other !== id) });

  const statusLine = !allowed
    ? t("settingsPage.freeMode.policyBlocked")
    : alsoOn.length > 0
      ? t("settingsPage.freeMode.alsoOn", {
          features: new Intl.ListFormat(i18n.language, { type: "conjunction" }).format(
            alsoOn.map((other) => t(`settingsPage.llms.tabs.${other}`))
          ),
        })
      : null;

  const privacyBody = t("settingsPage.freeMode.privacy.body");

  const renderModel = (model: FreeModel, role: string, muted = false) => {
    const cooling = health[model.id];
    const reason = cooling
      ? t(
          `settingsPage.freeMode.cooling.${
            COOLDOWN_REASONS.has(cooling.code) ? cooling.code : "other"
          }`
        )
      : null;
    const isExcluded = settings.excluded.includes(model.id);
    const isPinned = settings.pinned === model.id;
    return (
      <li
        key={model.id}
        className={`flex items-center gap-3 px-4 py-2 ${muted ? "opacity-60" : ""}`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-xs font-medium text-foreground">{model.name}</span>
            <Badge variant={role === "primary" ? "default" : "outline"} className="px-2 py-0">
              {role === "primary"
                ? t("settingsPage.freeMode.role.primary")
                : role === "standby"
                  ? t("settingsPage.freeMode.role.standby")
                  : role === "excluded"
                    ? t("settingsPage.freeMode.role.excluded")
                    : t("settingsPage.freeMode.role.fallback", { n: role })}
            </Badge>
            {model.tools && (
              <span
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
                title={t("settingsPage.freeMode.capability.tools")}
              >
                <Wrench className="size-3" aria-hidden="true" />
                <span className="sr-only">{t("settingsPage.freeMode.capability.tools")}</span>
              </span>
            )}
            {model.image && (
              <span
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
                title={t("settingsPage.freeMode.capability.image")}
              >
                <Eye className="size-3" aria-hidden="true" />
                <span className="sr-only">{t("settingsPage.freeMode.capability.image")}</span>
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground/80">
            <span dir="ltr" className="font-mono">
              {model.id}
            </span>
            {model.uptime !== null && (
              <>
                {" · "}
                {t("settingsPage.freeMode.uptime", { percent: Math.round(model.uptime) })}
              </>
            )}
          </p>
          {cooling && reason && (
            <p className="mt-0.5 text-[11px] text-warning">
              {t("settingsPage.freeMode.cooling.until", {
                reason,
                when: relativeTime(cooling.until, now, i18n.language),
              })}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {!isExcluded && (
            <button
              type="button"
              onClick={() => togglePin(model.id)}
              aria-pressed={isPinned}
              aria-label={t(
                isPinned
                  ? "settingsPage.freeMode.actions.unpin"
                  : "settingsPage.freeMode.actions.pin",
                { model: model.name }
              )}
              title={t(
                isPinned
                  ? "settingsPage.freeMode.actions.unpin"
                  : "settingsPage.freeMode.actions.pin",
                { model: model.name }
              )}
              className={`flex size-7 items-center justify-center rounded transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                isPinned ? "text-primary" : "text-muted-foreground/70 hover:text-foreground"
              }`}
            >
              <Star className="size-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => (isExcluded ? include(model.id) : exclude(model.id))}
            aria-label={t(
              isExcluded
                ? "settingsPage.freeMode.actions.include"
                : "settingsPage.freeMode.actions.exclude",
              { model: model.name }
            )}
            title={t(
              isExcluded
                ? "settingsPage.freeMode.actions.include"
                : "settingsPage.freeMode.actions.exclude",
              { model: model.name }
            )}
            className="flex size-7 items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
          >
            {isExcluded ? (
              <Plus className="size-3.5" aria-hidden="true" />
            ) : (
              <X className="size-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      </li>
    );
  };

  const listEmpty = rows.inChain.length === 0 && rows.standby.length === 0;

  return (
    <>
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("settingsPage.freeMode.title")}
            description={
              <>
                {t("settingsPage.freeMode.description", { feature })}
                {statusLine && (
                  <span className={`mt-1 block ${allowed ? "text-foreground/80" : "text-warning"}`}>
                    {statusLine}
                  </span>
                )}
              </>
            }
          >
            <Toggle
              checked={on}
              onChange={handleToggle}
              disabled={!allowed && !on}
              ariaLabel={t("settingsPage.freeMode.toggleLabel", { feature })}
            />
          </SettingsRow>
        </SettingsPanelRow>

        {on && !hasKey && (
          <SettingsPanelRow>
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <p className="text-xs text-foreground">{t("settingsPage.freeMode.keyMissing")}</p>
                  <GetApiKeyLink url={OPENROUTER_KEYS_URL} />
                </div>
                <ApiKeyInput
                  apiKey={apiKey}
                  setApiKey={setApiKey}
                  label=""
                  ariaLabel={t("settingsPage.freeMode.keyLabel")}
                />
              </div>
            </div>
          </SettingsPanelRow>
        )}

        {on && hasKey && (
          <SettingsPanelRow>
            <div className="space-y-1.5">
              <div className="flex items-baseline justify-between gap-3">
                <p className="text-xs font-medium text-foreground">
                  {t("settingsPage.freeMode.usage.title")}
                </p>
                {usage && (
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {t("settingsPage.freeMode.usage.count", {
                      used: usage.used,
                      limit: usage.limit,
                    })}
                  </p>
                )}
              </div>
              {usage && (
                <Progress
                  value={Math.min(100, (usage.used / usage.limit) * 100)}
                  aria-label={t("settingsPage.freeMode.usage.title")}
                />
              )}
              {accountLimit ? (
                <p className="text-xs text-warning" role="status">
                  {accountLimit.window === "day"
                    ? t("settingsPage.freeMode.limit.day", {
                        time: new Date(accountLimit.resetAt ?? now).toLocaleTimeString(
                          i18n.language,
                          { hour: "numeric", minute: "2-digit" }
                        ),
                      })
                    : t("settingsPage.freeMode.limit.minute")}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground/80">
                  {t(
                    usage && usage.limit > 50
                      ? "settingsPage.freeMode.usage.raised"
                      : "settingsPage.freeMode.usage.raise"
                  )}
                </p>
              )}
            </div>
          </SettingsPanelRow>
        )}

        {on && (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3">
              <div
                role="radiogroup"
                aria-label={t("settingsPage.freeMode.chains.label")}
                className="inline-flex rounded-lg border border-border bg-muted/40 p-0.5"
              >
                {CHAINS.map(({ id }) => (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={chainId === id}
                    onClick={() => setChainId(id)}
                    className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 ${
                      chainId === id
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {t(`settingsPage.freeMode.chains.${id}`)}
                  </button>
                ))}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void refreshFreeRoster()}
                disabled={refresh.refreshing}
                className="text-xs"
              >
                <RefreshCw
                  className={refresh.refreshing ? "animate-spin" : undefined}
                  aria-hidden="true"
                />
                {refresh.refreshing ? t("settingsPage.freeMode.refreshing") : t("common.refresh")}
              </Button>
            </div>
            <p className="px-4 pt-1.5 text-xs text-muted-foreground/80">
              {t(`settingsPage.freeMode.chains.${chainId}Hint`)}
            </p>
            {listEmpty ? (
              <p className="px-4 py-3 text-xs text-warning">
                {t(roster ? "settingsPage.freeMode.empty" : "settingsPage.freeMode.noRoster")}
              </p>
            ) : (
              <ul className="py-1.5">
                {rows.inChain.map((model, index) =>
                  renderModel(model, index === 0 ? "primary" : String(index))
                )}
                {rows.standby.map((model) => renderModel(model, "standby", true))}
                {rows.excluded.map((model) => renderModel(model, "excluded", true))}
              </ul>
            )}
            <div className="space-y-0.5 px-4 pb-3 text-[11px] text-muted-foreground/80">
              <p>{t("settingsPage.freeMode.shared")}</p>
              {roster && (
                <p>
                  {t("settingsPage.freeMode.updated", {
                    when: relativeTime(roster.fetchedAt, now, i18n.language),
                  })}
                </p>
              )}
              {refresh.error && !refresh.refreshing && (
                <p className="text-warning">{t("settingsPage.freeMode.refreshFailed")}</p>
              )}
              {answer && (
                <p>
                  {t(
                    answer.insteadOf
                      ? "settingsPage.freeMode.lastAnswerInstead"
                      : "settingsPage.freeMode.lastAnswer",
                    {
                      model: answer.model,
                      primary: answer.insteadOf,
                      when: relativeTime(answer.at, now, i18n.language),
                    }
                  )}
                </p>
              )}
            </div>
          </div>
        )}

        {on && (
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.freeMode.denyCollection.label")}
              description={t("settingsPage.freeMode.denyCollection.description")}
            >
              <Toggle
                checked={settings.denyDataCollection}
                onChange={(denyDataCollection) => updateFreeModeSettings({ denyDataCollection })}
                ariaLabel={t("settingsPage.freeMode.denyCollection.label")}
              />
            </SettingsRow>
          </SettingsPanelRow>
        )}

        {on && (
          <SettingsPanelRow>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="flex min-w-0 flex-1 items-start gap-2 text-xs text-muted-foreground">
                {transcriptionLocal ? (
                  <Check className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
                ) : (
                  <Gift className="mt-0.5 size-3.5 shrink-0 text-primary" aria-hidden="true" />
                )}
                <span>
                  {t(
                    transcriptionLocal
                      ? "settingsPage.freeMode.transcription.local"
                      : "settingsPage.freeMode.transcription.cloud"
                  )}
                </span>
              </p>
              {!transcriptionLocal && onOpenSpeechToText && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={onOpenSpeechToText}
                  className="text-xs"
                >
                  {t("settingsPage.freeMode.transcription.open")}
                </Button>
              )}
            </div>
          </SettingsPanelRow>
        )}

        {on && (
          <SettingsPanelRow>
            <p className="text-xs leading-relaxed text-muted-foreground/80">
              {privacyBody}{" "}
              <a
                href={OPENROUTER_PRIVACY_URL}
                target="_blank"
                rel="noopener noreferrer"
                onClick={createExternalLinkHandler(OPENROUTER_PRIVACY_URL)}
                className="text-link underline decoration-link/30 transition-colors hover:decoration-link/60"
              >
                {t("settingsPage.freeMode.privacy.link")}
              </a>
            </p>
          </SettingsPanelRow>
        )}
      </SettingsPanel>

      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("settingsPage.freeMode.confirm.title", { feature })}
        description={`${privacyBody} ${t("settingsPage.freeMode.confirm.restore")}`}
        confirmText={t("settingsPage.freeMode.confirm.confirm")}
        cancelText={t("common.cancel")}
        onConfirm={confirmEnable}
      />
    </>
  );
}
