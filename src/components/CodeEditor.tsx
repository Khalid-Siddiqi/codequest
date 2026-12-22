import Editor, { type OnMount } from '@monaco-editor/react';
import { useRef } from 'react';
import { registerFormatters, type monaco } from '../lib/monaco';
import type { Language } from '../lib/types';
import { Spinner } from './ui';

export type EditorInstance = monaco.editor.IStandaloneCodeEditor;

interface Props {
  value: string;
  language: Language;
  onChange?: (value: string) => void;
  readOnly?: boolean;
  /** Changing this resets the editor model (e.g. one per question) while keeping undo history per path. */
  path?: string;
  onMount?: (editor: EditorInstance) => void;
  onSaveShortcut?: () => void;
  onRunShortcut?: () => void;
  fontSize?: number;
  /** Exam room: copy, cut, paste, drag-and-drop and the right-click menu do nothing. */
  noClipboard?: boolean;
}

export default function CodeEditor({ value, language, onChange, readOnly, path, onMount, onSaveShortcut, onRunShortcut, fontSize = 14, noClipboard }: Props) {
  const saveRef = useRef(onSaveShortcut);
  const runRef = useRef(onRunShortcut);
  saveRef.current = onSaveShortcut;
  runRef.current = onRunShortcut;

  const handleMount: OnMount = (editor, m) => {
    registerFormatters();
    editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => saveRef.current?.());
    editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.Enter, () => runRef.current?.());
    if (noClipboard) {
      // Replace the editor's own copy/cut/paste shortcuts with nothing.
      const none = () => {};
      for (const k of [
        m.KeyMod.CtrlCmd | m.KeyCode.KeyC,
        m.KeyMod.CtrlCmd | m.KeyCode.KeyX,
        m.KeyMod.CtrlCmd | m.KeyCode.KeyV,
        m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.KeyV,
        m.KeyMod.CtrlCmd | m.KeyCode.Insert,
        m.KeyMod.Shift | m.KeyCode.Insert,
        m.KeyMod.Shift | m.KeyCode.Delete,
      ])
        editor.addCommand(k, none);
    }
    onMount?.(editor);
  };

  return (
    <Editor
      height="100%"
      theme="vs-dark"
      language={language === 'python' ? 'python' : language === 'c' ? 'c' : 'cpp'}
      path={path}
      value={value}
      onChange={(v) => onChange?.(v ?? '')}
      onMount={handleMount}
      loading={
        <div className="flex items-center gap-2 text-sm text-slate-400">
          <Spinner className="h-4 w-4" /> Loading editor…
        </div>
      }
      options={{
        readOnly,
        // Use the long-established textarea input path (works the same in every lab browser).
        editContext: false,
        fontSize,
        fontFamily: "'JetBrains Mono', 'Cascadia Code', Consolas, 'Courier New', monospace",
        lineNumbers: 'on',
        minimap: { enabled: false },
        automaticLayout: true,
        tabSize: 4,
        insertSpaces: true,
        autoIndent: 'full',
        formatOnPaste: false,
        scrollBeyondLastLine: false,
        renderWhitespace: 'selection',
        bracketPairColorization: { enabled: true },
        // Exam setting: no code completion pop-ups.
        quickSuggestions: false,
        suggestOnTriggerCharacters: false,
        wordBasedSuggestions: 'off',
        parameterHints: { enabled: false },
        contextmenu: !readOnly && !noClipboard,
        dragAndDrop: !noClipboard,
        dropIntoEditor: { enabled: !noClipboard },
        emptySelectionClipboard: !noClipboard,
        padding: { top: 8 },
      }}
    />
  );
}
