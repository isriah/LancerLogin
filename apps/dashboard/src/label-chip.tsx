import type { CSSProperties } from "react";

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/** The color a chip may show: a `#rrggbb` string, else undefined. Anything else (CSS keywords, `url(...)`, 3-digit hex) is ignored. */
export function labelChipColor(color: string | null | undefined): string | undefined {
  return typeof color === "string" && HEX_COLOR.test(color) ? color.toLowerCase() : undefined;
}

/**
 * A roster label as a chip. A label linked to a colored Discord role gets a colored left edge; the text keeps the theme's
 * color so a dark role color stays readable on the dark theme.
 */
export function LabelChip({ name, color, className }: { name: string; color?: string | null; className?: string }) {
  const edge = labelChipColor(color);
  return <span className={["label-chip", className].filter(Boolean).join(" ")} data-role-color={edge ? "true" : undefined} style={edge ? { "--label-chip-color": edge } as CSSProperties : undefined}>{name}</span>;
}

/** Chips for a list of labels that wrap onto more lines; `empty` shows when there are none. */
export function LabelChips({ labels, empty, className }: { labels: readonly { id?: string; name: string; color?: string | null }[]; empty?: React.ReactNode; className?: string }) {
  if (!labels.length) return <>{empty ?? null}</>;
  return <span className={["label-chip-list", className].filter(Boolean).join(" ")}>{labels.map((label) => <LabelChip key={label.id ?? label.name} name={label.name} color={label.color} />)}</span>;
}
