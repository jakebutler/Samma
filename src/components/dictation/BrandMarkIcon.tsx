import React from "react";

interface BrandMarkIconProps {
  size?: number;
  className?: string;
}

/**
 * Sammā monogram. Draws in `currentColor` so it follows the neutral
 * foreground treatment of the surface that contains it.
 */
export function BrandMarkIcon({ size = 24, className }: BrandMarkIconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M8.1 6.4C9.35 5.35 11.1 4.9 12.7 5.35C15.1 6.05 16.15 7.85 14.95 9.55C14.2 10.6 12.85 11.05 11.45 11.4C9.9 11.8 9.05 12.45 9.3 13.7C9.6 15.15 11.3 15.75 13.05 15.2C14.25 14.85 15.25 14.05 15.95 13"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
