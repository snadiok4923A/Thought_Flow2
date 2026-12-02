export function canvasNodeId(target) {
  // Collapse, add, media and other interactive node controls are not a card click.
  if (!target?.closest || target.closest("button, input, textarea, select, a, [role='button'], [contenteditable='true']")) return null;
  return target.closest(".mind-map-node[data-node-id]")?.getAttribute("data-node-id") ?? null;
}

export function chooseCanvasSource(id, eligible) {
  if (id === null) return { selected: null, error: "" };
  const matches = eligible.filter((item) => String(item.id) === id);
  if (matches.length !== 1) return { selected: null, error: "Choose another node. The destination, root and its ancestors cannot be merged here." };
  return { selected: matches[0], error: "" };
}

export function topPanelPosition(anchor, viewportWidth, width = 340) {
  const margin = 12;
  const actualWidth = Math.max(0, Math.min(width, viewportWidth - margin * 2));
  return { left: Math.max(margin, Math.min(anchor.left, viewportWidth - margin - actualWidth)), top: Math.max(margin, anchor.bottom + 10), width: actualWidth };
}
