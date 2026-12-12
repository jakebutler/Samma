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
  // Tailwind's rotate utilities (including RTL flips) use the separate CSS
  // rotate property, so they still compose with the glyph's base transform.
  const Icon: IconComponent = ({ size, style, ...props }) => {
    if (rotate) {
      const base = `rotate(${rotate}deg)`;
      const transform = style?.transform;
      style = {
        ...style,
        transform: transform && transform !== "none" ? `${transform} ${base}` : base,
      };
    }
    return (
      <Glyph
        {...(size !== undefined && { width: size, height: size })}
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
