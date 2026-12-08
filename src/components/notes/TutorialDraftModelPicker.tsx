import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import { getRunnableSpeechModel, subscribeRegistry } from "../../models/registryData";
import { isLocalModelAllowedByPolicy } from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import type { TutorialRunRequest } from "../../types/electron";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";

type Override = NonNullable<TutorialRunRequest["override"]>;

export function TutorialDraftModelPicker({
  stage,
  onClose,
  onChoose,
  onSettings,
}: {
  stage: Override["stage"];
  onClose: () => void;
  onChoose: (override: Override) => void;
  onSettings: (section: "speechToText" | "llms") => void;
}) {
  const { t } = useTranslation();
  const policy = usePolicySnapshot();
  const [models, setModels] = useState<{ id: string; name: string }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [selected, setSelected] = useState("");
  const opener = useRef<HTMLElement | null>(null);
  const scope = stage === "transcribe" ? "transcription" : "llm";
  useEffect(() => {
    let revision = 0;
    const refresh = () => {
      const version = ++revision;
      setModels(null);
      setFailed(false);
      const read = async () => {
        if (stage === "write") {
          return (await window.electronAPI.modelGetAll())
            .filter((model) => model.isDownloaded && !model.isDownloading)
            .map(({ id, name }) => ({ id, name }));
        }
        const result = await window.electronAPI.listWhisperModels();
        if (!result.success) throw new Error("inventory unavailable");
        return result.models
          .filter((model) => model.downloaded && !model.isInstalling && !model.isDownloading)
          .flatMap((model) => {
            const info = getRunnableSpeechModel("whisperModels", model.model);
            return info ? [{ id: model.model, name: info.name }] : [];
          });
      };
      void read().then(
        (options) => {
          if (version === revision) setModels(options);
        },
        () => {
          if (version === revision) setFailed(true);
        }
      );
    };
    refresh();
    const off = subscribeRegistry(refresh);
    window.addEventListener("samma-local-models-changed", refresh);
    window.addEventListener("samma-models-cleared", refresh);
    return () => {
      revision++;
      off();
      window.removeEventListener("samma-local-models-changed", refresh);
      window.removeEventListener("samma-models-cleared", refresh);
    };
  }, [stage]);
  const available = models?.filter(({ id }) => isLocalModelAllowedByPolicy(policy, scope, id));
  const choice = available?.find(({ id }) => id === selected) ?? available?.[0];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        hideCloseButton
        className="sm:max-w-md"
        onOpenAutoFocus={() => {
          opener.current = document.activeElement as HTMLElement | null;
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          opener.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {t(
              stage === "transcribe"
                ? "notes.tutorialDrafts.chooseTranscriber"
                : "notes.tutorialDrafts.chooseWriter"
            )}
          </DialogTitle>
          <DialogDescription>{t("notes.tutorialDrafts.modelHint")}</DialogDescription>
        </DialogHeader>
        {failed ? (
          <p role="alert">{t("notes.tutorialDrafts.modelLoadFailed")}</p>
        ) : models === null ? (
          <p role="status">{t("common.loading")}</p>
        ) : available?.length === 0 ? (
          <p role="status">{t("notes.tutorialDrafts.noModels")}</p>
        ) : (
          <label className="grid gap-2 text-sm">
            {t("notes.tutorialDrafts.installedModels")}
            <select
              className="w-full rounded-md border bg-background px-2 py-2"
              value={choice?.id ?? ""}
              onChange={(event) => setSelected(event.target.value)}
            >
              {available?.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        )}
        <Button
          disabled={!choice || failed || models === null}
          onClick={() => {
            if (choice && isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, choice.id))
              onChoose({ stage, modelId: choice.id });
          }}
        >
          {t("notes.tutorialDrafts.chooseAndRetry")}
        </Button>
        <Button
          variant="outline"
          onClick={() => {
            onClose();
            onSettings(stage === "transcribe" ? "speechToText" : "llms");
          }}
        >
          {t("notes.tutorialDrafts.modelSettings")}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
      </DialogContent>
    </Dialog>
  );
}
