// QuestionFlow -> ThoughtFlow chapter notes importer.
//
// One note per QuestionFlow chapter: every question-answer pair of a chapter
// is appended inside that chapter note's HTML, in the original question order.
// No child node is created per question-answer pair. All changes use the
// existing tree helpers and the existing capture note formatter, so the note
// formatting and HTML sanitizing stay identical to AI Chat Capture.
//
// Messages arrive from the QuestionFlow extension through
// content/thoughtflow-bridge.js as `questionflow-notes-*` window messages.
// This module has no side effects until readNotesLedger/saveNotesLedger are
// called, which keeps it testable in Node.

import { buildCaptureNoteHtml } from './aiCapture.js';
import { addNodeInDirection, findNodeById, updateNodeInTree } from './treeUtils.js';

export const NOTES_PROTOCOL = 1;
export const NOTES_LEDGER_KEY = 'questionflow-notes-ledger-v1';
export const MAX_ANSWER_CHARS = 200000;
export const MAX_PAYLOAD_CHARS = 500000;
export const MAX_CHAPTERS = 300;
export const MAX_ENTRY_HTML_CHARS = 500000;

const NOTE_SEPARATOR = '\n<hr>\n';

function isNonEmptyText(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}

function isOptionalText(value, max) {
  return value === undefined || value === null || (typeof value === 'string' && value.length <= max);
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeOrder(value) {
  return isNonNegativeNumber(value) ? value : 0;
}

function payloadTooLarge(payload) {
  try {
    return JSON.stringify(payload).length > MAX_PAYLOAD_CHARS;
  } catch {
    return true;
  }
}

function normalizeOptionalNumberText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.trim() && value.length <= 40) return value.trim();
  return '';
}

function normalizeParentId(value) {
  return typeof value === 'string' && value.trim() && value.length <= 200 ? value.trim() : null;
}

