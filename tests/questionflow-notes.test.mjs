import test from "node:test";
import assert from "node:assert/strict";
import {
  NOTES_PROTOCOL,
  NOTES_LEDGER_KEY,
  applyChapterDelivery,
  applyEnsureChapter,
  validateDelivery,
  validateEnsureChapter,
  buildChapterEntryHtml,
  orderChapterEntries,
  readNotesLedger,
  saveNotesLedger,
  normalizeNotesLedger,
  toNotesAck,
  emptyNotesLedger,
} from "../src/utils/questionflowNotes.js";

const root = () => ({
  id: "root",
  text: "Board",
  notes: "",
  drawing: null,
  images: [],
  x: 650,
  y: 260,
  rightChildren: [],
  children: [],
});

const allNodes = (node) => {
  if (!node) return [];
  const out = [node];
  for (const child of [...(node.rightChildren || []), ...(node.children || [])]) {
    out.push(...allNodes(child));
  }
  return out;
};
const chapterNodes = (tree) => allNodes(tree).filter((n) => n.id !== tree.id);

const delivery = (overrides = {}) => ({
  protocol: NOTES_PROTOCOL,
  sessionId: "s1",
  sessionTitle: "Cloud Computing",
  chapterKey: "qf:s1:unit-1",
  chapterTitle: "Unit 1 — Cloud Basics",
  chapterOrder: 1,
  questionId: "q1",
  questionNumber: "1",
  questionText: "Define cloud computing.",
  marks: 2,
  order: 1,
  answer: "Cloud computing is the delivery of computing services over the internet.",
  answerHtml: "<p>Cloud computing is the delivery of computing services over the internet.</p>",
  fingerprint: "fp-q1",
  mode: "auto",
  ...overrides,
});

const deliver = (tree, ledger, payload, direction) =>
  applyChapterDelivery({ tree, ledger, payload, direction });
const ensure = (tree, ledger, payload, direction) =>
  applyEnsureChapter({ tree, ledger, payload, direction });

const mockStorage = () => {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    map,
  };
};

test("delivery validation rejects malformed and unsupported payloads", () => {
  assert.equal(validateDelivery(null).reason, "invalid");
  assert.equal(validateDelivery(delivery({ protocol: 2 })).reason, "unsupported-version");
  assert.equal(validateDelivery(delivery({ protocol: undefined })).reason, "unsupported-version");
  assert.equal(validateDelivery(delivery({ sessionId: " " })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ chapterKey: "" })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ chapterTitle: "" })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ questionId: "" })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ questionText: "" })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ answer: "   " })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ answer: "x".repeat(200001) })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ order: -1 })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ mode: "other" })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ parentNodeId: 5 })).reason, "invalid");
  assert.equal(validateDelivery(delivery({ questionNumber: { bad: true } })).reason, "invalid");
  assert.equal(validateEnsureChapter(delivery()).ok, true);
  assert.equal(validateEnsureChapter({ protocol: 1, sessionId: "s1" }).reason, "invalid");
  assert.equal(validateEnsureChapter({ protocol: 1, sessionId: "s1", chapterKey: "c", chapterTitle: "T" }).ok, true);
});

test("first delivery creates exactly one chapter note with no question child nodes", () => {
  const result = deliver(root(), emptyNotesLedger(), delivery());
  assert.equal(result.ok, true);
  assert.equal(result.action, "chapter-created");
  assert.equal(result.entryCount, 1);
  assert.equal(result.changed, true);
  const nodes = chapterNodes(result.tree);
  assert.equal(nodes.length, 1, "one chapter note only");
  assert.equal(nodes[0].id, result.nodeId);
  assert.equal(nodes[0].text, "Unit 1 — Cloud Basics");
  assert.equal((nodes[0].rightChildren || []).length, 0, "no child node per Q&A");
  assert.equal((nodes[0].children || []).length, 0, "no child node per Q&A");
  assert.match(nodes[0].notes, /Q1\. Define cloud computing\. \(2 marks\)/);
  assert.match(nodes[0].notes, /cloud computing is the delivery/i);
});

