import type { ReactElement, ReactNode } from "react";

export interface PremiumPickerOption {
  id: "assemblyai" | "scribe";
  /** Already-translated display label. */
  label: string;
}

interface MeetingPremiumPickerProps {
  /** The key-gated options (from resolvePremiumPickerOptions). Empty → hidden. */
  options: PremiumPickerOption[];
  /** Checked state of the "use premium" toggle. */
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  /** The chosen provider, meaningful only while `enabled`. */
  provider: "assemblyai" | "scribe";
  onProviderChange: (provider: "assemblyai" | "scribe") => void;
  label: string;
  disabled?: boolean;
  /** Optional compact line under the toggle (Phase 4c usage meter).
   * Display only — it never changes the picker's own behavior. */
  hint?: ReactNode;
}

/**
 * The Phase 4b premium-provider picker: a toggle plus a provider choice.
 * Gating is hidden-not-disabled (build spec) — options without keys never
 * render, and with no options the whole control renders nothing. Callers
 * derive `options` from the shared pure helper
 * (src/helpers/meetingPremiumPicker.js) so the overlay and note view
 * can never drift.
 */
export function MeetingPremiumPicker({
  options,
  enabled,
  onEnabledChange,
  provider,
  onProviderChange,
  label,
  disabled = false,
  hint,
}: MeetingPremiumPickerProps): ReactElement | null {
  if (!options.length) return null;

  return (
    <div
      className="flex flex-col gap-1 text-[11px] leading-tight"
      data-meeting-region="premium-picker"
    >
      <label className="flex cursor-pointer select-none items-center gap-1.5">
        <input
          type="checkbox"
          checked={enabled}
          disabled={disabled}
          onChange={(event) => onEnabledChange(event.target.checked)}
          className="size-3 accent-primary"
        />
        <span className="text-muted-foreground">{label}</span>
      </label>
      {/* With exactly one gated option the toggle alone expresses the choice —
          the helper's default is what reaches the start path. */}
      {enabled && options.length > 1 && (
        <select
          value={provider}
          disabled={disabled}
          onChange={(event) => onProviderChange(event.target.value as "assemblyai" | "scribe")}
          className="rounded-md border border-border/70 bg-card px-1 py-0.5 text-[11px] text-foreground dark:border-border-subtle/60 dark:bg-surface-2"
        >
          {options.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
      )}
      {enabled && hint}
    </div>
  );
}
