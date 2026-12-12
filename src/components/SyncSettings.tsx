import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSyncStatus } from "../stores/syncStore";
import { Button } from "./ui/button";
import { SettingsGroup } from "./ui/SettingsSection";
import { Check } from "./icons";
import { Input } from "./ui/input";
import HistorySyncControl from "./HistorySyncControl";
import { SyncMoveSection, SyncMoveError } from "./settings/SyncMoveSection";

const steps = [
  "authorize",
  "discover",
  "confirm",
  "create",
  "wait",
  "install",
  "lock",
  "verify",
  "enrol",
  "import",
  "release",
];
const tokens = "https://supabase.com/dashboard/account/tokens";
type Device = {
  device_id: string;
  name: string | null;
  last_seen_at: string | null;
  app_version?: string;
};

export default function SyncSettings() {
  const { t } = useTranslation();
  const api = window.electronAPI;
  const status = useSyncStatus();
  const [view, setView] = useState<"home" | "token" | "pair" | "consent" | "email" | "code">(
    "home"
  );
  const emailField = useRef<HTMLInputElement>(null);
  const codeField = useRef<HTMLInputElement>(null);
  const [email, setEmail] = useState("");
  const [deleteAccount, setDeleteAccount] = useState(false);
  const [typed, setTyped] = useState("");
  const [cloudError, setCloudError] = useState("");
  const pairingField = useRef<HTMLInputElement>(null);
  const [link, setLink] = useState("");
  const [preview, setPreview] = useState<{
    libraryName: string;
    url: string;
    cloud?: boolean;
    previewId?: string;
    notes?: number;
    region?: string;
  } | null>(null);
  const [invite, setInvite] = useState<{ url: string; expires: number } | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [confirmation, setConfirmation] = useState("");
  const [browserPending, setBrowserPending] = useState(false);
  const [browserError, setBrowserError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [moveError, setMoveError] = useState("");
  const library = status?.library;
  const move = status?.move;
  const repair = move?.error === "move_repair_needed" || move?.state === "move_repair_needed";
  const repairing = repair && view === "pair";
  const progress = status?.setup;
  const setup = progress && !["cancelled", "complete"].includes(progress.status) ? progress : null;
  const moveSignIn =
    move?.role === "mover" &&
    move.state === "preparing" &&
    move.target.mode === "cloud" &&
    !move.error &&
    !progress;
  useEffect(() => {
    let active = true;
    if (library?.deviceId && !move)
      void api
        .syncListDevices?.()
        .then((rows) => {
          if (active) setDevices(rows);
        })
        .catch(() => {
          if (active) setError(true);
        });
    return () => {
      active = false;
    };
  }, [api, library?.deviceId, status?.lastSynced, move]);
  useEffect(() => {
    let active = true;
    if (status?.pairingAvailable && (!library?.deviceId || repair)) {
      setView("pair");
      void api
        .syncPreviewPairingLink?.()
        .then((value) => {
          if (active) {
            setLink("");
            setPreview(value);
          }
        })
        .catch(() => {
          if (active) setError(true);
        });
    }
    return () => {
      active = false;
    };
  }, [api, status?.pairingAvailable, library?.deviceId, repair]);
  useEffect(() => {
    if (!invite) return;
    if (move) {
      setInvite(null);
      return;
    }
    const timer = setTimeout(() => setInvite(null), Math.max(0, invite.expires - Date.now()));
    return () => clearTimeout(timer);
  }, [invite, move]);
  async function run(action: () => unknown) {
    setMoveError("");
    setCloudError("");
    setError(false);
    setBusy(true);
    try {
      await action();
    } catch (err) {
      const moveKey = String(err).match(/\bmove_[a-z_]+\b/)?.[0];
      if (moveKey) {
        setMoveError(moveKey);
        return;
      }
      const code = String(err).match(
        /\b(cloud_unconfigured|invalid_email|invalid_code|cooldown|rate_limited|enrollment_closed|device_limit|account_delete_pending|network|paused)\b/
      )?.[1];
      if (
        code &&
        (view === "email" || view === "code" || view === "pair" || moveSignIn || library?.cloud)
      )
        setCloudError(
          code === "cloud_unconfigured"
            ? "unconfigured"
            : ["paused", "network"].includes(code)
              ? "cloud_unavailable"
              : code
        );
      else setError(true);
    } finally {
      setBusy(false);
    }
  }
  function button(label: string, action: () => unknown, key = label) {
    return (
      <Button
        key={key}
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={() => void run(action)}
      >
        {label}
      </Button>
    );
  }
  const msg = (key: string, options: Record<string, string | number> = {}) =>
    t(`sync.${key}`, options);
  const regionName = (region: string) => {
    if (/^us-east-[12]$/.test(region)) return msg("region.usEast");
    return ["americas", "emea", "apac"].includes(region) ? msg("region." + region) : region;
  };
  const open = async (url: string) => {
    if (!(await api.openExternal(url)).success) throw new Error("open_failed");
  };
  let body;
  if (!status) body = <p>{msg("loading")}</p>;
  else if (setup && !repair && (!move || move.state === "preparing")) {
    const question = setup.question;
    const errorCode = setup.errorCode;
    const allSteps = setup.cloud ? ["cloud_enrol", "import", "release"] : steps;
    const checklist = move ? allSteps.filter((step) => step !== "import") : allSteps;
    const answer = move ? api.syncMoveAnswer : api.syncAnswerSetup;
    body = (
      <>
        <h2>
          {msg(
            question?.startsWith("cloud_")
              ? "cloud." + question
              : question
                ? "question." + question
                : "setup"
          )}
        </h2>
        {question === "cloud_consent" && <p>{msg("cloud.consent")}</p>}

        {question === "backend_care" && (
          <p>
            {msg("instructions")} {msg("care")}
          </p>
        )}
        {question === "confirm_create" && (
          <p>
            {msg("plan", {
              org: setup.organization || "",
              region: msg("region." + (setup.region || "americas")),
            })}
          </p>
        )}
        {setup.counts &&
          (question === "import" ||
            question === "confirm_create" ||
            question === "cloud_confirm") && (
            <p>
              {msg("counts", {
                dictations: 0,
                dictionaryWords: 0,
                snippets: 0,
                templates: 0,
                conversations: 0,
                messages: 0,
                ...setup.counts,
              })}
            </p>
          )}
        {question === "confirm_create" && (
          <p>
            {msg(setup.history === false ? "history.wontSync" : "history.willSync")}{" "}
            {button(msg(setup.history === false ? "history.include" : "history.exclude"), () =>
              api.syncAnswerSetup?.("dictation_history", setup.history === false)
            )}
          </p>
        )}
        {question === "cloud_confirm" && <p>{msg("cloud.history")}</p>}
        {question &&
          setup.choices?.map((choice) => {
            const value = typeof choice === "object" ? choice.library : choice;
            // During a move the separate Cancel action must respect canCancel.
            if (move && question === "confirm_create" && value === false) return null;
            let label;
            if (typeof choice === "object")
              label = msg("connect", { name: choice.libraryName || "Samma" });
            else if (
              question === "organization" ||
              (question === "paused_projects" && value !== "continue")
            )
              label = String(value);
            else if (question === "cloud_consent") label = msg("cloud.agree");
            else if (question === "cloud_confirm") label = msg("step.enrol");
            else if (question === "backend_care") label = msg(value ? "careYes" : "careNo");
            else if (question === "confirm_create") label = msg(value ? "create" : "cancel");
            else label = msg("choice." + String(value));
            return button(label, () => answer?.(question, value), String(value));
          })}
        {!question && (
          <ol>
            {checklist.map((step, i) => (
              <li
                key={step}
                aria-current={step === setup.step ? "step" : undefined}
                className={step === setup.step ? "font-semibold" : "text-muted-foreground"}
              >
                {i < checklist.indexOf(setup.step) && (
                  <Check size={14} className="mr-1 inline-block" aria-hidden />
                )}
                {msg("step." + (step === "cloud_enrol" ? "enrol" : step))}
              </li>
            ))}
          </ol>
        )}
        {!question && <p className="text-muted-foreground">{msg("background")}</p>}
        {errorCode && (
          <p role="alert">
            {setup.cloud &&
            [
              "network",
              "paused",
              "library_erased",
              "enrollment_closed",
              "device_limit",
              "rate_limited",
            ].includes(errorCode)
              ? msg(
                  "cloud." +
                    (["network", "paused"].includes(errorCode) ? "cloud_unavailable" : errorCode)
                )
              : errorCode.startsWith("permission:")
                ? msg("permission", { scope: errorCode.slice(11) })
                : msg(
                    ["free_project_limit", "free_plan_required"].includes(errorCode)
                      ? errorCode
                      : "error"
                  )}
          </p>
        )}
        {errorCode &&
          !setup.cloud &&
          button(msg("open"), () =>
            open(
              errorCode.startsWith("permission:")
                ? tokens
                : "https://supabase.com/dashboard/projects"
            )
          )}
        {!move &&
          !question &&
          setup.status !== "running" &&
          button(msg("resume"), () => api.syncStartSetup?.())}
        {!move &&
          button(msg("cancel"), async () => {
            await api.syncCancelSetup?.();
            setView("home");
          })}
      </>
    );
  } else if (move && !moveSignIn && !repairing) {
    body = null;
  } else if (library && !move) {
    const ref = library.projectRef;
    const images = status.attachmentStatus;
    body = (
      <>
        <SettingsGroup variant="highlighted">
          <h2 className="text-2xl font-semibold">
            {msg("safety", status.safety || { saved: 0, total: 0 })}
          </h2>
          <p>
            {status.lastSynced
              ? msg("checked", { time: new Date(status.lastSynced).toLocaleString() })
              : msg("unchecked")}
          </p>
          {(status.pending > 0 || status.held > 0 || status.state !== "idle") && (
            <p>
              {msg("waiting", { pending: status.pending, held: status.held })}{" "}
              {msg("dot." + status.state, {
                pending: status.pending,
                saved: status.safety?.saved || 0,
              })}
            </p>
          )}
          {Object.entries<number>(status.heldReasons || {}).map(([reason, count]) => (
            <p key={reason}>{msg("heldReason", { reason: msg("hold." + reason), count })}</p>
          ))}
          {images?.pendingUpload.map(({ noteId, title, count, originDevice, textSynced }) => {
            const device =
              devices.find((row) => row.device_id === originDevice)?.name ||
              msg(originDevice === library.deviceId ? "images.here" : "images.other");
            return (
              <p key={`upload-${noteId}-${originDevice}`}>
                <strong>{title || msg("images.untitled")}</strong>
                {" · "}
                {msg(textSynced ? "images.synced" : "images.pending", { count, device })}
              </p>
            );
          })}
          {images?.pendingManifest?.map(({ noteId, title }) => (
            <p key={`manifest-${noteId}`}>
              <strong>{title || msg("images.untitled")}</strong>
              {" · "}
              {msg("images.manifest")}
            </p>
          ))}
          {images?.quota && <p role="alert">{msg("images." + images.quota.code)}</p>}
          {images?.missing.map(({ noteId, title, count, originDevice }) => (
            <p key={`download-${noteId}-${originDevice}`}>
              <strong>{title || msg("images.untitled")}</strong>
              {" · "}
              {msg("images.failed", { count })}
            </p>
          ))}
          {status.reason && !["network", "held_items"].includes(status.reason) && (
            <p>
              {msg(
                (["rate_limited", "library_full", "cloud_unavailable"].includes(status.reason)
                  ? "cloud."
                  : "reason.") + status.reason
              )}
            </p>
          )}
          {status.reason === "suspended" && button(msg("resume"), () => api.syncResume?.())}
        </SettingsGroup>
        <SettingsGroup>
          {!library.cloud && <p>{msg("consent.revoke")}</p>}
          <h3>
            {library.cloud ? msg("cloud.name") : msg("library", { name: library.name || "Samma" })}
            {library.region && " · " + regionName(library.region)}
          </h3>
          {ref &&
            button(msg("dashboard"), () => open("https://supabase.com/dashboard/project/" + ref))}
          {progress?.forgotToken && (
            <p>
              {msg("forgot")} {button(msg("open"), () => open(tokens))}
            </p>
          )}
        </SettingsGroup>
        <SettingsGroup>
          <h3>{msg("devices")}</h3>
          {devices.map((device) => (
            <div key={device.device_id}>
              {device.name || "Mac"} {device.app_version}{" "}
              {device.last_seen_at && new Date(device.last_seen_at).toLocaleString()}{" "}
              {library.deviceId === device.device_id
                ? msg("thisMac")
                : button(msg("remove"), () => setConfirmation(device.device_id))}
            </div>
          ))}
        </SettingsGroup>
        <SettingsGroup>
          <h3>{msg("whatSyncs")}</h3>
          <HistorySyncControl />
          {status.policyPaused > 0 && (
            <p>{msg("history.paused", { count: status.policyPaused })}</p>
          )}
          {status.purgingHistory && <p>{msg("history.purging")}</p>}
        </SettingsGroup>
        <p>{msg("instructions")}</p>
        {button(msg("another"), async () => {
          const expires = Date.now() + 600000;
          const url = await api.syncCreatePairingLink!();
          setInvite({ url, expires });
        })}
        {invite && (
          <p>
            {msg("expires", { time: new Date(invite.expires).toLocaleTimeString() })}{" "}
            {button(msg("copy"), () => navigator.clipboard.writeText(invite.url))}
          </p>
        )}
        {!confirmation && (
          <SyncMoveSection
            status={status}
            busy={busy}
            run={run}
            onOpenTokens={() => open(tokens)}
          />
        )}
        {button(msg("turnOff"), () => setConfirmation("off"))}
        {library.cloudOwner &&
          button(msg("cloud.delete"), () => {
            setTyped("");
            setDeleteAccount(false);
            setConfirmation("delete");
          })}
        {confirmation === "delete" && (
          <div role="alertdialog" aria-label={msg("cloud.delete")}>
            <label>
              {msg("cloud.deleteConfirm")}
              <Input dir="ltr" value={typed} onChange={(e) => setTyped(e.target.value)} />
            </label>
            <label>
              <input
                type="checkbox"
                checked={deleteAccount}
                onChange={(e) => setDeleteAccount(e.target.checked)}
              />{" "}
              {msg("cloud.deleteAccount")}
            </label>
            {button(msg("cancel"), () => setConfirmation(""))}
            <Button
              disabled={busy || typed !== "DELETE"}
              onClick={() =>
                void run(async () => {
                  await api.syncCloudDelete!(typed, deleteAccount);
                  setConfirmation("");
                  setView("home");
                })
              }
            >
              {msg("cloud.delete")}
            </Button>
          </div>
        )}
        {confirmation && confirmation !== "delete" && (
          <div role="alertdialog" aria-label={msg(confirmation === "off" ? "turnOff" : "remove")}>
            <p>{msg(confirmation === "off" ? "confirmOff" : "confirmRemove")}</p>
            {button(msg("cancel"), () => setConfirmation(""))}
            {button(msg(confirmation === "off" ? "turnOff" : "remove"), async () => {
              if (confirmation === "off") {
                await api.syncTurnOff!();
                setView("home");
                setInvite(null);
                setLink("");
                setPreview(null);
              } else {
                await api.syncRemoveDevice!(confirmation);
                setDevices(await api.syncListDevices!());
              }
              setConfirmation("");
            })}
          </div>
        )}
        <details>
          <summary>{msg("advanced")}</summary>
          <p>{ref}</p>
          {button(msg("now"), () => api.syncNow?.())}
          {button(msg("diagnostics"), () =>
            navigator.clipboard.writeText(
              JSON.stringify({ state: status.state, pending: status.pending, held: status.held })
            )
          )}
        </details>
      </>
    );
  } else if (view === "consent" && status.oauthAvailable && api.syncStartBrowserSetup) {
    const label = (key: string) => (
      <span lang="en" dir="ltr">
        {msg("consent.labels." + key)}
      </span>
    );
    const row = (key: string) => (
      <div key={key}>
        <dt className="font-medium">{label(key)}</dt>
        <dd className="text-muted-foreground">{msg("consent." + key)}</dd>
      </div>
    );
    body = (
      <>
        <h2>{msg("consent.title")}</h2>
        <div className="space-y-4 rounded-lg border p-4">
          <h3>{label("authorize")}</h3>
          <p>{label("intro")}</p>
          <dl className="space-y-3">{["account", "scope", "role", "org"].map(row)}</dl>
          <h3>{label("permissions")}</h3>
          {Object.entries({
            readWrite: ["auth", "projects"],
            write: ["database"],
            readOnly: ["organizations", "secrets"],
          }).map(([group, keys]) => (
            <div key={group}>
              <h4 className="text-xs font-semibold">{label(group)}</h4>
              <dl className="mt-1 space-y-2">{keys.map(row)}</dl>
            </div>
          ))}
          <p>{label("authorize")}</p>
        </div>
        <p>{msg("consent.release")}</p>
        <p>{msg("consent.revoke")}</p>
        <p>{msg("consent.alternative")}</p>
        <Button
          disabled={busy}
          onClick={() =>
            void run(async () => {
              setBrowserPending(true);
              setBrowserError("");
              try {
                await api.syncStartBrowserSetup!();
              } catch (err) {
                const code = String(err).match(
                  /(oauth_denied|oauth_timeout|oauth_state_mismatch|ports_busy|oauth_cancelled|cancelled)\b/
                )?.[1];
                if (!code) throw err;
                if (!code.endsWith("cancelled")) setBrowserError(code);
              } finally {
                setBrowserPending(false);
              }
            })
          }
        >
          {msg("consent.continue")}
        </Button>
        {button(msg("consent.back"), () => {
          setBrowserError("");
          setView("token");
        })}
        {browserPending && (
          <Button onClick={() => void api.syncCancelSetup?.()}>{msg("cancel")}</Button>
        )}
        {browserError && <p role="alert">{msg("oauthErrors." + browserError)}</p>}
      </>
    );
  } else if (view === "token")
    body = (
      <>
        <h2>{msg("own")}</h2>
        <p>{msg("projectPurpose")}</p>
        <p>{msg("privacy")}</p>
        {status.oauthAvailable && api.syncStartBrowserSetup && (
          <>
            {button(msg("browser"), () => setView("consent"))}
            <Button variant="link" onClick={() => setView("consent")}>
              {msg("consent.link")}
            </Button>
            <p>{msg("oauthDisclosure")}</p>
            <details>
              <summary>{msg("oauthWhy")}</summary>
              <p>{msg("oauthExplanation")}</p>
            </details>
          </>
        )}
        <p>{msg("token")}</p>
        {button(msg("open"), () => open(tokens))}
        {button(msg("paste"), () => api.syncStartSetup?.())}
        {button(msg("cancel"), () => setView("home"))}
      </>
    );
  else if (moveSignIn || view === "email" || view === "code")
    body = (
      <>
        <h2>{msg(view === "code" ? "cloud.code" : "cloud.email")}</h2>
        {view !== "code" ? (
          <>
            <Input
              dir="ltr"
              type="email"
              aria-label={msg("cloud.email")}
              autoComplete="email"
              ref={emailField}
            />
            {button(msg("cloud.send"), async () => {
              const address = emailField.current!.value.trim();
              await api.syncCloudCode!(address);
              setEmail(address);
              setView("code");
            })}
          </>
        ) : (
          <>
            <Input
              dir="ltr"
              key="otp"
              autoComplete="one-time-code"
              inputMode="numeric"
              maxLength={6}
              aria-label={msg("cloud.code")}
              ref={codeField}
            />
            {button(msg("cloud.verify"), async () => {
              await api.syncCloudVerify!(codeField.current!.value.trim());
              setEmail("");
              setView("home");
            })}
            {button(msg("cloud.resend"), () => api.syncCloudCode!(email))}
          </>
        )}
        {!move &&
          button(msg("cancel"), async () => {
            await api.syncCancelSetup?.();
            setEmail("");
            setView("home");
          })}
      </>
    );
  else if (view === "pair")
    body = (
      <>
        <h2>{msg("add")}</h2>
        {!repair && status.cloudAvailable && button(msg("cloud.sameEmail"), () => setView("email"))}
        {preview ? (
          <>
            <p>
              {msg("preview", { name: preview.libraryName })}
              {preview.notes !== undefined && " · " + msg("notes", { count: preview.notes })}
              {preview.region && " · " + regionName(preview.region)}
            </p>
            <p>
              {msg("destination", {
                host: preview.cloud ? msg("cloud.name") : new URL(preview.url).host,
              })}
            </p>
            {preview.previewId && <p role="alert">{msg("externalPairWarning")}</p>}
            {button(msg("join"), () =>
              api.syncJoinPairingLink?.(link || undefined, preview.previewId)
            )}
          </>
        ) : (
          <>
            <Input
              dir="ltr"
              type="password"
              autoComplete="off"
              aria-label={msg("link")}
              placeholder={msg("link")}
              ref={pairingField}
            />
            {button(msg("review"), async () => {
              const pasted = pairingField.current?.value.trim();
              if (!pasted) throw new Error("invalid_pairing_link");
              const result = await api.syncPreviewPairingLink!(pasted);
              setLink(pasted);
              setPreview(result);
            })}
          </>
        )}
        {button(msg("cancel"), async () => {
          if (!repair) await api.syncCancelSetup?.();
          setLink("");
          setPreview(null);
          setView("home");
        })}
      </>
    );
  else
    body = (
      <>
        <h2>{msg("welcome")}</h2>
        <SettingsGroup>
          <h3>{msg("cloud.name")}</h3>
          <p>{msg("cloud.description")}</p>
          <Button
            variant="outline"
            size="sm"
            disabled={!status.cloudAvailable || busy}
            onClick={() => setView("email")}
          >
            {msg("cloud.continue")}
          </Button>
          {!status.cloudAvailable && <p>{msg("cloud.unconfigured")}</p>}
        </SettingsGroup>
        <SettingsGroup>
          <h3>{msg("cloud.own")}</h3>
          <p>{msg("cloud.ownDescription")}</p>
          {button(msg("own"), () => setView("token"))}
        </SettingsGroup>
        <details>
          <summary>{msg("cloud.who")}</summary>
          <p>{msg("cloud.visibility")}</p>
        </details>
        {button(msg("add"), () => setView("pair"))}
      </>
    );
  return (
    <section className="space-y-4 px-1 text-sm [&_h2]:font-semibold [&_h3]:font-semibold [&_button]:mr-2">
      {status && move && !repairing ? (
        <SyncMoveSection
          key={move.id}
          status={status}
          busy={busy}
          run={run}
          onRepair={() => setView("pair")}
          onCancel={() => {
            setEmail("");
            setView("home");
          }}
        >
          {body}
        </SyncMoveSection>
      ) : (
        body
      )}
      {moveError && moveError !== move?.error && <SyncMoveError message={moveError} />}
      {cloudError && <p role="alert">{msg("cloud." + cloudError)}</p>}
      {error && <p role="alert">{msg("error")}</p>}
    </section>
  );
}