test("questions append inside the same chapter note in original order", () => {
  let tree = root();
  let ledger = emptyNotesLedger();
  const first = deliver(tree, ledger, delivery({
    questionId: "q1", questionNumber: "1", order: 1, questionText: "First question?", answer: "First answer",
  }));
  assert.equal(first.action, "chapter-created");
  tree = first.tree;
  ledger = first.ledger;

  const third = deliver(tree, ledger, delivery({
    questionId: "q3", questionNumber: "3", order: 3, questionText: "Third question?", answer: "Third answer",
  }));
  assert.equal(third.action, "appended");
  tree = third.tree;
  ledger = third.ledger;

  const second = deliver(tree, ledger, delivery({
    questionId: "q2", questionNumber: "2", order: 2, questionText: "Second question?", answer: "Second answer",
  }));
  assert.equal(second.action, "appended");
  tree = second.tree;

  const nodes = chapterNodes(tree);
  assert.equal(nodes.length, 1, "still exactly one chapter note");
  const notes = nodes[0].notes;
  const i1 = notes.indexOf("Q1. First question?");
  const i2 = notes.indexOf("Q2. Second question?");
  const i3 = notes.indexOf("Q3. Third question?");
  assert.ok(i1 >= 0 && i2 > i1 && i3 > i2, "original question order is preserved");
  assert.equal((notes.match(/<hr>/g) || []).length, 2, "entries separated by rules");
  assert.equal(second.entryCount, 3);
});

test("duplicate delivery does not create a second note or a second answer", () => {
  const first = deliver(root(), emptyNotesLedger(), delivery());
  const again = deliver(first.tree, first.ledger, delivery());
  assert.equal(again.ok, true);
  assert.equal(again.action, "duplicate");
  assert.equal(again.changed, false);
  assert.equal(again.tree, first.tree, "tree is not changed");
  const nodes = chapterNodes(again.tree);
  assert.equal(nodes.length, 1);
  assert.equal((nodes[0].notes.match(/Define cloud computing/g) || []).length, 1);
});

test("a longer answer updates the same entry instead of adding another answer", () => {
  const first = deliver(root(), emptyNotesLedger(), delivery({ answer: "Short answer." }));
  const updated = deliver(first.tree, first.ledger, delivery({ answer: "Longer and complete answer." }));
  assert.equal(updated.action, "updated");
  assert.equal(updated.changed, true);
  assert.equal(updated.entryCount, 1);
  const nodes = chapterNodes(updated.tree);
  assert.equal(nodes.length, 1);
  assert.match(nodes[0].notes, /Longer and complete answer\./);
  assert.doesNotMatch(nodes[0].notes, /Short answer\./);
  assert.equal((nodes[0].notes.match(/Define cloud computing/g) || []).length, 1);
});

test("ensure-chapter automatically creates the next chapter note and delivery fills it", () => {
  const chapter1 = deliver(root(), emptyNotesLedger(), delivery());
  const nextKey = "qf:s1:unit-2";
  const ensured = ensure(chapter1.tree, chapter1.ledger, {
    protocol: 1, sessionId: "s1", sessionTitle: "Cloud Computing",
    chapterKey: nextKey, chapterTitle: "Unit 2 — Virtualisation", chapterOrder: 2,
  });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.action, "chapter-created");
  assert.equal(chapterNodes(ensured.tree).length, 2);
  const emptyNote = ensured.tree.rightChildren.find((n) => n.id === ensured.nodeId);
  assert.equal(emptyNote.text, "Unit 2 — Virtualisation");
  assert.equal(emptyNote.notes, "");

  const again = ensure(ensured.tree, ensured.ledger, {
    protocol: 1, sessionId: "s1", chapterKey: nextKey,
    chapterTitle: "Unit 2 — Virtualisation", chapterOrder: 2,
  });
  assert.equal(again.action, "duplicate");
  assert.equal(again.changed, false);
  assert.equal(chapterNodes(again.tree).length, 2, "ensure never duplicates a chapter note");

  const filled = deliver(ensured.tree, ensured.ledger, delivery({
    chapterKey: nextKey, chapterTitle: "Unit 2 — Virtualisation", chapterOrder: 2,
    questionId: "u2q1", questionNumber: "1", order: 1,
    questionText: "What is a hypervisor?", answer: "A hypervisor runs virtual machines.",
  }));
  assert.equal(filled.ok, true);
  assert.equal(filled.action, "appended");
  assert.equal(filled.nodeId, ensured.nodeId, "answer goes into the ensured chapter note");
  assert.equal(chapterNodes(filled.tree).length, 2);
  assert.match(chapterNodes(filled.tree).find((n) => n.id === ensured.nodeId).notes, /hypervisor/);
});

