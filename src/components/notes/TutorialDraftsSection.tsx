import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useTutorialDraftStore } from "../../stores/tutorialDraftStore";
import { openNote } from "../../stores/noteStore";
import type {
  TutorialAction,
  TutorialCode,
  TutorialDraftSummary,
  TutorialRunRequest,
} from "../../types/electron";
import { TutorialDiscardDialog } from "./TutorialDiscardDialog";
import { TutorialDraftModelPicker } from "./TutorialDraftModelPicker";

const buttonClass =
  "min-h-8 rounded-md px-2 py-1 text-xs text-primary hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 disabled:pointer-events-none";
const actionKeys: Record<TutorialAction, string> = {
  retry: "notes.tutorialDrafts.retry",
  saveBasic: "notes.tutorialDrafts.saveBasic",
  chooseTranscriber: "notes.tutorialDrafts.chooseAndRetry",
  chooseWriter: "notes.tutorialDrafts.chooseAndRetry",
  discard: "notes.tutorialDrafts.discard",
  openNote: "notes.tutorialDrafts.openNote",
};

export function TutorialDraftRow({
  draft,
  onSettings,
}: {
  draft: TutorialDraftSummary;
  onSettings: (section: "speechToText" | "llms") => void;
}) {
  const { t, i18n } = useTranslation();
  const pending = useTutorialDraftStore((state) => state.pendingDraftIds.includes(draft.id));
  const [error, setError] = useState<TutorialCode | null>(null);
  const [dialog, setDialog] = useState<"discard" | "transcribe" | "write" | null>(null);
  const alive = useRef(true);
  const locked = useRef(false);
  const opener = useRef<HTMLElement | null>(null);
  const row = useRef<HTMLLIElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (error && !pending) opener.current?.focus();
  }, [error, pending]);
  const requestedId = useTutorialDraftStore((state) => state.requestedDraftId);
  useEffect(() => {
    if (requestedId === draft.id) {
      row.current?.focus();
      row.current?.scrollIntoView?.({ block: "nearest" });
      useTutorialDraftStore.setState({ requestedDraftId: null });
    }
  }, [requestedId, draft.id]);
  const transact = async (
    action: "discard" | "openNote" | "retry" | "basic",
    override?: TutorialRunRequest["override"]
  ) => {
    if (
      locked.current ||
      draft.busy ||
      useTutorialDraftStore.getState().pendingDraftIds.includes(draft.id)
    )
      return;
    locked.current = true;
    useTutorialDraftStore.setState((state) => ({
      pendingDraftIds: [...state.pendingDraftIds, draft.id],
    }));
    setError(null);
    setDialog(null);
    const scopeVersion = useTutorialDraftStore.getState().scopeVersion;
    const isCurrent = () => useTutorialDraftStore.getState().scopeVersion === scopeVersion;
    let failure: TutorialCode | null = null;
    try {
      if (action === "openNote") {
        const note = draft.noteId === null ? null : await window.electronAPI.getNote(draft.noteId);
        if (!isCurrent()) return;
        if (!note || note.deleted_at) failure = "note_deleted";
        else openNote(note);
      } else {
        if (action === "discard") {
          const result = await window.electronAPI.tutorialDraftDiscard({ draftId: draft.id });
          if (!isCurrent()) return;
          if (result.success === false) failure = result.code;
        } else {
          const result = await window.electronAPI.tutorialDraftRun({
            draftId: draft.id,
            mode: action,
            ...(override ? { override } : {}),
          });
          if (!isCurrent()) return;
          if (result.success === false) failure = result.code;
          else {
            const note = await window.electronAPI.getNote(result.noteId);
            if (!isCurrent()) return;
            if (note && !note.deleted_at) openNote(note);
            else failure = "note_deleted";
          }
        }
      }
    } catch {
      failure = action === "discard" ? "discard_failed" : "note_save_failed";
    } finally {
      if (isCurrent()) await useTutorialDraftStore.getState().refresh();
      if (isCurrent()) {
        useTutorialDraftStore.setState((state) => ({
          pendingDraftIds: state.pendingDraftIds.filter((id) => id !== draft.id),
        }));
        if (alive.current) {
          setError(failure);
          locked.current = false;
        }
      }
    }
  };
  const code = error ?? (draft.busy ? null : draft.failure?.code);
  const reason = code
    ? t(`notes.tutorialDrafts.errors.${code}`)
    : draft.busy
      ? t(`notes.tutorialDrafts.phases.${draft.phase}`)
      : draft.noteId !== null
        ? t("notes.tutorialDrafts.exportPending")
        : draft.recordingInterrupted
          ? t("notes.tutorialDrafts.recordingInterrupted")
          : draft.phase !== "ready"
            ? t("notes.tutorialDrafts.interrupted")
            : t("notes.tutorialDrafts.saved");
  const seconds = Math.max(0, Math.round(draft.durationMs / 1000));
  const started = new Intl.DateTimeFormat(i18n.language, {
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(draft.startedAtMs);
  const duration = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((value, index) =>
      value > 0 || index === 2
        ? new Intl.NumberFormat(i18n.language, {
            style: "unit",
            unit: ["hour", "minute", "second"][index],
            unitDisplay: "short",
          }).format(value)
        : ""
    )
    .filter(Boolean)
    .join(" ");
  const sizeUnit =
    draft.bytes >= 1024 ** 3
      ? "gigabyte"
      : draft.bytes >= 1024 ** 2
        ? "megabyte"
        : draft.bytes >= 1024
          ? "kilobyte"
          : "byte";
  const size = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: sizeUnit,
    unitDisplay: "short",
    maximumFractionDigits: 1,
  }).format(
    draft.bytes / { byte: 1, kilobyte: 1024, megabyte: 1024 ** 2, gigabyte: 1024 ** 3 }[sizeUnit]
  );
  return (
    <li
      ref={row}
      tabIndex={-1}
      className="border-b border-border px-3 py-3 space-y-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      aria-label={`${draft.title}, ${started}`}
    >
      <p className="text-sm font-medium break-words">{draft.title}</p>
      <p className="text-xs text-muted-foreground">
        <time dateTime={new Date(draft.startedAtMs).toISOString()}>{started}</time>
        <br />
        {duration} · {size}
      </p>
      {draft.noteId !== null && code && code !== "note_deleted" && (
        <p className="text-xs font-medium">{t("notes.tutorialDrafts.exportPending")}</p>
      )}
      <p role={code ? "alert" : "status"} className="text-xs text-muted-foreground">
        {pending ? t("notes.tutorialDrafts.working") : reason}
      </p>
      {draft.screenshotsIncomplete && (
        <p className="text-xs text-muted-foreground">
          {t("notes.tutorialPill.errorCaptureFailed")}
        </p>
      )}
      <div className="flex flex-wrap gap-1" aria-busy={pending || draft.busy}>
        {draft.actions
          .filter((action) =>
            code === "note_deleted" || code === "input_missing" ? action === "discard" : true
          )
          .map((action) => (
            <button
              type="button"
              key={action}
              disabled={pending || draft.busy}
              className={buttonClass}
              onClick={(event) => {
                opener.current = event.currentTarget;
                if (action === "discard") setDialog("discard");
                else if (action === "chooseTranscriber" || action === "chooseWriter")
                  setDialog(action === "chooseTranscriber" ? "transcribe" : "write");
                else void transact(action === "saveBasic" ? "basic" : action);
              }}
            >
              {t(actionKeys[action])}
            </button>
          ))}
      </div>
      {dialog === "discard" && !draft.busy && (
        <TutorialDiscardDialog
          id={draft.id}
          noteSaved={draft.noteId !== null && code !== "note_deleted"}
          onClose={() => {
            setDialog(null);
            opener.current?.focus();
          }}
          onDiscard={() => void transact("discard")}
        />
      )}
      {(dialog === "transcribe" || dialog === "write") && !draft.busy && (
        <TutorialDraftModelPicker
          stage={dialog}
          onClose={() => setDialog(null)}
          onChoose={(override) => void transact("retry", override)}
          onSettings={onSettings}
        />
      )}
    </li>
  );
}

