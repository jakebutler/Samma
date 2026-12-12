export type SettingsSectionType =
  | "account"
  | "general"
  | "toneStyle"
  | "hotkeys"
  | "speechToText"
  | "llms"
  | "privacyData"
  | "system"
  | "help";

export type SettingsNavGroup = "account" | "aiModels" | "system";

export interface SettingsNavEntry {
  id: SettingsSectionType;
  group: SettingsNavGroup;
}

export interface SettingsNavInput {
  isSignedIn: boolean;
  hasWorkspace: boolean;
  canManageSettings: boolean;
}

// The old AI Models sidebar had four items (transcription, meetings,
// intelligence, agentMode) — they now collapse into two: speechToText + llms.
// Legacy deep-links land on the matching sub-tab via LEGACY_SUB_TAB.
// "dictationAgent" (the Home GPU banner) and "noteFormatting" (a note action's
// error toast) are live deep-links, not legacy aliases.
export const SECTION_ALIASES: Record<string, SettingsSectionType> = {
  aiModels: "llms",
  agentConfig: "llms",
  agentMode: "llms",
  dictationAgent: "llms",
  intelligence: "llms",
  meetings: "llms",
  noteFormatting: "llms",
  prompts: "llms",
  transcription: "speechToText",
  uploadTranscription: "speechToText",
  noteRecording: "speechToText",
  softwareUpdates: "system",
  privacy: "privacyData",
  permissions: "privacyData",
  developer: "system",
  support: "help",
  feedback: "help",
};

export const LEGACY_SUB_TAB: Record<string, string> = {
  transcription: "dictation",
  uploadTranscription: "upload",
  noteRecording: "noteRecording",
  dictationAgent: "dictationAgent",
  meetings: "noteFormatting",
  noteFormatting: "noteFormatting",
  intelligence: "dictationCleanup",
  agentMode: "chatIntelligence",
  agentConfig: "chatIntelligence",
  aiModels: "dictationCleanup",
  prompts: "dictationCleanup",
};

export function buildSettingsNav(_input: SettingsNavInput): SettingsNavEntry[] {
  // Local-only: no account, workspace, or billing entries. The sections are the
  // app's own settings.
  return [
    { id: "general", group: "account" },
    { id: "account", group: "account" },
    { id: "toneStyle", group: "account" },
    { id: "hotkeys", group: "account" },
    { id: "speechToText", group: "aiModels" },
    { id: "llms", group: "aiModels" },
    { id: "privacyData", group: "system" },
    { id: "system", group: "system" },
    { id: "help", group: "system" },
  ];
}

export function resolveSettingsSection(
  requested: string | undefined,
  available: SettingsNavEntry[]
): SettingsSectionType {
  if (!requested) return "general";
  const section = SECTION_ALIASES[requested] ?? requested;
  if (available.some((entry) => entry.id === section)) return section as SettingsSectionType;
  return "general";
}
