// The tidepost mark: a breaking wave on a night-blue tile, drawn on a 64×64 grid.
// One source for the favicon, app icons, project page and the UI's <TidepostMark>.
// Shapes run past the tile on the left, right and bottom so a maskable icon can
// shrink them into its safe zone and still fill the square.
// PNGs are made from this by `pnpm run icons` (scripts/write-icons.mjs).

export const ICON_COLORS = {
  tile: "#0b1a2e",
  wave: [
    [0, "#5eead4"],
    [0.45, "#22a3c9"],
    [1, "#0c3a66"],
  ],
  foam: "#ecfeff",
  backSwell: "#1b3b63",
  frontSwell: "#0a2a4a",
} as const;

export const ICON_PATHS = {
  backSwell: "M-24 39H-2C5 39 9 33.5 13 29.5 16 26.5 19.5 25.5 23 26.5L42 88H-24Z",
  wave: "M-24 48H-2C8 48 14 42 18 33 23 20 31 12 42 11 51 10 57 16 57 23 57 30 52 34 47 34 42 34 39 31 39 27.5 39 25 40.5 23.2 42.5 22.5 36 22.5 31 28 31 36 31 45 37 51 46 51 54 51 60 48 66 45L88 37V88H-24Z",
  foam: "M17 35C22 21 31 12 42 11 51 10 57 16 57 23 57 30 52 34 47 34 42 34 39 31 39 27.5 39 25 40.5 23.2 42.5 22.5 41.5 26 43.5 29.5 47 29.5 50.5 29.5 53 26.5 53 23 53 18 48.5 15 42 15 33 15 25 21 17 35Z",
  frontSwell: "M-24 59H-2C9 59 17 55 27 55 37 55 42 51 50 51 57 51 61 53 66 54L88 58V88H-24Z",
} as const;

export interface IconSvgOptions {
  /** Corner radius of the tile in grid units; 0 for a full square (apple-touch, maskable). */
  radius?: number;
  /** Scale of the drawing around the centre; 0.8 keeps it inside a maskable icon's safe zone. */
  scale?: number;
  /** Prefix for gradient and clip ids, so two inline marks on one page do not collide. */
  idPrefix?: string;
}

/** The mark as a standalone SVG document. */
export function iconSvg({ radius = 14, scale = 1, idPrefix = "tp" }: IconSvgOptions = {}): string {
  const c = ICON_COLORS;
  const stops = c.wave.map(([o, color]) => `<stop offset="${o}" stop-color="${color}"/>`).join("");
  const t = scale === 1 ? "" : ` transform="translate(${32 * (1 - scale)} ${32 * (1 - scale)}) scale(${scale})"`;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
    `<defs><clipPath id="${idPrefix}-r"><rect width="64" height="64" rx="${radius}"/></clipPath>` +
    `<linearGradient id="${idPrefix}-g" x1="0" y1="10" x2="0" y2="64" gradientUnits="userSpaceOnUse">${stops}</linearGradient></defs>` +
    `<g clip-path="url(#${idPrefix}-r)"><rect width="64" height="64" fill="${c.tile}"/><g${t}>` +
    `<path d="${ICON_PATHS.backSwell}" fill="${c.backSwell}"/>` +
    `<path d="${ICON_PATHS.wave}" fill="url(#${idPrefix}-g)"/>` +
    `<path d="${ICON_PATHS.foam}" fill="${c.foam}"/>` +
    `<path d="${ICON_PATHS.frontSwell}" fill="${c.frontSwell}"/>` +
    `</g></g></svg>`
  );
}
