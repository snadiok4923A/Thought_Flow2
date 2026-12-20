import test from "node:test";
import assert from "node:assert/strict";
import {
  NOTES_PROTOCOL,
  applyChapterDelivery,
  applyEnsureChapter,
  emptyNotesLedger,
  listChapterNodes,
  toNotesAck,
} from "../src/utils/questionflowNotes.js";

const root = () => ({
  id: "root",
  text: "Board",
  notes: "manual root note",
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

const ensurePayload = (overrides = {}) => ({
  protocol: NOTES_PROTOCOL,
  sessionId: "s1",
  sessionTitle: "Cloud",
  chapterKey: "s1:group:g1",
  chapterTitle: "Chapter 1 — Introduction",
  chapterOrder: 1,
  structure: "linked",
  ...overrides,
});

const delivery = (overrides = {}) => ({
  protocol: NOTES_PROTOCOL,
  sessionId: "s1",
  sessionTitle: "Cloud",
  chapterKey: "s1:group:g1",
  chapterTitle: "Chapter 1 — Introduction",
  chapterOrder: 1,
  questionId: "q1",
  questionNumber: "1",
  questionText: "Define cloud computing.",
  order: 0,
  answer: "Cloud computing delivers computing services over the internet.",
  answerHtml: "<p>Cloud computing delivers computing services over the internet.</p>",
  structure: "linked",
  ...overrides,
});

test("linked chapter creates one parent node and one connected child note per question", () => {
  let tree = root();
  let ledger = emptyNotesLedger();
  const ensured = applyEnsureChapter({ tree, ledger, payload: ensurePayload() });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.action, "chapter-created");
  tree = ensured.tree;
  ledger = ensured.ledger;
  const chapterId = ensured.nodeId;
  assert.ok(chapterId);
  const chapterNode = allNodes(tree).find((node) => node.id === chapterId);
  assert.equal(chapterNode.text, "Chapter 1 — Introduction");
  assert.equal(chapterNode.notes, "");

  for (let i = 1; i <= 3; i++) {
    const result = applyChapterDelivery({
      tree,
      ledger,
      payload: delivery({
        questionId: `q${i}`,
        questionNumber: String(i),
        questionText: `Question ${i}`,
        order: i - 1,
        answer: `Answer ${i}`,
        answerHtml: `<p>Answer ${i}</p>`,
      }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.action, "child-created");
    tree = result.tree;
    ledger = result.ledger;
  }

  const freshChapter = allNodes(tree).find((node) => node.id === chapterId);
  assert.equal(freshChapter.rightChildren.length, 3);
  assert.equal(freshChapter.rightChildren[0].rightChildren.length, 0);
  assert.equal(freshChapter.rightChildren[0].text, "Q1. Question 1");
  assert.match(freshChapter.rightChildren[0].notes, /Answer 1/);
  assert.match(freshChapter.rightChildren[2].notes, /Answer 3/);
  // The parent chapter note itself stays clean and existing positions stay unchanged.
  assert.equal(freshChapter.notes, "");
  assert.equal(tree.x, 650);
  assert.equal(tree.y, 260);
  assert.equal(tree.notes, "manual root note");
  assert.equal(toNotesAck({ ...applyChapterDelivery({ tree, ledger, payload: delivery({ questionId: "q1" }) }), structure: "linked" }).structure, "linked");
});

test("retrying a linked delivery never creates a duplicate child note", () => {
  let tree = root();
  let ledger = emptyNotesLedger();
  const ensured = applyEnsureChapter({ tree, ledger, payload: ensurePayload() });
  tree = ensured.tree;
  ledger = ensured.ledger;
  const first = applyChapterDelivery({ tree, ledger, payload: delivery() });
  assert.equal(first.ok, true);
  tree = first.tree;
  ledger = first.ledger;

  const retry = applyChapterDelivery({ tree, ledger, payload: delivery() });
  assert.equal(retry.ok, true);
  assert.equal(retry.action, "duplicate");
  assert.equal(retry.changed, false);
  const chapterNode = allNodes(retry.tree).find((node) => node.id === ensured.nodeId);
  assert.equal(chapterNode.rightChildren.length, 1);
  assert.equal(allNodes(retry.tree).length, 3); // root + chapter + one child

  // Changed answer updates the same child node instead of adding another.
  const updated = applyChapterDelivery({
    tree: retry.tree,
    ledger: retry.ledger,
    payload: delivery({ answer: "A better answer.", answerHtml: "<p>A better answer.</p>" }),
  });
  assert.equal(updated.action, "updated");
  const afterUpdate = allNodes(updated.tree).find((node) => node.id === ensured.nodeId);
  assert.equal(afterUpdate.rightChildren.length, 1);
  assert.match(afterUpdate.rightChildren[0].notes, /A better answer/);
});

test("linked note keeps a child note the user edited and reports note-edited", () => {
  let tree = root();
  let ledger = emptyNotesLedger();
  const ensured = applyEnsureChapter({ tree, ledger, payload: ensurePayload() });
  const first = applyChapterDelivery({ tree: ensured.tree, ledger: ensured.ledger, payload: delivery() });
  tree = first.tree;
  ledger = first.ledger;
  const chapterNode = allNodes(tree).find((node) => node.id === ensured.nodeId);
  const child = chapterNode.rightChildren[0];
  const edited = {
    ...tree,
    rightChildren: tree.rightChildren.map((node) =>
      node.id === ensured.nodeId
        ? {
            ...node,
            rightChildren: node.rightChildren.map((item) =>
              item.id === child.id ? { ...item, notes: "<p>My own notes</p>" } : item,
            ),
          }
        : node,
    ),
  };
  const conflict = applyChapterDelivery({
    tree: edited,
    ledger,
    payload: delivery({ answer: "Different answer", answerHtml: "<p>Different answer</p>" }),
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, "note-edited");
});

test("existing ThoughtFlow node can be linked as a chapter without touching its notes", () => {
  const existing = {
    id: "existing-unit-1",
    text: "Unit 1",
    notes: "<p>Original chapter notes stay.</p>",
    drawing: null,
    images: [],
    x: 420,
    y: 180,
    rightChildren: [],
    children: [],
  };
  const tree = { ...root(), rightChildren: [existing] };
  const ensured = applyEnsureChapter({
    tree,
    ledger: emptyNotesLedger(),
    payload: ensurePayload({
      chapterTitle: "Unit 1",
      existingNodeId: "existing-unit-1",
      structure: "single",
    }),
  });
  assert.equal(ensured.ok, true);
  assert.equal(ensured.nodeId, "existing-unit-1");
  const after = allNodes(ensured.tree).find((node) => node.id === "existing-unit-1");
  assert.equal(after.notes, "<p>Original chapter notes stay.</p>");
  assert.equal(after.x, 420);
  assert.equal(after.y, 180);
});

test("four linked chapters each get one parent and all their child answers", () => {
  let tree = root();
  let ledger = emptyNotesLedger();
  const chapters = [1, 2, 3, 4].map((n) => ({
    key: `s1:group:g${n}`,
    title: `Chapter ${n} — Unit ${n}`,
    questions: [0, 1].map((offset) => `${n}-${offset + 1}`),
  }));
  for (const chapter of chapters) {
    const ensured = applyEnsureChapter({
      tree,
      ledger,
      payload: ensurePayload({ chapterKey: chapter.key, chapterTitle: chapter.title, chapterOrder: Number(chapter.key.slice(-1)) }),
    });
    tree = ensured.tree;
    ledger = ensured.ledger;
    for (const [index, questionId] of chapter.questions.entries()) {
      const result = applyChapterDelivery({
        tree,
        ledger,
        payload: delivery({
          chapterKey: chapter.key,
          chapterTitle: chapter.title,
          questionId,
          questionNumber: String(index + 1),
          questionText: `Question ${questionId}`,
          order: index,
          answer: `Answer ${questionId}`,
          answerHtml: `<p>Answer ${questionId}</p>`,
        }),
      });
      assert.equal(result.ok, true);
      tree = result.tree;
      ledger = result.ledger;
    }
    // Retry every answer of the chapter; nothing should be added.
    const before = allNodes(tree).length;
    for (const [index, questionId] of chapter.questions.entries()) {
      const retry = applyChapterDelivery({
        tree,
        ledger,
        payload: delivery({
          chapterKey: chapter.key,
          chapterTitle: chapter.title,
          questionId,
          questionNumber: String(index + 1),
          questionText: `Question ${questionId}`,
          order: index,
          answer: `Answer ${questionId}`,
          answerHtml: `<p>Answer ${questionId}</p>`,
        }),
      });
      assert.equal(retry.action, "duplicate");
      tree = retry.tree;
      ledger = retry.ledger;
    }
    assert.equal(allNodes(tree).length, before);
  }
  // Root + 4 chapter nodes + 8 child nodes.
  assert.equal(allNodes(tree).length, 13);
  assert.equal(Object.keys(ledger.chapters).length, 4);
  const listed = listChapterNodes(tree);
  assert.ok(listed.some((node) => node.title === "Chapter 4 — Unit 4"));
  assert.ok(listed.some((node) => node.title === "Q1. Question 1-1"));
});
