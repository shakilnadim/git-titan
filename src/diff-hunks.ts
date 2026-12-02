import type { TextDiffHunk } from './shared.js';

export const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseTextHunks(patch: string): { header: string; hunks: TextDiffHunk[] } | undefined {
  if (!patch.endsWith('\n') || /[\0\uFFFD]/.test(patch)) return;
  const lines = patch.slice(0, -1).split('\n');
  const starts: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (index > 0 && line.startsWith('diff --git ')) return;
    if (hunkHeader.test(line)) starts.push(index);
  }
  if (!lines[0]?.startsWith('diff --git ') || !starts.length) return;
  const header = lines.slice(0, starts[0]);
  const regularMode = /100(?:644|755)$/;
  const index = header.find((line) => line.startsWith('index '));
  const modes = header.filter((line) => /^(?:old|new) mode /.test(line));
  const before = header.find((line) => line.startsWith('--- a/') || line.startsWith('--- "a/'));
  const after = header.find((line) => line.startsWith('+++ b/') || line.startsWith('+++ "b/'));
  if (!before || !after || (modes.length
    ? modes.length !== 2 || !modes.every((line) => regularMode.test(line))
    : !index || !regularMode.test(index))) return;

  // Only carry the path headers so applying a hunk preserves any file mode change.
  return {
    header: `${lines[0]}\n${before}\n${after}\n`,
    hunks: starts.map((start, index) => {
      const end = starts[index + 1] ?? lines.length;
      return { start: start + 1, end, header: lines[start], text: `${lines.slice(start, end).join('\n')}\n` };
    }),
  };
}

function linesBeforeHunk(header: string) {
  const [, oldStart, oldLength, newStart, newLength] = hunkHeader.exec(header)!;
  return [Number(oldStart) - Number(oldLength !== '0'), Number(newStart) - Number(newLength !== '0')];
}

export function locateWholeFileHunks(wholeFile: string, changes: string): TextDiffHunk[] {
  const patch = parseTextHunks(changes);
  const expanded = parseTextHunks(wholeFile);
  if (!patch || !expanded || patch.header !== expanded.header) return [];

  const targets = new Map(patch.hunks.map((hunk) => [linesBeforeHunk(hunk.header).join(':'), hunk]));
  const located: TextDiffHunk[] = [];
  for (const hunk of expanded.hunks) {
    let [oldLine, newLine] = linesBeforeHunk(hunk.header);
    const body = hunk.text.slice(hunk.header.length + 1, -1).split('\n');
    for (const [offset, line] of body.entries()) {
      if (line.startsWith('\\')) continue;
      const key = `${oldLine}:${newLine}`;
      const target = targets.get(key);
      if (target) {
        targets.delete(key);
        const length = target.end - target.start;
        // Both views must contain the same lines at this position before the action can be shown.
        if (`${body.slice(offset, offset + length).join('\n')}\n` === target.text.slice(target.header.length + 1)) {
          const start = hunk.start + offset;
          located.push({ ...target, start, end: start + length });
        }
        if (targets.size === 0) return located;
      }
      oldLine += Number(!line.startsWith('+'));
      newLine += Number(!line.startsWith('-'));
    }
  }
  return located;
}

// Swap a hunk's old and new sides so selections can be applied to the hunk's old side.
export function invertHunk(hunk: string) {
  const [header, ...body] = hunk.slice(0, -1).split('\n');
  const range = hunkHeader.exec(header);
  if (!range) throw new Error('Choose a hunk from a local file diff.');
  const lines = body.map((line) => line[0] === '+' ? `-${line.slice(1)}` : line[0] === '-' ? `+${line.slice(1)}` : line);
  return `@@ -${range[3]},${range[4] ?? 1} +${range[1]},${range[2] ?? 1} @@\n${lines.join('\n')}\n`;
}

export function keepSelectedHunkChanges(hunk: string, offsets: number[]) {
  const [header, ...body] = hunk.slice(0, -1).split('\n');
  const range = hunkHeader.exec(header);
  const selected = new Set(offsets);
  if (!range || selected.size === 0 || [...selected].some((offset) =>
    !Number.isInteger(offset) || offset < 1 || !/^[+-]/.test(body[offset - 1] ?? ''))) {
    throw new Error('Choose added or removed lines from this hunk.');
  }

  const newlineMarker = '\\ No newline at end of file';
  const lines: { text: string; noNewline: boolean }[] = [];
  let oldLength = 0;
  let finalOldLine = -1;
  for (const [index, line] of body.entries()) {
    if (line === newlineMarker || (line.startsWith('-') && !selected.has(index + 1))) continue;
    // An unselected addition remains in the file and becomes context for the reverse patch.
    const text = line.startsWith('+') && !selected.has(index + 1) ? ` ${line.slice(1)}` : line;
    if (!text.startsWith('+')) {
      oldLength++;
      finalOldLine = lines.length;
    }
    lines.push({ text, noNewline: body[index + 1] === newlineMarker });
  }

  const newLength = Number(range[4] ?? 1);
  const newStart = Number(range[3]);
  const oldStart = newStart - Number(newLength > 0) + Number(oldLength > 0);
  // A restored line that used to be at EOF needs a separator if other lines now follow it.
  const content = lines.map(({ text, noNewline }, index) =>
    noNewline && (!text.startsWith('-') || index === finalOldLine) ? `${text}\n${newlineMarker}` : text);
  return `@@ -${oldStart},${oldLength} +${newStart},${newLength} @@\n${content.join('\n')}\n`;
}
