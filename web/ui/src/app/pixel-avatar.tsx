import { useEffect, useMemo, useRef, useSyncExternalStore, type CSSProperties, type ReactElement } from "react";
import clsx from "clsx";

/**
 * Pixel-art animal avatars. A seed (usually the agent id) always resolves to the same animal and
 * colour. The figure is an inline SVG on a 12×12 grid, so it stays crisp at any size and needs no
 * network request.
 *
 * The eyes carry the state: open when idle, looking aside while working, closed and greyed out when
 * offline. The figure only moves on hover (or when its surrounding control is hovered) and bounces
 * once when that control is pressed.
 */
export type PixelAvatarState = "idle" | "working" | "offline";

interface Species {
  /** Twelve rows of twelve cells: `X` body, `o` body shade, `w` body tint, `k` dark, `d` deep brown, `t` orange, `p` pink, `.` empty. */
  rows: readonly string[];
  /** Body colours this animal may take; the seed picks one. */
  colors: readonly string[];
  /** Top-left cell of each eye (1×2 cells); the default sits on rows 5–6, three cells in from each side. */
  eyes?: readonly (readonly number[])[];
  eyeColor?: string;
}

const SPECIES = {
  cat: { rows: [".X........X.", ".XX......XX.", ".XpX....XpX.", ".XXXXXXXXXX.", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXppXXXXX", "XXXXXXXXXXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(76% 0.15 60)", "oklch(74% 0.015 260)", "oklch(90% 0.045 85)"] },
  tabby: { rows: [".X........X.", ".XX......XX.", ".XpX....XpX.", ".XXXoXXoXXX.", "XXXXoXXoXXXX", "XXXXXXXXXXXX", "oXXXXXXXXXXo", "XXXXXppXXXXX", "ooXXXXXXXXoo", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(76% 0.15 60)", "oklch(74% 0.015 260)", "oklch(62% 0.09 55)"] },
  tuxedo: { rows: [".X........X.", ".XX......XX.", ".XpX....XpX.", ".XXXXwwXXXX.", "XXXXXwwXXXXX", "XXXXXwwXXXXX", "XXXXwwwwXXXX", "XXXwwppwwXXX", "XXwwwwwwwwXX", ".XwwwwwwwwX.", "..wwwwwwww..", "............"], colors: ["oklch(36% 0.025 275)"], eyeColor: "oklch(86% 0.16 100)" },
  blackcat: { rows: [".X........X.", ".XX......XX.", ".XpX....XpX.", ".XXXXXXXXXX.", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXppXXXXX", "XXXXXXXXXXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(36% 0.025 275)"], eyeColor: "oklch(86% 0.16 100)" },
  calico: { rows: [".t........k.", ".tt......kk.", ".tpt....kpk.", ".tttXXXXkkk.", "ttttXXXXXkkk", "tttXXXXXXXkk", "ttXXXXXXXXXk", "XXXXXppXXXXX", "XXXXXXXXXXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(90% 0.045 85)"] },
  siamese: { rows: [".d........d.", ".dd......dd.", ".ddX....Xdd.", ".XXXXXXXXXX.", "XXXXXXXXXXXX", "XXXddddddXXX", "XXXddddddXXX", "XXXXdppdXXXX", "XXXXXddXXXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(90% 0.045 85)"], eyes: [[4, 5], [7, 5]], eyeColor: "oklch(78% 0.13 235)" },
  white: { rows: [".X........X.", ".XX......XX.", ".XpX....XpX.", ".XXXXXXXXXX.", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXppXXXXX", "XXXXXXXXXXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(91% 0.008 250)"], eyeColor: "oklch(68% 0.14 235)" },
  british: { rows: ["............", ".X........X.", ".XX......XX.", ".XXXXXXXXXX.", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXppXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", ".XXXXXXXXXX.", "............"], colors: ["oklch(66% 0.035 250)"], eyeColor: "oklch(80% 0.16 75)" },
  fold: { rows: ["............", "............", ".XXX....XXX.", "XXoXXXXXXoXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXppXXXXX", "XXXXXXXXXXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(74% 0.015 260)", "oklch(90% 0.045 85)", "oklch(76% 0.15 60)"] },
  ragdoll: { rows: [".d........d.", ".dd......dd.", ".dpd....dpd.", ".ddddwwdddd.", "dddddwwddddd", "ddddwwwwdddd", "dddwwwwwwddd", "XXwwwppwwwXX", "XXXwwwwwwXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(90% 0.045 85)"], eyeColor: "oklch(78% 0.13 235)" },
  tortie: { rows: [".X........X.", ".XX......XX.", ".XpX....XpX.", ".XXtXXXXXXX.", "XttXXXXXtXXX", "XXXXXXXXttXX", "XXXXXXXXXtXX", "XtXXXppXXXXX", "XttXXXXXXtXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(36% 0.025 275)"], eyeColor: "oklch(86% 0.16 100)" },
  mainecoon: { rows: ["X..........X", "XX........XX", ".XpX....XpX.", ".XXXXXXXXXX.", "XXXXoXXoXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "wXXXXppXXXXw", "wwXXwwwwXXww", ".wwwwwwwwww.", "..ww.ww.ww..", "............"], colors: ["oklch(62% 0.09 55)", "oklch(74% 0.015 260)"] },
  sphynx: { rows: ["X..........X", "XX........XX", "XpX......XpX", "XppX....XppX", "XppXXXXXXppX", ".XXXoXXoXXX.", ".XXXXXXXXXX.", ".XXXXXXXXXX.", "..XXXppXXX..", "..XXXXXXXX..", "...XXXXXX...", "............"], colors: ["oklch(84% 0.05 40)"], eyes: [[3, 6], [8, 6]], eyeColor: "oklch(52% 0.11 200)" },
  bicolor: { rows: [".X........X.", ".XX......XX.", ".XpX....XpX.", ".XXXXXXXXXX.", "XXXXXXXXXXXX", "XXXXXwwXXXXX", "XXXXwwwwXXXX", "XXwwwppwwwXX", "wwwwwwwwwwww", ".wwwwwwwwww.", "..wwwwwwww..", "............"], colors: ["oklch(76% 0.15 60)", "oklch(74% 0.015 260)"] },
  bunny: { rows: ["..XX....XX..", "..XpX..XpX..", "..XpX..XpX..", "..XpX..XpX..", "..XXXXXXXX..", ".XXXXXXXXXX.", ".XXXXXXXXXX.", ".XXXXXXXXXX.", ".XXXXppXXXX.", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(74% 0.015 260)", "oklch(80% 0.08 75)", "oklch(84% 0.06 300)"], eyes: [[3, 6], [8, 6]] },
  bear: { rows: ["............", ".XX......XX.", "XooX....XooX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXwwwwXXXX", "XXXwwkkwwXXX", ".XXwwwwwwXX.", "..XXXXXXXX..", "............"], colors: ["oklch(62% 0.09 55)", "oklch(80% 0.08 75)"] },
  fox: { rows: ["X..........X", "XX........XX", "XkX......XkX", "XXXX....XXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "wwXXXXXXXXww", ".wwwXXXXwww.", "..wwwkkwww..", "...wwwwww...", "............"], colors: ["oklch(70% 0.17 45)"] },
  panda: { rows: ["............", "kkk......kkk", "kkkXXXXXXkkk", ".XXXXXXXXXX.", "XXkkkXXkkkXX", "XXkkkXXkkkXX", "XXkkkXXkkkXX", "XXkkkXXkkkXX", "XXXXXkkXXXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(89% 0.008 260)"], eyeColor: "#fff" },
  frog: { rows: ["............", ".XXX....XXX.", "XwwwX..XwwwX", "XwwwXXXXwwwX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XoXXXXXXXXoX", "XXooooooooXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(76% 0.16 145)"], eyes: [[2, 2], [9, 2]] },
  chick: { rows: [".....XX.....", "....XX......", "...XXXXXX...", "..XXXXXXXX..", ".XXXXXXXXXX.", ".XXXXXXXXXX.", ".XXXXttXXXX.", ".XXXXttXXXX.", ".XXXXXXXXXX.", "..XXXXXXXX..", "...tt..tt...", "............"], colors: ["oklch(88% 0.15 97)"], eyes: [[3, 4], [8, 4]] },
  penguin: { rows: ["............", "...XXXXXX...", "..XXXXXXXX..", ".XXXXXXXXXX.", ".XXwwXXwwXX.", ".XwwwwwwwwX.", ".XwwwwwwwwX.", ".XwwwttwwwX.", ".XXwwwwwwXX.", "..XXXXXXXX..", "...tt..tt...", "............"], colors: ["oklch(42% 0.05 255)"] },
  owl: { rows: ["X..........X", "XX........XX", "XXXXXXXXXXXX", "XwwwwXXwwwwX", "XwwwwXXwwwwX", "XwwwwXXwwwwX", "XwwwwttwwwwX", "XXXXXttXXXXX", "XXoXXXXXXoXX", ".XXXoXXoXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(62% 0.09 55)", "oklch(66% 0.07 300)"], eyes: [[3, 4], [8, 4]] },
  pig: { rows: ["............", "XX........XX", "XXX......XXX", ".XXXXXXXXXX.", "XXXXXXXXXXXX", "XXXXXXXXXXXX", "XXXooooooXXX", "XXXokookoXXX", "XXXooooooXXX", ".XXXXXXXXXX.", "..XXXXXXXX..", "............"], colors: ["oklch(84% 0.08 5)"], eyes: [[3, 4], [8, 4]] },
  dog: { rows: ["............", "..XXXXXXXX..", "ooXXXXXXXXoo", "ooXXXXXXXXoo", "ooXXXXXXXXoo", "ooXXXXXXXXoo", "ooXXwwwwXXoo", ".oXwwkkwwXo.", "..XwwwwwwX..", "..XXwppwXX..", "...XXppXX...", "............"], colors: ["oklch(80% 0.08 75)", "oklch(62% 0.09 55)", "oklch(74% 0.015 260)"], eyes: [[4, 4], [7, 4]] },
  mouse: { rows: ["............", ".XXX....XXX.", "XXXXX..XXXXX", "XppXX..XXppX", "XppXXXXXXppX", ".XXXXXXXXXX.", "..XXXXXXXX..", "..XXXXXXXX..", "..XXXXXXXX..", "...XXppXX...", "....XXXX....", "............"], colors: ["oklch(74% 0.015 260)", "oklch(80% 0.08 75)"], eyes: [[4, 6], [7, 6]] },
  koala: { rows: ["............", "XXX......XXX", "XwwXXXXXXwwX", "XwwXXXXXXwwX", "XXXXXXXXXXXX", ".XXXXXXXXXX.", ".XXXXkkXXXX.", ".XXXXkkXXXX.", ".XXXXkkXXXX.", "..XXXXXXXX..", "...XXXXXX...", "............"], colors: ["oklch(74% 0.015 260)"], eyes: [[3, 5], [8, 5]] },
} as const satisfies Record<string, Species>;

export type PixelAvatarSpecies = keyof typeof SPECIES;
export const PIXEL_AVATAR_SPECIES = Object.keys(SPECIES) as PixelAvatarSpecies[];

const cellClass: Record<string, string> = { X: "b", o: "o", w: "w", k: "k", d: "d", t: "t", p: "p" };
const bodies = new Map<PixelAvatarSpecies, ReactElement[]>();
function body(species: PixelAvatarSpecies) {
  let cells = bodies.get(species);
  if (cells) return cells;
  cells = [];
  SPECIES[species].rows.forEach((row, y) => {
    for (let x = 0; x < row.length;) {
      const cell = row[x]!;
      let end = x + 1;
      while (end < row.length && row[end] === cell) end++;
      // Rows overlap by a hair so no seam shows between them at fractional sizes.
      if (cell !== ".") cells!.push(<rect key={`${x}-${y}`} className={cellClass[cell]} x={x} y={y} width={end - x} height={1.03} />);
      x = end;
    }
  });
  bodies.set(species, cells);
  return cells;
}

function hash(value: string) {
  let result = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    result ^= value.charCodeAt(index);
    result = Math.imul(result, 0x01000193);
  }
  return result >>> 0;
}

/** Every animal in every colour it may take: a seed picks one of these, so two partners are the same figure as seldom as the set allows. */
const FIGURES = PIXEL_AVATAR_SPECIES.flatMap((species) => (SPECIES[species].colors as readonly string[]).map((color, index) => ({ id: `${species}:${index}`, species, color })));
/** The figures there are to choose from, each under the id a choice is kept by. */
export const PIXEL_AVATAR_FIGURES: readonly { id: string; species: PixelAvatarSpecies; color: string }[] = FIGURES;

// The figures chosen for seeds: where a partner's record names one, the application sets it here once, and every
// place that draws that seed shows it.
const chosen = new Map<string, string>(), watchers = new Set<() => void>();
let version = 0;
/** Keeps `figure` (an id of `PIXEL_AVATAR_FIGURES`) for a seed, or with none goes back to the one the seed resolves to. */
export function choosePixelAvatar(seed: string, figure?: string) {
  const key = seed.trim() || "agent", next = figure && FIGURES.some((item) => item.id === figure) ? figure : undefined;
  if (chosen.get(key) === next) return;
  if (next) chosen.set(key, next); else chosen.delete(key);
  version++;
  for (const watcher of watchers) watcher();
}
const watch = (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; };

/** The animal and body colour a seed resolves to. Pass `species` to keep a chosen animal and only derive its colour. */
export function pixelAvatarFor(seed: string, species?: PixelAvatarSpecies): { id?: string; species: PixelAvatarSpecies; color: string } {
  const key = seed.trim() || "agent", value = hash(key);
  if (species) {
    const colors: readonly string[] = SPECIES[species].colors;
    return { species, color: colors[(value >>> 8) % colors.length]! };
  }
  const kept = chosen.get(key);
  return FIGURES.find((item) => item.id === kept) ?? FIGURES[value % FIGURES.length]!;
}

const pressTargets = "button, a, [role='button'], [role='option'], [data-avatar-hover]";

export function PixelAvatar(props: {
  seed: string;
  /** Overrides the animal the seed would pick. */
  species?: PixelAvatarSpecies;
  /** Draws this figure (an id of `PIXEL_AVATAR_FIGURES`) whatever the seed: for a list to choose from. */
  figure?: string;
  size?: number;
  state?: PixelAvatarState;
  /** Hover and press motion; turn off where many avatars repeat, such as a message list. */
  animated?: boolean;
  className?: string;
  style?: CSSProperties;
  title?: string;
}) {
  const size = props.size ?? 32, state = props.state ?? "idle", animated = props.animated ?? true;
  const choice = useSyncExternalStore(watch, () => version, () => version);
  const { species, color } = useMemo(() => FIGURES.find((item) => item.id === props.figure) ?? pixelAvatarFor(props.seed, props.species),
    [props.seed, props.species, props.figure, choice]);
  const definition: Species = SPECIES[species];
  const eyes = definition.eyes ?? [[3, 5], [8, 5]];
  const root = useRef<HTMLSpanElement>(null);
  // A press on the surrounding control bounces the figure once.
  useEffect(() => {
    const element = root.current, target = element?.closest<HTMLElement>(pressTargets) ?? element;
    if (!animated || !element || !target) return;
    const bounce = () => {
      element.removeAttribute("data-bounce");
      void element.offsetWidth;
      element.setAttribute("data-bounce", "");
    };
    const settle = (event: AnimationEvent) => { if (event.animationName === "agent-pixel-avatar-bounce") element.removeAttribute("data-bounce"); };
    target.addEventListener("pointerdown", bounce);
    element.addEventListener("animationend", settle);
    return () => { target.removeEventListener("pointerdown", bounce); element.removeEventListener("animationend", settle); };
  }, [animated]);
  return (
    <span ref={root} className={clsx("agent-pixel-avatar", props.className)} data-state={state} data-species={species}
      data-animated={animated ? "" : undefined} title={props.title}
      {...(props.title ? { role: "img", "aria-label": props.title } : { "aria-hidden": true })}
      style={{ width: size, height: size, "--pixel-avatar-color": color, ...props.style } as CSSProperties}>
      <svg viewBox="0 0 12 12" shapeRendering="crispEdges" focusable="false" aria-hidden="true">
        {body(species)}
        <g className="eyes" {...(definition.eyeColor ? { style: { fill: definition.eyeColor } } : {})}>
          {eyes.map(([x = 0, y = 0], index) => state === "offline"
            ? <rect key={index} x={x - 0.5} y={y + 1.1} width={2} height={0.8} />
            : <rect key={index} x={x} y={y} width={1} height={2} />)}
        </g>
      </svg>
    </span>
  );
}

/** A group shown as up to three of its members' figures stacked together. */
export function PixelAvatarGroup(props: { seeds: readonly string[]; size?: number; className?: string; style?: CSSProperties; title?: string }) {
  const size = props.size ?? 32, seeds = props.seeds.slice(0, 3);
  const cell = Math.round(size * 0.56);
  const places: CSSProperties[] = seeds.length === 1 ? [{ left: (size - cell) / 2, top: (size - cell) / 2 }]
    : seeds.length === 2 ? [{ left: 0, top: (size - cell) / 2 }, { right: 0, top: (size - cell) / 2 }]
    : [{ left: (size - cell) / 2, top: 0 }, { left: 0, bottom: 0 }, { right: 0, bottom: 0 }];
  return (
    <span className={clsx("agent-pixel-avatar-group", props.className)} title={props.title}
      {...(props.title ? { role: "img", "aria-label": props.title } : { "aria-hidden": true })}
      style={{ width: size, height: size, ...props.style }}>
      {seeds.map((seed, index) => <PixelAvatar key={seed} seed={seed} size={cell} style={{ position: "absolute", ...places[index] }} />)}
    </span>
  );
}