test("separate chapters create exactly one separate note each", () => {
  const chapter1 = deliver(root(), emptyNotesLedger(), delivery());
  const chapter2 = deliver(chapter1.tree, chapter1.ledger, delivery({
    chapterKey: "qf:s1:unit-2", chapterTitle: "Unit 2", chapterOrder: 2,
    questionId: "q4", questionNumber: "4", order: 4, questionText: "Second chapter question?", answer: "Second chapter answer",
  }));
  assert.equal(chapter2.action, "chapter-created");
  assert.notEqual(chapter2.nodeId, chapter1.nodeId);
  const nodes = chapterNodes(chapter2.tree);
  assert.equal(nodes.length, 2);
  const firstNote = nodes.find((n) => n.text === "Unit 1 — Cloud Basics");
  const secondNote = nodes.find((n) => n.text === "Unit 2");
  assert.ok(firstNote && secondNote);
  assert.match(firstNote.notes, /Define cloud computing/);
  assert.match(secondNote.notes, /Second chapter question/);
  assert.doesNotMatch(secondNote.notes, /Define cloud computing/);
});

test("user-edited chapter note is protected: new entries append, changed answers are refused", () => {
  const first = deliver(root(), emptyNotesLedger(), delivery());
  const chapterId = first.nodeId;
  const editedTree = {
    ...first.tree,
    rightChildren: first.tree.rightChildren.map((n) =>
      n.id === chapterId ? { ...n, notes: `${n.notes}\n<p>My own summary.</p>` } : n,
    ),
  };
  const added = deliver(editedTree, first.ledger, delivery({
    questionId: "q2", questionNumber: "2", order: 2, questionText: "Second question?", answer: "Second answer",
  }));
  assert.equal(added.ok, true);
  assert.equal(added.action, "appended");
  const addedNote = chapterNodes(added.tree).find((n) => n.id === chapterId);
  assert.match(addedNote.notes, /My own summary\./, "user text is kept");
  assert.ok(addedNote.notes.indexOf("My own summary.") < addedNote.notes.indexOf("Second question?"), "new entry appends after user text");
  assert.equal(chapterNodes(added.tree).length, 1);

  const changed = deliver(added.tree, added.ledger, delivery({
    answer: "A completely rewritten answer that would overwrite user edits.",
  }));
  assert.equal(changed.ok, false);
  assert.equal(changed.reason, "note-edited");
  assert.equal(changed.changed, false);
  assert.equal(changed.tree, added.tree, "edited note stays untouched");
  assert.doesNotMatch(chapterNodes(changed.tree).find((n) => n.id === chapterId).notes, /rewritten answer/);
});

test("missing chapter node is recreated once with every stored entry in order", () => {
  const first = deliver(root(), emptyNotesLedger(), delivery({
    questionId: "q1", questionNumber: "1", order: 1, questionText: "First?", answer: "A1",
  }));
  const second = deliver(first.tree, first.ledger, delivery({
    questionId: "q2", questionNumber: "2", order: 2, questionText: "Second?", answer: "A2",
  }));
  const emptyBoard = root();
  const recovered = deliver(emptyBoard, second.ledger, delivery({
    questionId: "q2", questionNumber: "2", order: 2, questionText: "Second?", answer: "A2",
  }));
  assert.equal(recovered.ok, true);
  assert.equal(recovered.action, "chapter-created");
  assert.equal(recovered.entryCount, 2);
  const nodes = chapterNodes(recovered.tree);
  assert.equal(nodes.length, 1, "recovery creates one note, not duplicates");
  assert.match(nodes[0].notes, /First\?/);
  assert.match(nodes[0].notes, /Second\?/);
  assert.ok(nodes[0].notes.indexOf("First?") < nodes[0].notes.indexOf("Second?"));
});

