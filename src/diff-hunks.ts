export const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseTextHunks(patch: string) {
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
      return { start, end, text: `${lines.slice(start, end).join('\n')}\n` };
    }),
  };
}