function normalizeMarks(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Deterministic short hash for answer-change detection (not used for security). */
export function notesHash(value) {
  const text = String(value ?? '');
  let h1 = 2166136261;
  let h2 = 52711;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619);
    h2 = Math.imul(h2, 33) ^ c;
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}-${text.length}`;
}

/**
 * Validates one question-answer delivery. Returns a normalized value or a
 * stable reason code (`unsupported-version`, `invalid`).
 */
export function validateDelivery(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.protocol !== NOTES_PROTOCOL) return { ok: false, reason: 'unsupported-version' };
  if (payloadTooLarge(payload)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.sessionId, 200)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.chapterKey, 300)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.chapterTitle, 200)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.questionId, 200)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.questionText, 20000)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.answer, MAX_ANSWER_CHARS)) return { ok: false, reason: 'invalid' };
  if (!isOptionalText(payload.answerHtml, MAX_ENTRY_HTML_CHARS)) return { ok: false, reason: 'invalid' };
  if (!isOptionalText(payload.sessionTitle, 300)) return { ok: false, reason: 'invalid' };
  if (payload.chapterOrder !== undefined && !isNonNegativeNumber(payload.chapterOrder)) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.order !== undefined && !isNonNegativeNumber(payload.order)) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.fingerprint !== undefined && !isOptionalText(payload.fingerprint, 400)) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.mode !== undefined && payload.mode !== 'auto' && payload.mode !== 'manual') {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.questionNumber !== undefined && payload.questionNumber !== null &&
      !(typeof payload.questionNumber === 'string' && payload.questionNumber.length <= 40) &&
      !(typeof payload.questionNumber === 'number' && Number.isFinite(payload.questionNumber))) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.parentNodeId !== undefined && !isOptionalText(payload.parentNodeId, 200)) {
    return { ok: false, reason: 'invalid' };
  }
  return {
    ok: true,
    value: {
      protocol: NOTES_PROTOCOL,
      sessionId: payload.sessionId.trim(),
      sessionTitle: typeof payload.sessionTitle === 'string' ? payload.sessionTitle.trim() : '',
      chapterKey: payload.chapterKey.trim(),
      chapterTitle: payload.chapterTitle.trim(),
      chapterOrder: normalizeOrder(payload.chapterOrder),
      questionId: payload.questionId.trim(),
      questionNumber: normalizeOptionalNumberText(payload.questionNumber),
      questionText: payload.questionText.trim(),
      marks: normalizeMarks(payload.marks),
      order: normalizeOrder(payload.order),
      answer: payload.answer,
      answerHtml: typeof payload.answerHtml === 'string' && payload.answerHtml.trim() ? payload.answerHtml : '',
      fingerprint: typeof payload.fingerprint === 'string' ? payload.fingerprint : '',
      mode: payload.mode === 'manual' ? 'manual' : 'auto',
      parentNodeId: normalizeParentId(payload.parentNodeId),
    },
  };
}

/** Validates a chapter-ensure request (creates the note before answers arrive). */
export function validateEnsureChapter(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.protocol !== NOTES_PROTOCOL) return { ok: false, reason: 'unsupported-version' };
  if (payloadTooLarge(payload)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.sessionId, 200)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.chapterKey, 300)) return { ok: false, reason: 'invalid' };
  if (!isNonEmptyText(payload.chapterTitle, 200)) return { ok: false, reason: 'invalid' };
  if (!isOptionalText(payload.sessionTitle, 300)) return { ok: false, reason: 'invalid' };
  if (payload.chapterOrder !== undefined && !isNonNegativeNumber(payload.chapterOrder)) {
    return { ok: false, reason: 'invalid' };
  }
  if (payload.parentNodeId !== undefined && !isOptionalText(payload.parentNodeId, 200)) {
    return { ok: false, reason: 'invalid' };
  }
  return {
    ok: true,
    value: {
      protocol: NOTES_PROTOCOL,
      sessionId: payload.sessionId.trim(),
      sessionTitle: typeof payload.sessionTitle === 'string' ? payload.sessionTitle.trim() : '',
      chapterKey: payload.chapterKey.trim(),
      chapterTitle: payload.chapterTitle.trim(),
      chapterOrder: normalizeOrder(payload.chapterOrder),
      parentNodeId: normalizeParentId(payload.parentNodeId),
    },
  };
}

/**
 * Renders one question-answer entry with the existing AI Capture note format:
 * question paragraph, blank line, then the sanitized rich answer or escaped
 * plain text. Question number and marks stay visible inside the chapter note.
 */
export function buildChapterEntryHtml(entry) {
  const number = typeof entry.questionNumber === 'string' ? entry.questionNumber.trim() : '';
  const prefix = number ? `Q${number}. ` : '';
  const marks = Number.isFinite(entry.marks)
    ? ` (${entry.marks} mark${entry.marks === 1 ? '' : 's'})`
    : '';
  const question = `${prefix}${String(entry.questionText ?? '').trim()}${marks}`;
  return buildCaptureNoteHtml({
    question,
    answer: String(entry.answer ?? ''),
    answerHtml: entry.answerHtml || undefined,
  });
}

function compareQuestionNumbers(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return String(a ?? '').localeCompare(String(b ?? ''));
}

/** Entries in the original question order (payload order, then number, then first seen). */
export function orderChapterEntries(entries) {
  return Object.values(entries || {}).sort(
    (a, b) =>
      normalizeOrder(a.order) - normalizeOrder(b.order) ||
      compareQuestionNumbers(a.questionNumber, b.questionNumber) ||
      normalizeOrder(a.seq) - normalizeOrder(b.seq),
  );
}

/** Full note HTML for a chapter: every entry joined with a horizontal rule. */
export function renderChapterNote(entries) {
  return orderChapterEntries(entries)
    .map((entry) => entry.renderedEntry)
    .filter((html) => typeof html === 'string' && html.trim())
    .join(NOTE_SEPARATOR);
}

export function emptyNotesLedger() {
  return { version: 1, chapters: {} };
}

/** Accepts only a well-formed ledger; anything else starts clean. */
export function normalizeNotesLedger(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1 ||
      !raw.chapters || typeof raw.chapters !== 'object' || Array.isArray(raw.chapters)) {
    return emptyNotesLedger();
  }
  const chapters = {};
  for (const [key, record] of Object.entries(raw.chapters)) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    if (typeof record.chapterKey !== 'string' || !record.chapterKey) continue;
    if (typeof record.nodeId !== 'string' && typeof record.nodeId !== 'number') continue;
    const entries = {};
    if (record.entries && typeof record.entries === 'object' && !Array.isArray(record.entries)) {
      for (const [questionId, entry] of Object.entries(record.entries)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        if (typeof entry.renderedEntry !== 'string') continue;
        entries[questionId] = {
          questionId: typeof entry.questionId === 'string' ? entry.questionId : questionId,
          questionNumber: typeof entry.questionNumber === 'string' ? entry.questionNumber : '',
          order: normalizeOrder(entry.order),
          seq: normalizeOrder(entry.seq),
          renderedEntry: entry.renderedEntry,
          answerHash: typeof entry.answerHash === 'string' ? entry.answerHash : '',
        };
      }
    }
    chapters[key] = {
      nodeId: record.nodeId,
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
      sessionTitle: typeof record.sessionTitle === 'string' ? record.sessionTitle : '',
      chapterKey: record.chapterKey,
      chapterTitle: typeof record.chapterTitle === 'string' ? record.chapterTitle : '',
      chapterOrder: normalizeOrder(record.chapterOrder),
      renderedNote: typeof record.renderedNote === 'string' ? record.renderedNote : undefined,
      userEdited: Boolean(record.userEdited),
      entries,
    };
  }
  return { version: 1, chapters };
}

function storageOrNull(storage) {
  if (storage) return storage;
  try {
    return globalThis.localStorage || null;
  } catch {
    return null;
  }
}

export function readNotesLedger(storage) {
  const store = storageOrNull(storage);
  if (!store) return emptyNotesLedger();
  try {
    const raw = store.getItem(NOTES_LEDGER_KEY);
    return raw ? normalizeNotesLedger(JSON.parse(raw)) : emptyNotesLedger();
  } catch {
    return emptyNotesLedger();
  }
}

export function saveNotesLedger(ledger, storage) {
  const store = storageOrNull(storage);
  const normalized = normalizeNotesLedger(ledger);
  if (!store) return normalized;
  try {
    const keys = Object.keys(normalized.chapters);
    if (keys.length > MAX_CHAPTERS) {
      const trimmed = {};
      for (const key of keys.slice(-MAX_CHAPTERS)) trimmed[key] = normalized.chapters[key];
      normalized.chapters = trimmed;
    }
    store.setItem(NOTES_LEDGER_KEY, JSON.stringify(normalized));
  } catch {
    // Storage can be full or blocked; the in-memory result is still returned.
  }
  return normalized;
}

function isTree(tree) {
  return Boolean(tree) && typeof tree === 'object' && !Array.isArray(tree) &&
    (typeof tree.id === 'string' || typeof tree.id === 'number');
}

function failure(reason, tree, ledger) {
  return { ok: false, reason, changed: false, tree, ledger };
}

function entryCount(record) {
  return Object.keys(record.entries || {}).length;
}

function nextSequence(entries) {
  let max = 0;
  for (const entry of Object.values(entries || {})) {
    const seq = normalizeOrder(entry?.seq);
    if (seq > max) max = seq;
  }
  return max + 1;
}

function resolveParentId(tree, parentNodeId) {
  if (parentNodeId && findNodeById(tree, parentNodeId)) return parentNodeId;
  return tree.id;
}

function normalizeDirection(direction) {
  return direction === 'below' || direction === 'bottom' || direction === 'down' ? 'down' : 'right';
}

function createChapterNode(tree, parentId, direction, title, notes) {
  const { updatedTree, newNode } = addNodeInDirection(
    tree,
    parentId,
    normalizeDirection(direction),
    title,
  );
  if (!updatedTree || !newNode) return null;
  const finalTree = notes ? updateNodeInTree(updatedTree, newNode.id, { notes }) : updatedTree;
  return { tree: finalTree, nodeId: newNode.id };
}

function chapterRecordFrom(data) {
  return {
    nodeId: null,
    sessionId: data.sessionId,
    sessionTitle: data.sessionTitle || '',
    chapterKey: data.chapterKey,
    chapterTitle: data.chapterTitle,
    chapterOrder: data.chapterOrder,
    renderedNote: undefined,
    userEdited: false,
    entries: {},
  };
}

function success(action, changed, tree, ledger, record, updatedNodeId) {
  return {
    ok: true,
    action,
    chapterKey: record.chapterKey,
    nodeId: record.nodeId,
    entryCount: entryCount(record),
    changed,
    tree,
    ledger,
    updatedNodeId,
  };
}

/**
 * Applies one question-answer delivery to the chapter note.
 *
 * Input tree and ledger are never mutated. Returns the new tree, the new
 * ledger and a small result the page sends back as acknowledgement.
 */
export function applyChapterDelivery({ tree, ledger, payload, direction = 'right' }) {
  const validation = validateDelivery(payload);
  if (!validation.ok) return failure(validation.reason, tree, ledger);
  if (!isTree(tree)) return failure('no-board', tree, ledger);
  const data = validation.value;

  const baseLedger = normalizeNotesLedger(ledger);
  const nextLedger = { version: 1, chapters: { ...baseLedger.chapters } };
  const previousRecord = nextLedger.chapters[data.chapterKey];
  const record = previousRecord
    ? { ...previousRecord, entries: { ...(previousRecord.entries || {}) } }
    : chapterRecordFrom(data);
  record.sessionId = data.sessionId;
  if (data.sessionTitle) record.sessionTitle = data.sessionTitle;
  record.chapterTitle = data.chapterTitle;
  record.chapterOrder = data.chapterOrder;

  const entryHtml = buildChapterEntryHtml(data);
  const answerHash = notesHash(`${data.answer}\u0000${data.answerHtml || ''}`);
  const existingEntry = record.entries[data.questionId];
  const nextEntry = {
    questionId: data.questionId,
    questionNumber: data.questionNumber,
    order: data.order,
    seq: existingEntry ? existingEntry.seq : nextSequence(record.entries),
    renderedEntry: entryHtml,
    answerHash,
  };

  const existingNode = record.nodeId ? findNodeById(tree, record.nodeId) : null;

  // Same question, same answer, and the note still exists: nothing to change.
  if (existingNode && existingEntry &&
      existingEntry.answerHash === answerHash &&
      existingEntry.renderedEntry === entryHtml) {
    nextLedger.chapters[data.chapterKey] = { ...record, nodeId: existingNode.id };
    return {
      ...success('duplicate', false, tree, nextLedger, { ...record, nodeId: existingNode.id }),
      updatedNodeId: undefined,
    };
  }

  if (existingNode) {
    const nodeNotes = String(existingNode.notes ?? '');
    const recordedNote = typeof record.renderedNote === 'string' ? record.renderedNote : '';
    // Once the user edits a chapter note, never rebuild it from scratch: keep
    // their text and only append new questions at the end.
    const edited = Boolean(record.userEdited) ||
      (record.renderedNote !== undefined && nodeNotes !== recordedNote);

    if (edited) {
      if (existingEntry) {
        // Never replace a changed answer inside a note the user edited.
        return failure('note-edited', tree, nextLedger);
      }
      // New question: append without touching the user's existing content.
      const addition = (nodeNotes ? NOTE_SEPARATOR : '') + entryHtml;
      const nextNotes = nodeNotes + addition;
      record.entries[data.questionId] = nextEntry;
      record.renderedNote = nextNotes;
      record.userEdited = true;
      record.nodeId = existingNode.id;
      const nextTree = updateNodeInTree(tree, existingNode.id, { notes: nextNotes });
      nextLedger.chapters[data.chapterKey] = record;
      return success('appended', true, nextTree, nextLedger, record, existingNode.id);
    }

    record.entries[data.questionId] = nextEntry;
    record.userEdited = false;
    const nextNotes = renderChapterNote(record.entries);
    record.renderedNote = nextNotes;
    record.nodeId = existingNode.id;

    let nextTree = updateNodeInTree(tree, existingNode.id, { notes: nextNotes });
    const previousTitle = previousRecord?.chapterTitle;
    if (data.chapterTitle && previousTitle && existingNode.text === previousTitle &&
        previousTitle !== data.chapterTitle) {
      nextTree = updateNodeInTree(nextTree, existingNode.id, { text: data.chapterTitle });
    }
    nextLedger.chapters[data.chapterKey] = record;
    if (nextNotes === nodeNotes && nextTree === tree) {
      return success('duplicate', false, tree, nextLedger, record, undefined);
    }
    const action = existingEntry ? 'updated' : 'appended';
    return success(action, true, nextTree, nextLedger, record, existingNode.id);
  }

  // No chapter note exists yet (first answer of the chapter, or the note or
  // board was removed/reloaded): create one note containing every known entry
  // of this chapter, in order. The ledger keeps earlier entries, so recovery
  // never drops or duplicates an answer.
  record.entries[data.questionId] = nextEntry;
  const nextNotes = renderChapterNote(record.entries);
  const parentId = resolveParentId(tree, data.parentNodeId);
  const created = createChapterNode(tree, parentId, direction, data.chapterTitle, nextNotes);
  if (!created) return failure('error', tree, ledger);
  record.nodeId = created.nodeId;
  record.renderedNote = nextNotes;
  record.userEdited = false;
  nextLedger.chapters[data.chapterKey] = record;
  return success('chapter-created', true, created.tree, nextLedger, record, created.nodeId);
}

/**
 * Ensures the next chapter note exists before its first answer arrives. An
 * existing chapter node is left untouched; a new chapter gets exactly one
 * empty note under the destination parent.
 */
export function applyEnsureChapter({ tree, ledger, payload, direction = 'right' }) {
  const validation = validateEnsureChapter(payload);
  if (!validation.ok) return failure(validation.reason, tree, ledger);
  if (!isTree(tree)) return failure('no-board', tree, ledger);
  const data = validation.value;

  const baseLedger = normalizeNotesLedger(ledger);
  const nextLedger = { version: 1, chapters: { ...baseLedger.chapters } };
  const previousRecord = nextLedger.chapters[data.chapterKey];
  const record = previousRecord
    ? { ...previousRecord, entries: { ...(previousRecord.entries || {}) } }
    : chapterRecordFrom(data);
  record.sessionId = data.sessionId;
  if (data.sessionTitle) record.sessionTitle = data.sessionTitle;
  record.chapterTitle = data.chapterTitle;
  record.chapterOrder = data.chapterOrder;

  const existingNode = record.nodeId ? findNodeById(tree, record.nodeId) : null;
  if (existingNode) {
    record.nodeId = existingNode.id;
    nextLedger.chapters[data.chapterKey] = record;
    return success('duplicate', false, tree, nextLedger, record, undefined);
  }

  const nextNotes = renderChapterNote(record.entries);
  const parentId = resolveParentId(tree, data.parentNodeId);
  const created = createChapterNode(tree, parentId, direction, data.chapterTitle, nextNotes);
  if (!created) return failure('error', tree, ledger);
  record.nodeId = created.nodeId;
  record.renderedNote = nextNotes;
  nextLedger.chapters[data.chapterKey] = record;
  return success('chapter-created', true, created.tree, nextLedger, record, created.nodeId);
}

/** Small public acknowledgement shape sent back through the bridge. */
export function toNotesAck(result) {
  if (!result) return { ok: false, reason: 'error' };
  if (!result.ok) return { ok: false, reason: result.reason || 'error' };
  return {
    ok: true,
    action: result.action,
    chapterKey: result.chapterKey,
    nodeId: result.nodeId,
    entryCount: result.entryCount,
  };
}
