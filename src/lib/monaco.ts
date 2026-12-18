// Monaco is bundled with the app (no CDN), so the exam works on restricted
// lab networks. This module is only imported by lazily-loaded code pages.
import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import { formatCLike } from './format';
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker';

self.MonacoEnvironment = {
  getWorker: () => new EditorWorker(),
};

loader.config({ monaco });

let registered = false;
export function registerFormatters() {
  if (registered) return;
  registered = true;
  for (const lang of ['c', 'cpp']) {
    monaco.languages.registerDocumentFormattingEditProvider(lang, {
      provideDocumentFormattingEdits(model, options) {
        const indent = options.insertSpaces ? ' '.repeat(options.tabSize) : '\t';
        return [{ range: model.getFullModelRange(), text: formatCLike(model.getValue(), indent) }];
      },
    });
  }
}

export { monaco };
