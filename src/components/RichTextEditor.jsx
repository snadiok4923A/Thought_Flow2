import React, { useEffect, useRef } from 'react';
import { Bold, Italic, List, ZoomIn, ZoomOut, ChevronLeft, ChevronRight } from 'lucide-react';
import { hasTextContent } from '../utils/treeUtils';
import { noteWheelZoomDirection, stepNoteZoom } from '../utils/readMode';
const RichTextEditor = ({ initialContent, onChange, forceSyncKey = 0, noteZoom = 1, onZoomChange, zoomShortcutsEnabled = false, readNavigation = null, onNavigateReadNote }) => {
  const panelRef = useRef(null);
  const editorRef = useRef(null);
  const lastForceSyncKeyRef = useRef(forceSyncKey);
  useEffect(() => {
    if (!zoomShortcutsEnabled || !onZoomChange) return;
    const panel = panelRef.current;
    if (!panel) return;
    let lastStep = -Infinity;
    const onWheel = event => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const direction = noteWheelZoomDirection(event);
      if (direction === null) return;
      // Native non-passive handler suppresses browser zoom only inside Notes.
      event.preventDefault();
      event.stopPropagation();
      const now = performance.now();
      // A mouse notch responds immediately; high-frequency trackpad events
      // cannot race through the complete zoom range in a single gesture.
      if (now - lastStep < 75) return;
      lastStep = now;
      onZoomChange(previous => stepNoteZoom(previous, direction));
    };
    panel.addEventListener('wheel', onWheel, { passive: false });
    return () => panel.removeEventListener('wheel', onWheel);
  }, [zoomShortcutsEnabled, onZoomChange]);

  useEffect(() => {
    if (editorRef.current) {
      editorRef.current.innerHTML = initialContent || '';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []); // Only set initial content once on mount (component remounts when active node changes)

  // Sync external changes (e.g. from Undo/Redo) when the editor is not actively being edited
  useEffect(() => {
    // External note updates can force a sync while the editor is focused;
    // ordinary prop changes must not overwrite active typing.
    const force = forceSyncKey !== lastForceSyncKeyRef.current;
    if (editorRef.current && (force || document.activeElement !== editorRef.current)) {
      if (editorRef.current.innerHTML !== (initialContent || '')) {
        editorRef.current.innerHTML = initialContent || '';
      }
    }
    lastForceSyncKeyRef.current = forceSyncKey;
  }, [initialContent, forceSyncKey]);

  const execCmd = (cmd) => {
    document.execCommand(cmd, false, null);
    if (editorRef.current) {
      editorRef.current.focus();
      const html = editorRef.current.innerHTML;
      onChange(hasTextContent(html) ? html : '');
    }
  };

  const handleInput = (e) => {
    const html = e.currentTarget.innerHTML;
    onChange(hasTextContent(html) ? html : '');
  };

  const handleZoomIn = () => {
    onZoomChange?.(previous => stepNoteZoom(previous, 1));
  };

  const handleZoomOut = () => {
    onZoomChange?.(previous => stepNoteZoom(previous, -1));
  };

  const handleZoomReset = () => {
    onZoomChange?.(1);
  };

  return (
    <div ref={panelRef} className="flex flex-col h-full border border-zinc-800 rounded-xl overflow-hidden bg-zinc-900/50">
      {/* Top Toolbar */}
      <div className="flex shrink-0 items-center justify-between gap-1 p-2 border-b border-zinc-800 bg-zinc-900">
        <div className="flex items-center gap-1">
          <button 
            type="button"
            onMouseDown={(e) => { e.preventDefault(); execCmd('bold'); }} 
            className="p-1.5 hover:bg-zinc-800 rounded text-zinc-400 hover:text-white transition-colors cursor-pointer" 
            title="Bold"
          >
            <Bold size={16}/>
          </button>
          <button 
            type="button"
            onMouseDown={(e) => { e.preventDefault(); execCmd('italic'); }} 
            className="p-1.5 hover:bg-zinc-800 rounded text-zinc-400 hover:text-white transition-colors cursor-pointer" 
            title="Italic"
          >
            <Italic size={16}/>
          </button>
          <div className="w-px h-4 bg-zinc-700 mx-1"></div>
          <button 
            type="button"
            onMouseDown={(e) => { e.preventDefault(); execCmd('insertUnorderedList'); }} 
            className="p-1.5 hover:bg-zinc-800 rounded text-zinc-400 hover:text-white transition-colors cursor-pointer" 
            title="Bullet List"
          >
            <List size={16}/>
          </button>

        </div>

        {/* Read Mode navigation uses the existing toolbar's free center space. */}
        {readNavigation && (
          <nav aria-label="Read Mode note navigation" className="flex min-w-0 shrink-0 items-center gap-0.5 rounded-lg border border-zinc-800 bg-zinc-950/60 p-0.5">
            <button type="button" disabled={!readNavigation.previous}
              onClick={() => onNavigateReadNote?.('previous')}
              aria-label="Previous note" aria-keyshortcuts="ArrowLeft"
              title={readNavigation.previous ? `Previous: ${readNavigation.previous.text || 'Untitled'} (Left Arrow)` : 'First note'}
              className="p-1 text-zinc-400 hover:text-purple-300 hover:bg-zinc-800 rounded disabled:opacity-30 disabled:cursor-not-allowed">
              <ChevronLeft size={15} />
            </button>
            <span aria-live="polite" className="px-1 text-[10px] tabular-nums font-mono text-zinc-400 whitespace-nowrap">{readNavigation.index + 1}/{readNavigation.total}</span>
            <button type="button" disabled={!readNavigation.next}
              onClick={() => onNavigateReadNote?.('next')}
              aria-label="Next note" aria-keyshortcuts="ArrowRight"
              title={readNavigation.next ? `Next: ${readNavigation.next.text || 'Untitled'} (Right Arrow)` : 'Last note'}
              className="p-1 text-zinc-400 hover:text-purple-300 hover:bg-zinc-800 rounded disabled:opacity-30 disabled:cursor-not-allowed">
              <ChevronRight size={15} />
            </button>
          </nav>
        )}

        {/* Right Side: Zoom Controls */}
        <div className="flex items-center space-x-1 bg-zinc-950/80 border border-zinc-800 rounded-lg p-0.5 shadow-sm">
          <button
            type="button"
            onClick={handleZoomOut}
            className="p-1 text-zinc-400 hover:text-white rounded hover:bg-zinc-800 transition-colors cursor-pointer"
            title="Zoom Out Notes (Ctrl + scroll down)"
          >
            <ZoomOut size={14} />
          </button>
          <button
            type="button"
            onClick={handleZoomReset}
            className="px-1.5 text-[10px] text-zinc-300 font-mono hover:text-purple-300 cursor-pointer"
            title="Reset Zoom (100%)"
          >
            {Math.round(noteZoom * 100)}%
          </button>
          <button
            type="button"
            onClick={handleZoomIn}
            className="p-1 text-zinc-400 hover:text-white rounded hover:bg-zinc-800 transition-colors cursor-pointer"
            title="Zoom In Notes (Ctrl + scroll up)"
          >
            <ZoomIn size={14} />
          </button>
        </div>
      </div>



      {/* Editor Content Area */}
      <div 
        ref={editorRef}
        contentEditable
        suppressContentEditableWarning={true}
        data-placeholder="Write your detailed thoughts and explanations here..."
        style={{
          fontSize: `${Math.round(14 * noteZoom)}px`,
          lineHeight: 1.7
        }}
        className="rich-text-content flex-grow p-4 outline-none text-zinc-200 overflow-y-auto leading-relaxed"
        onInput={handleInput}
        onBlur={handleInput}
      />
    </div>
  );
};

// Node Photos Manager Component


export default RichTextEditor;
