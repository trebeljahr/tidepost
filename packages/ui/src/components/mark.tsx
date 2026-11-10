import { ICON_COLORS, ICON_PATHS } from "@starter/shared/icon";
import { type ReactElement, useId } from "react";

/** The tidepost wave mark. Decorative: put the name in text next to it. */
export function TidepostMark({ size = 24, className }: { size?: number; className?: string }): ReactElement {
  const id = useId();
  const clip = `${id}-r`;
  const grad = `${id}-g`;
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} className={className} aria-hidden="true" focusable="false">
      <defs>
        <clipPath id={clip}>
          <rect width="64" height="64" rx="14" />
        </clipPath>
        <linearGradient id={grad} x1="0" y1="10" x2="0" y2="64" gradientUnits="userSpaceOnUse">
          {ICON_COLORS.wave.map(([offset, color]) => (
            <stop key={offset} offset={offset} stopColor={color} />
          ))}
        </linearGradient>
      </defs>
      <g clipPath={`url(#${clip})`}>
        <rect width="64" height="64" fill={ICON_COLORS.tile} />
        <path d={ICON_PATHS.backSwell} fill={ICON_COLORS.backSwell} />
        <path d={ICON_PATHS.wave} fill={`url(#${grad})`} />
        <path d={ICON_PATHS.foam} fill={ICON_COLORS.foam} />
        <path d={ICON_PATHS.frontSwell} fill={ICON_COLORS.frontSwell} />
      </g>
    </svg>
  );
}