export default function TutorialDraftsSection({
  onOpenSettings,
}: {
  onOpenSettings?: (section: string) => void;
}) {
  const { t } = useTranslation();
  const { drafts, error, scopeVersion } = useTutorialDraftStore();
  if (!drafts?.length && !error) return null;
  return (
    <section
      aria-label={t("notes.tutorialDrafts.title")}
      className="shrink-0 max-h-[50vh] overflow-y-auto border-b border-border"
    >
      <h2 className="px-3 pt-3 pb-1 text-xs font-semibold text-muted-foreground">
        {t("notes.tutorialDrafts.title")}
      </h2>
      {error && (
        <div className="px-3 py-2">
          <p role="alert" className="text-xs">
            {t("notes.tutorialDrafts.loadFailed")}
          </p>
          <button
            type="button"
            className={buttonClass}
            onClick={() => void useTutorialDraftStore.getState().refresh()}
          >
            {t("notes.tutorialDrafts.retry")}
          </button>
        </div>
      )}
      <ul>
        {drafts?.map((draft) => (
          <TutorialDraftRow
            key={`${scopeVersion}:${draft.id}`}
            draft={draft}
            onSettings={
              onOpenSettings ?? ((section) => void window.electronAPI.openSettingsSection(section))
            }
          />
        ))}
      </ul>
    </section>
  );
}