test("chapter note attaches under parentNodeId when given, else the board root", () => {
  const tree = {
    ...root(),
    rightChildren: [{
      id: "dest", text: "Destination", notes: "", drawing: null, images: [],
      x: 830, y: 260, rightChildren: [], children: [],
    }],
  };
  const placed = deliver(tree, emptyNotesLedger(), delivery({ parentNodeId: "dest" }));
  assert.equal(placed.ok, true);
  const dest = placed.tree.rightChildren.find((n) => n.id === "dest");
  assert.equal(dest.rightChildren.length, 1);
  assert.equal(dest.rightChildren[0].id, placed.nodeId);
  assert.equal(placed.tree.rightChildren.length, 1, "nothing added directly to root");

  const fallback = deliver(tree, emptyNotesLedger(), delivery({ parentNodeId: "missing" }));
  assert.equal(fallback.ok, true);
  assert.equal(fallback.tree.rightChildren.length, 2, "unknown parent falls back to root");
});

test("plain answer fallback escapes unsafe HTML and keeps line breaks", () => {
  const html = buildChapterEntryHtml({
    questionText: "Explain <b>tags</b>.",
    questionNumber: "5",
    marks: 1,
    answer: "Line one\n<script>alert(1)</script>",
    answerHtml: undefined,
  });
  assert.match(html, /Q5\. Explain &lt;b&gt;tags&lt;\/b&gt;\. \(1 mark\)/);
  assert.match(html, /Line one<br>&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
});

test("entry ordering sorts by order, then question number, then first-seen sequence", () => {
  const entries = {
    c: { order: 2, questionNumber: "10", seq: 3, renderedEntry: "C" },
    a: { order: 1, questionNumber: "2", seq: 1, renderedEntry: "A" },
    b: { order: 1, questionNumber: "1", seq: 2, renderedEntry: "B" },
  };
  assert.deepEqual(orderChapterEntries(entries).map((e) => e.renderedEntry), ["B", "A", "C"]);
});

test("ledger round trips through storage and is capped at 300 chapters", () => {
  const storage = mockStorage();
  const first = deliver(root(), emptyNotesLedger(), delivery());
  saveNotesLedger(first.ledger, storage);
  assert.ok(storage.map.has(NOTES_LEDGER_KEY));
  const loaded = readNotesLedger(storage);
  assert.equal(Object.keys(loaded.chapters).length, 1);
  assert.equal(loaded.chapters["qf:s1:unit-1"].nodeId, first.nodeId);

  const big = { version: 1, chapters: {} };
  for (let i = 0; i < 305; i++) {
    big.chapters[`k${i}`] = {
      nodeId: `n${i}`, chapterKey: `k${i}`, chapterTitle: `T${i}`,
      chapterOrder: i, renderedNote: "", userEdited: false, entries: {},
    };
  }
  saveNotesLedger(big, storage);
  assert.equal(Object.keys(readNotesLedger(storage).chapters).length, 300);

  storage.setItem(NOTES_LEDGER_KEY, "{broken");
  assert.deepEqual(readNotesLedger(storage), emptyNotesLedger());
  assert.deepEqual(normalizeNotesLedger({ version: 2, chapters: {} }), emptyNotesLedger());
});

test("missing board and invalid payloads return stable reasons without touching the tree", () => {
  const noBoard = deliver(null, emptyNotesLedger(), delivery());
  assert.equal(noBoard.ok, false);
  assert.equal(noBoard.reason, "no-board");
  const tree = root();
  const invalid = deliver(tree, emptyNotesLedger(), delivery({ answer: "" }));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "invalid");
  assert.equal(invalid.tree, tree);
  const oldVersion = deliver(tree, emptyNotesLedger(), delivery({ protocol: 2 }));
  assert.equal(oldVersion.reason, "unsupported-version");
});

test("ack shape exposes only the small result fields", () => {
  const result = deliver(root(), emptyNotesLedger(), delivery());
  const ack = toNotesAck(result);
  assert.deepEqual(ack, {
    ok: true,
    action: "chapter-created",
    chapterKey: "qf:s1:unit-1",
    nodeId: result.nodeId,
    entryCount: 1,
  });
  assert.deepEqual(toNotesAck({ ok: false, reason: "note-edited" }), { ok: false, reason: "note-edited" });
  assert.deepEqual(toNotesAck(null), { ok: false, reason: "error" });
});
