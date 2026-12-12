import type { ComponentType, FunctionComponent, SVGProps } from "react";

export type IconProps = SVGProps<SVGSVGElement> & {
  size?: number | string;
  corners?: "round" | "square";
};

export type IconComponent = FunctionComponent<IconProps>;

// Adapts a vendored or hand-drawn glyph to the prop surface the app already uses
// (`size`, `strokeWidth`, `className`, …). `data-icon` carries the app-facing
// name so markup stays identifiable in tests and dev tools.
export function createIcon(
  name: string,
  Glyph: ComponentType<IconProps>,
  rotate = 0
): IconComponent {
  // Orient the SVG itself so Tailwind's rotate utilities can still flip it in RTL.
  // An explicit CSS transform overrides the SVG attribute, so compose it there.
  const Icon: IconComponent = ({ size, transform, style, ...props }) => {
    if (rotate && style?.transform) {
      const base = `rotate(${rotate}deg)`;
      style = {
        ...style,
        transform: style.transform === "none" ? base : `${style.transform} ${base}`,
      };
    } else if (rotate) {
      transform = `${transform || ""} rotate(${rotate})`.trim();
    }
    return (
      <Glyph
        {...(size !== undefined && { width: size, height: size })}
        transform={transform}
        style={style}
        data-icon={name}
        aria-hidden={props["aria-label"] ? undefined : true}
        {...props}
      />
    );
  };
  Icon.displayName = name;
  return Icon;
}
