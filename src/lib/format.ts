// ---------------------------------------------------------------------------
// Basic C/C++ formatter: re-indents lines by brace depth.
// It does not reflow code, so it can never change program meaning.
// ---------------------------------------------------------------------------
export function formatCLike(source: string, indent = '    '): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let depth = 0;
  let inBlockComment = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (line === '') {
      out.push('');
      continue;
    }

    // Preprocessor directives stay at column 0.
    if (!inBlockComment && line.startsWith('#')) {
      out.push(line);
      continue;
    }

    // Scan the line for braces outside strings/comments.
    let opens = 0;
    let leadingCloses = 0;
    let trailingCloses = 0;
    let seenCode = false;
    const startsInComment = inBlockComment;
    let inStr: string | null = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      const n = line[i + 1];
      if (inBlockComment) {
        if (c === '*' && n === '/') {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (inStr) {
        if (c === '\\') i++;
        else if (c === inStr) inStr = null;
        continue;
      }
      if (c === '/' && n === '/') break;
      if (c === '/' && n === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
      if (c === '"' || c === "'") {
        inStr = c;
        seenCode = true;
        continue;
      }
      if (c === '{') {
        opens++;
        seenCode = true;
      } else if (c === '}') {
        if (opens > 0) opens--;
        else if (!seenCode) leadingCloses++;
        else trailingCloses++;
      } else if (!/\s/.test(c)) {
        seenCode = true;
      }
    }

    let level = Math.max(0, depth - leadingCloses);
    // C++ access specifiers sit one level out (public:, private:, protected:).
    if (/^(public|private|protected)\s*:/.test(line)) {
      level = Math.max(0, level - 1);
    }
    const continuation = startsInComment && line.startsWith('*') ? ' ' : '';
    out.push(indent.repeat(level) + continuation + line);
    depth = Math.max(0, depth - leadingCloses + opens - trailingCloses);
  }
  return out.join('\n');
}
