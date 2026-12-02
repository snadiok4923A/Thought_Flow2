// Branch merge: immutable tree transforms, preserve all unaffected coordinates.

function childrenOf(node) {
  return [...(node.rightChildren || []), ...(node.children || [])];
}

function collectNodes(root) {
  const result = [];
  const stack = root ? [root] : [];
  while (stack.length) {
    const node = stack.pop();
    result.push(node);
    const children = childrenOf(node);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return result;
}

export function listMergeSources(root, destinationId) {
  const result = [];
  function walk(node, path, ancestors) {
    if (!node) return;
    const name = String(node.text || "Untitled");
    const nextPath = [...path, name];
    if (node.id !== root.id && node.id !== destinationId &&
        !collectNodes(node).some((child) => child.id === destinationId)) {
      result.push({ id: node.id, label: name, path: nextPath.join(" / "), count: collectNodes(node).length });
    }
    for (const child of childrenOf(node)) walk(child, nextPath, [...ancestors, node.id]);
  }
  walk(root, [], []);
  return result;
}

export function readSavedMindMap(raw) {
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  const source = parsed?.format === "thoughtflow" ? parsed.tree : parsed;
  if (!source || typeof source !== "object" || Array.isArray(source)) throw new Error("Invalid ThoughtFlow mind map.");
  let count = 0;
  function normalize(node, fallbackX, fallbackY, side, depth) {
    if (!node || typeof node !== "object" || Array.isArray(node) ||
        !(typeof node.id === "string" && node.id.length || typeof node.id === "number" && Number.isFinite(node.id))) {
      throw new Error("The saved file contains an invalid node.");
    }
    if (++count > 20000 || depth > 250) throw new Error("This mind map is too large or deeply nested to merge safely.");
    for (const field of ["children", "rightChildren", "images"]) {
      if (node[field] != null && !Array.isArray(node[field])) throw new Error("Invalid " + field + " in saved mind map.");
    }
    for (const field of ["text", "notes"]) {
      if (node[field] != null && typeof node[field] !== "string") throw new Error("Invalid " + field + " in saved mind map.");
    }
    const x = Number.isFinite(node.x) ? node.x : fallbackX;
    const y = Number.isFinite(node.y) ? node.y : fallbackY;
    if (Math.abs(x) > 1e7 || Math.abs(y) > 1e7) throw new Error("Saved node coordinates are outside the supported range.");
    // The existing editor renders rich HTML. Refuse active markup in imported
    // notes rather than changing the user's legitimate formatting.
    if (typeof document !== "undefined" && node.notes) {
      const template = document.createElement("template");
      template.innerHTML = node.notes;
      for (const el of template.content.querySelectorAll("*")) {
        if (["script", "iframe", "object", "embed", "link", "meta", "base", "form", "input", "button", "template", "svg", "math"].includes(el.localName.toLowerCase())) {
          throw new Error("Saved notes contain unsupported active HTML.");
        }
        for (const attr of el.attributes) {
          const name = attr.name.toLowerCase();
          const value = attr.value.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase();
          if (name.startsWith("on") || name === "srcdoc" ||
              (["href", "src", "xlink:href", "action", "formaction"].includes(name) &&
              (/^(javascript|vbscript|file):/.test(value) || (value.startsWith("data:") && !/^data:image\/(png|jpeg|jpg|gif|webp|bmp);/.test(value))))) {
            throw new Error("Saved notes contain an unsafe HTML attribute.");
          }
        }
      }
    }
    return {
      ...node, text: node.text ?? "", notes: node.notes ?? "", x, y,
      ...(node.side || side ? { side: node.side || side } : {}),
      rightChildren: (node.rightChildren || []).map((child, i) => normalize(child, x + 220, y + i * 90, "right", depth + 1)),
      children: (node.children || []).map((child, i) => normalize(child, x + i * 220, y + 100, "down", depth + 1)),
    };
  }
  return normalize(source, 650, 260, null, 0);
}

function nodeRect(node, dimensions) {
  const dim = dimensions?.[node.id];
  return {
    x: Number.isFinite(node.x) ? node.x : 650,
    y: Number.isFinite(node.y) ? node.y : 260,
    w: Math.max(1, Number(dim?.width ?? dim?.w) || Math.max(200, Math.min(360, 48 + String(node.text || "").length * 9))),
    h: Math.max(1, Number(dim?.height ?? dim?.h) || 72),
  };
}

function moveTree(node, dx, dy) {
  return {
    ...node,
    x: (Number.isFinite(node.x) ? node.x : 650) + dx,
    y: (Number.isFinite(node.y) ? node.y : 260) + dy,
    rightChildren: (node.rightChildren || []).map((child) => moveTree(child, dx, dy)),
    children: (node.children || []).map((child) => moveTree(child, dx, dy)),
  };
}

function remapTreeIds(node, taken, prefix, counter) {
  let id;
  do { id = prefix + "-" + (++counter.value); } while (taken.has(id));
  taken.add(id);
  return {
    ...node, id,
    rightChildren: (node.rightChildren || []).map((child) => remapTreeIds(child, taken, prefix, counter)),
    children: (node.children || []).map((child) => remapTreeIds(child, taken, prefix, counter)),
  };
}

function detachBranch(root, sourceId) {
  function walk(node) {
    let changed = false;
    function visit(children) {
      const result = [];
      for (const child of children || []) {
        if (child.id === sourceId) { changed = true; continue; }
        const next = walk(child);
        if (next !== child) changed = true;
        result.push(next);
      }
      return result;
    }
    const rightChildren = visit(node.rightChildren);
    const children = visit(node.children);
    return changed ? { ...node, rightChildren, children } : node;
  }
  return walk(root);
}

function appendBranch(root, destinationId, branch, direction) {
  if (root.id === destinationId) {
    const key = direction === "right" ? "rightChildren" : "children";
    return { ...root, [key]: [...(root[key] || []), branch] };
  }
  const rightChildren = (root.rightChildren || []).map((child) => appendBranch(child, destinationId, branch, direction));
  const children = (root.children || []).map((child) => appendBranch(child, destinationId, branch, direction));
  if (rightChildren.every((child, i) => child === root.rightChildren[i]) &&
      children.every((child, i) => child === root.children[i])) return root;
  return { ...root, rightChildren, children };
}

function placeBranch(branch, destination, remainingTree, direction, dimensions, isImport) {
  const branchNodes = collectNodes(branch);
  const rects = branchNodes.map((node) => nodeRect(node, isImport ? {} : dimensions));
  const anchor = rects[0];
  const minX = Math.min(...rects.map((r) => r.x)), minY = Math.min(...rects.map((r) => r.y));
  const maxX = Math.max(...rects.map((r) => r.x + r.w)), maxY = Math.max(...rects.map((r) => r.y + r.h));
  const dest = nodeRect(destination, dimensions);
  const gap = 36;
  const horizontal = direction === "right";
  let dx = horizontal ? dest.x + dest.w + gap - minX : dest.x + (dest.w - anchor.w) / 2 - anchor.x;
  let dy = horizontal ? dest.y + (dest.h - anchor.h) / 2 - anchor.y : dest.y + dest.h + gap - minY;
  const occupied = collectNodes(remainingTree).map((node) => nodeRect(node, dimensions));
  // Translate only the incoming branch. Every collision advances along the
  // selected axis, beyond the obstructing rect; no existing node is moved.
  for (let i = 0; i <= occupied.length; i++) {
    let next = horizontal ? dx : dy;
    for (const r of occupied) {
      const overlaps = minX + dx < r.x + r.w + gap && maxX + dx + gap > r.x &&
        minY + dy < r.y + r.h + gap && maxY + dy + gap > r.y;
      if (overlaps) next = Math.max(next, horizontal ? r.x + r.w + gap - minX : r.y + r.h + gap - minY);
    }
    if (next === (horizontal ? dx : dy)) return moveTree(branch, dx, dy);
    if (horizontal) dx = next; else dy = next;
  }
  throw new Error("Could not find free space for the merged branch.");
}

export function mergeMindMap(root, options) {
  const { destinationId, sourceId, importedTree, direction, dimensions = {} } = options;
  if (!root || (direction !== "right" && direction !== "down")) throw new Error("Choose a merge destination and direction.");
  const nodes = collectNodes(root);
  const destination = nodes.find((node) => node.id === destinationId);
  if (!destination) throw new Error("The selected destination no longer exists.");
  let branch, remainingTree = root;
  if (importedTree) {
    const taken = new Set(nodes.map((node) => node.id));
    const prefix = "merge-" + (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + "-" + Math.random().toString(36).slice(2));
    branch = remapTreeIds(readSavedMindMap(importedTree), taken, prefix, { value: 0 });
  } else {
    branch = nodes.find((node) => node.id === sourceId);
    if (!branch) throw new Error("The selected source no longer exists.");
    if (branch.id === root.id) throw new Error("The root node cannot be moved into another branch.");
    if (collectNodes(branch).some((node) => node.id === destinationId)) throw new Error("A node cannot be merged into itself or one of its descendants.");
    remainingTree = detachBranch(root, sourceId);
  }
  const positioned = { ...placeBranch(branch, destination, remainingTree, direction, dimensions, !!importedTree), side: direction };
  return { tree: appendBranch(remainingTree, destinationId, positioned, direction), mergedRootId: positioned.id };
}
