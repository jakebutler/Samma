import type { ComponentType } from "react";
import { Calendar, Key, Link2, Network, SkillStack, Terminal } from "../icons";

export type IntegrationsSection = "connectors" | "skills" | "calendars" | "api" | "mcp" | "cli";

export const DEFAULT_INTEGRATIONS_SECTION: IntegrationsSection = "calendars";

export const INTEGRATIONS_SECTION_GROUPS: ReadonlyArray<{
  id: "assistant" | "meetings" | "developer";
  sections: readonly IntegrationsSection[];
}> = [
  { id: "meetings", sections: ["calendars"] },
  { id: "assistant", sections: ["connectors", "skills"] },
  { id: "developer", sections: ["api", "mcp", "cli"] },
];

export const INTEGRATIONS_SECTION_ICONS: Record<
  IntegrationsSection,
  ComponentType<{ size?: number; className?: string }>
> = {
  connectors: Link2,
  skills: SkillStack,
  calendars: Calendar,
  api: Key,
  mcp: Network,
  cli: Terminal,
};

export type SectionMeta = { kind: "count"; value: number };

export interface SectionMetaInput {
  isPaid: boolean;
  /** The organization restricts personal API access, so no plan would unlock it. */
  apiAccessRestricted: boolean;
  /** Connectors decide their plan and org policy as the Connectors pane does. */
  connectors: { isPaid: boolean; blockedByOrg: boolean; ready: number };
  connectedCalendars: number;
}

/** Connection counts beside a section. Personal builds never show plan badges. */
export function sectionMeta(
  section: IntegrationsSection,
  { connectors, connectedCalendars }: SectionMetaInput
): SectionMeta | null {
  switch (section) {
    case "connectors":
      // Turned off by the organization: no login can act.
      if (connectors.blockedByOrg) return null;
      return connectors.ready > 0 ? { kind: "count", value: connectors.ready } : null;
    case "calendars":
      return connectedCalendars > 0 ? { kind: "count", value: connectedCalendars } : null;
    case "skills":
    case "api":
    case "mcp":
    case "cli":
      return null;
  }
}

export const INTEGRATIONS_SECTIONS: readonly IntegrationsSection[] =
  INTEGRATIONS_SECTION_GROUPS.flatMap((group) => group.sections);
