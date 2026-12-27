import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { dashboardColumns } from "../../../packages/shared/src/report-dashboard.ts";
import { besideTarget, dropBeside, dropWidget, resizeWidget, resizeWidgetHeight, type Widget } from "./report-dashboard-model";

export type ArrangeAction = "move" | "left" | "right" | "height";
type Held = { id: string; action: ArrangeAction; widgets: Widget[]; column: number; pointer: number; startX: number; startY: number; x: number; y: number; grabX: number; grabY: number; width: number; gridTop: number; moving: boolean };

/**
 * Dragging a widget to another place, or one of its borders to resize it. `shown` is the arrangement while something is held;
 * letting go passes it to `onChange`, and Escape puts everything back. The page keeps its element order until then, so
 * nothing is rebuilt mid-drag.
 */
export function useArrange(widgets: Widget[], onChange: (next: Widget[], id: string, action: ArrangeAction) => void) {
  const grid = useRef<HTMLDivElement>(null), held = useRef<Held | undefined>(undefined); const [shown, setShown] = useState<{ widgets: Widget[]; id: string; action: ArrangeAction }>(); const latest = useRef(shown); latest.current = shown;
  const stop = useRef<() => void>(undefined); useEffect(() => () => stop.current?.(), []);
  const slot = (id: string) => grid.current?.querySelector<HTMLElement>(`[data-widget-slot="${CSS.escape(id)}"]`);
  /** The grid as drawn: one column on a phone, and the distance from one column or height step to the next. */
  function measure() {
    const style = getComputedStyle(grid.current!), gap = parseFloat(style.columnGap), box = grid.current!.getBoundingClientRect(); const columns = style.gridTemplateColumns.split(" ").length > 1 ? dashboardColumns : 1;
    return { box, columns, across: (box.width + gap) / columns, down: parseFloat(style.gridAutoRows) + parseFloat(style.rowGap) };
  }
  /** Keep the held card under the pointer, wherever its place in the grid is now. */
  function follow() {
    const item = held.current; if (!item?.moving || item.action !== "move") return; const place = slot(item.id), card = place?.firstElementChild as HTMLElement | null; if (!place || !card) return;
    // A card that got narrower stays under the pointer.
    const box = place.getBoundingClientRect(); card.style.translate = `${item.x - item.grabX * Math.min(1, box.width / item.width) - box.left}px ${item.y - item.grabY - box.top}px`;
  }
  useLayoutEffect(follow);
  function update() {
    const item = held.current; if (!item || !grid.current) return;
    if (!item.moving) { if (Math.hypot(item.x - item.startX, item.y - item.startY) < 5) return; item.moving = true; setShown({ widgets: item.widgets, id: item.id, action: item.action }); }
    const { box, columns, across, down } = measure(); const x = Math.round((item.x - item.startX) / across), y = Math.round((item.y - item.startY - (box.top - item.gridTop)) / down); let next: Widget[];
    if (item.action === "move") {
      // Sides are read from the arrangement before the drag, so widgets making room don't change the answer. Straight up or down only reorders.
      const beside = columns > 1 && Math.abs(item.x - item.startX) >= 32 ? besideTarget(item.widgets, item.id, { column: (item.x - box.left) / across, row: (item.y - box.top) / down }) : undefined;
      next = beside && dropBeside(item.widgets, item.id, beside.target, beside.side) || dropWidget(item.widgets, item.id, { column: (item.x - item.grabX - box.left) / across, row: (item.y - item.grabY - box.top) / down }, across / down, columns);
    }
    else if (item.action === "height") next = resizeWidgetHeight(item.widgets, item.id, y);
    // Pulled outward, a border stops at the edge of the dashboard.
    else { const width = item.widgets.find((widget) => widget.id === item.id)!.width; next = resizeWidget(item.widgets, item.id, item.action, item.action === "right" ? Math.min(x, dashboardColumns - item.column - width) : Math.max(x, -item.column)); }
    if (JSON.stringify(next.map(({ id, width, height }) => [id, width, height])) !== JSON.stringify((latest.current?.widgets ?? item.widgets).map(({ id, width, height }) => [id, width, height]))) setShown({ widgets: next, id: item.id, action: item.action });
    follow();
  }
  function begin(event: React.PointerEvent, id: string, action: ArrangeAction) {
    if (held.current || event.button !== 0 || !grid.current) return; const place = slot(id); if (!place) return;
    const box = place.getBoundingClientRect();
    held.current = { id, action, widgets, column: Number(place.dataset.column), pointer: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, grabX: event.clientX - box.left, grabY: event.clientY - box.top, width: box.width, gridTop: grid.current.getBoundingClientRect().top, moving: false };
    const move = (input: PointerEvent) => { const item = held.current; if (!item || input.pointerId !== item.pointer) return; item.x = input.clientX; item.y = input.clientY; update(); };
    const finish = (keep: boolean) => {
      const item = held.current; stop.current?.(); if (!item) return; const card = slot(item.id)?.firstElementChild as HTMLElement | null; if (card) card.style.translate = "";
      const result = latest.current; held.current = undefined; setShown(undefined); if (keep && item.moving && result) onChange(result.widgets, item.id, item.action);
    };
    const up = (input: PointerEvent) => { if (input.pointerId === held.current?.pointer) finish(true); }; const cancel = (input: PointerEvent) => { if (input.pointerId === held.current?.pointer) finish(false); };
    const key = (input: KeyboardEvent) => { if (input.key === "Escape") { input.preventDefault(); input.stopPropagation(); finish(false); } };
    // Holding something near the top or bottom of the window scrolls the page.
    let frame = requestAnimationFrame(function scroll() {
      const item = held.current; if (item?.moving && item.action !== "left" && item.action !== "right") { const edge = 60, by = item.y < edge ? item.y - edge : item.y > innerHeight - edge ? item.y - innerHeight + edge : 0; if (by) { window.scrollBy({ top: Math.max(-16, Math.min(16, by / 3)), behavior: "instant" }); update(); } }
      frame = requestAnimationFrame(scroll);
    });
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", up); window.addEventListener("pointercancel", cancel); window.addEventListener("keydown", key, true);
    stop.current = () => { stop.current = undefined; cancelAnimationFrame(frame); window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", cancel); window.removeEventListener("keydown", key, true); };
  }
  return { grid, shown, begin };
}
