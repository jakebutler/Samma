import { SammaMark } from "../brand/SammaMark";

interface BrandMarkIconProps {
  size?: number;
  className?: string;
}

/**
 * The brand mark in one colour (a ring half-filled by the icon's wave).
 * Draws in `currentColor` so it follows the neutral foreground treatment of the
 * surface that contains it.
 */
export function BrandMarkIcon({ size = 24, className }: BrandMarkIconProps) {
  return <SammaMark size={size} className={className} />;
}
