import { SammaMark } from "../brand/SammaMark";

interface BrandMarkIconProps {
  size?: number;
  className?: string;
}

/**
 * One-colour Dock S in `currentColor` — matches the app icon letter at small sizes.
 */
export function BrandMarkIcon({ size = 24, className }: BrandMarkIconProps) {
  return <SammaMark size={size} className={className} />;
}
