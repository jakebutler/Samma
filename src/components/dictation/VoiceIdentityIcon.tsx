import { useEffect, useRef } from "react";
import { cn } from "../lib/utils";
import {
  AGENT_SPARK_PATH,
  resolveVoiceIdentityMorphPaths,
  VOICE_IDENTITY_MORPH_DURATION_MS,
} from "./voiceIdentityMorph";

interface VoiceIdentityIconProps {
  size?: number;
  agentMode?: boolean;
  className?: string;
}

/**
 * The tide mark as one morphing SVG: for the assistant its ring grows a
 * speech-bubble corner, the water follows the new contour, and a spark rises
 * over the waterline.
 */
export function VoiceIdentityIcon({
  size = 24,
  agentMode = false,
  className,
}: VoiceIdentityIconProps) {
  const progressRef = useRef(agentMode ? 1 : 0);
  const shellRef = useRef<SVGPathElement>(null);
  const tideRef = useRef<SVGPathElement>(null);
  const sparkRef = useRef<SVGPathElement>(null);
  const renderedMorph = resolveVoiceIdentityMorphPaths(progressRef.current);

  useEffect(() => {
    const target = agentMode ? 1 : 0;
    const start = progressRef.current;
    const distance = Math.abs(target - start);

    const applyProgress = (progress: number) => {
      const morph = resolveVoiceIdentityMorphPaths(progress);
      progressRef.current = progress;
      shellRef.current?.setAttribute("d", morph.shell);
      tideRef.current?.setAttribute("d", morph.tide);
      if (sparkRef.current) sparkRef.current.style.opacity = String(morph.sparkOpacity);
    };

    if (distance === 0 || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      applyProgress(target);
      return;
    }

    const startedAt = performance.now();
    const duration = VOICE_IDENTITY_MORPH_DURATION_MS * distance;
    let frame = 0;

    const animate = (now: number) => {
      const elapsed = Math.min(1, (now - startedAt) / duration);
      const eased = elapsed < 0.5 ? 4 * elapsed ** 3 : 1 - (-2 * elapsed + 2) ** 3 / 2;
      applyProgress(start + (target - start) * eased);
      if (elapsed < 1) frame = requestAnimationFrame(animate);
    };

    frame = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(frame);
  }, [agentMode]);

  return (
    <span
      className={cn("voice-identity-icon relative inline-block shrink-0", className)}
      style={{ width: size, height: size }}
      data-agent-mode={agentMode ? "true" : "false"}
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        className="voice-identity-svg absolute inset-0 overflow-visible"
        aria-hidden="true"
      >
        <path
          ref={shellRef}
          className="voice-identity-morph-shell"
          d={renderedMorph.shell}
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
        <path
          ref={tideRef}
          className="voice-identity-morph-tide"
          d={renderedMorph.tide}
          fill="currentColor"
        />
        <path
          ref={sparkRef}
          className="voice-identity-morph-spark"
          d={AGENT_SPARK_PATH}
          fill="currentColor"
          style={{ opacity: renderedMorph.sparkOpacity }}
        />
      </svg>
    </span>
  );
}
