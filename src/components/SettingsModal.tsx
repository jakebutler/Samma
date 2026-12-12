import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Sliders, Mic, Brain, Wrench, Keyboard, Shield, SquareSparkle, HelpCircle } from "./icons";
import SidebarModal, { type SidebarItem } from "./ui/SidebarModal";
import SettingsPage from "./SettingsPage";
import {
  buildSettingsNav,
  resolveSettingsSection,
  LEGACY_SUB_TAB,
  type SettingsSectionType,
} from "../lib/settingsNav";

export type { SettingsSectionType };

const SECTION_ICONS: Record<SettingsSectionType, React.ComponentType<{ className?: string }>> = {
  account: Sliders,
  general: Sliders,
  toneStyle: SquareSparkle,
  hotkeys: Keyboard,
  speechToText: Mic,
  llms: Brain,
  privacyData: Shield,
  system: Wrench,
  help: HelpCircle,
};

interface SettingsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialSection?: string;
  /** Takes the user to a teamspace in Notes; the host closes Settings. */
  onOpenTeamspace?: (localSpaceId: number) => void;
}

export default function SettingsModal({
  open,
  onOpenChange,
  initialSection,
}: SettingsModalProps): React.ReactElement {
  const { t } = useTranslation();

  // Local-only: the nav is static, so deep links resolve immediately.
  const nav = useMemo(
    () => buildSettingsNav({ isSignedIn: false, hasWorkspace: false, canManageSettings: false }),
    []
  );

  const resolveSection = (section: string | undefined): SettingsSectionType =>
    resolveSettingsSection(section, nav);

  const sidebarItems: SidebarItem<SettingsSectionType>[] = useMemo(
    () =>
      nav.map(({ id, group }) => ({
        id,
        label: id === "account" ? t("sync.title") : t(`settingsModal.sections.${id}.label`),
        icon: SECTION_ICONS[id],
        description:
          id === "account" ? t("sync.welcome") : t(`settingsModal.sections.${id}.description`),
        group: t(`settingsModal.groups.${group}`),
      })),
    [nav, t]
  );

  const [activeSection, setActiveSection] = React.useState<SettingsSectionType>(() =>
    resolveSection(initialSection)
  );
  const [initialSubTab, setInitialSubTab] = useState<string | undefined>(() =>
    initialSection ? LEGACY_SUB_TAB[initialSection] : undefined
  );
  const [prevOpen, setPrevOpen] = useState(open);

  if (open && !prevOpen && initialSection) {
    setPrevOpen(open);
    setActiveSection(resolveSection(initialSection));
    setInitialSubTab(LEGACY_SUB_TAB[initialSection]);
  } else if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) setInitialSubTab(undefined);
  }

  const handleSectionChange = (section: SettingsSectionType, subTab?: string): void => {
    setActiveSection(section);
    setInitialSubTab(subTab);
  };

  return (
    <SidebarModal<SettingsSectionType>
      open={open}
      onOpenChange={onOpenChange}
      title={t("settingsModal.title")}
      sidebarItems={sidebarItems}
      activeSection={activeSection}
      onSectionChange={handleSectionChange}
    >
      <SettingsPage
        activeSection={activeSection}
        onNavigateToSection={handleSectionChange}
        initialSubTab={initialSubTab}
      />
    </SidebarModal>
  );
}
