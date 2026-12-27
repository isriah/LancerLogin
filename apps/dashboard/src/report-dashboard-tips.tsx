import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** What one point of a chart says: a line for each value, such as "Dec 14" and "37.8%". */
export type ValueTip = { label: string; value: string }[];

/**
 * Exact values for a chart. Mark what each entry of `tips` is drawn as with `data-tip={index}` inside the element that gets
 * `chart`. Pointing at a mark, tapping it, or using the arrow keys on the chart shows its values. With `nearest`, the closest
 * mark across counts, so a small point never has to be hit exactly.
 */
export function useValueTips(tips: readonly ValueTip[], label: string, nearest = false) {
  const chart = useRef<HTMLElement>(null), bubble = useRef<HTMLDivElement>(null); const [open, setOpen] = useState<{ index: number; spoken: boolean }>(); const tip = open && tips[open.index];
  const marks = (index?: number) => Array.from(chart.current?.querySelectorAll<HTMLElement>(index === undefined ? "[data-tip]" : `[data-tip="${index}"]`) ?? []);
  const show = (index: number | undefined, spoken = false) => setOpen((current) => index === undefined ? undefined : current?.index === index && current.spoken === spoken ? current : { index, spoken });
  function point(event: React.PointerEvent) {
    let mark: Element | null | undefined = (event.target as Element).closest("[data-tip]");
    if (nearest) { let least = Infinity; for (const item of marks()) { const box = item.getBoundingClientRect(); const away = Math.abs(box.left + box.width / 2 - event.clientX); if (away < least) { least = away; mark = item; } } }
    show(mark ? Number(mark.getAttribute("data-tip")) : undefined);
  }
  function key(event: React.KeyboardEvent) {
    if (event.key === "Escape" && open) { event.stopPropagation(); return setOpen(undefined); }
    if (event.target !== event.currentTarget || !tips.length) return;
    const by = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0; if (!by) return;
    event.preventDefault(); show(open ? Math.max(0, Math.min(tips.length - 1, open.index + by)) : by > 0 ? 0 : tips.length - 1, true);
  }
  useLayoutEffect(() => {
    const element = bubble.current; if (!open || !element) return;
    // The browser's top layer, so neither the card's own scrolling nor a dialog can cut it off.
    if (element.showPopover && !element.matches(":popover-open")) element.showPopover();
    const boxes = marks(open.index).map((item) => item.getBoundingClientRect()); if (!boxes.length) return;
    const at = boxes.reduce((top, box) => box.top < top.top ? box : top), size = element.getBoundingClientRect(); const above = at.top - size.height - 8;
    element.style.left = `${Math.max(8, Math.min(innerWidth - size.width - 8, at.left + at.width / 2 - size.width / 2))}px`; element.style.top = `${above >= 8 ? above : at.bottom + 8}px`;
  });
  useEffect(() => {
    if (!open) return; const close = () => setOpen(undefined); const outside = (event: Event) => { if (!chart.current?.contains(event.target as Node)) close(); };
    window.addEventListener("scroll", close, true); window.addEventListener("resize", close); window.addEventListener("pointerdown", outside);
    return () => { window.removeEventListener("scroll", close, true); window.removeEventListener("resize", close); window.removeEventListener("pointerdown", outside); };
  }, [Boolean(open)]);
  return {
    active: tip ? open.index : undefined,
    chart: {
      ref: (element: HTMLElement | null) => { chart.current = element; }, tabIndex: 0, "aria-label": `${label}. Use the arrow keys to read each value.`,
      onPointerMove: point, onPointerDown: point, onPointerLeave: (event: React.PointerEvent) => { if (event.pointerType !== "touch") setOpen(undefined); }, onKeyDown: key, onBlur: () => setOpen(undefined),
    },
    tip: <><span className="visually-hidden" role="status">{tip && open.spoken ? tip.map((line) => `${line.label}: ${line.value}`).join(", ") : ""}</span>
      {tip && <div ref={bubble} className="dashboard-tip" aria-hidden="true" {...{ popover: "manual" }}>{tip.map((line, index) => <span key={index}>{line.label}<strong>{line.value}</strong></span>)}</div>}</>,
  };
}
