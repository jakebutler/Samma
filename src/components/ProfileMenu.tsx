import React from "react";
import { useTranslation } from "react-i18next";
import { RefreshCw } from "./icons";

export default function ProfileMenu({
  onOpenSettings,
}: {
  onOpenSettings: (section: string) => void;
}): React.ReactElement {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      onClick={() => onOpenSettings("account")}
      aria-label={t("sync.title")}
      title={t("sync.title")}
      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full"
    >
      <RefreshCw size={18} />
    </button>
  );
}
