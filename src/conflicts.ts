export type ConflictBlock = { start: number; end: number; line: number; current: string; incoming: string };

export function scanConflictBlocks(text: string, markerSize: number) {
  const marker = new RegExp(`^([<|=>])\\1{${markerSize - 1}}(?= |\\r?\\n?$)`);
  const open: { start: number; content: number; line: number; base?: number; separator?: { start: number; end: number } }[] = [];
  const blocks: ConflictBlock[] = [];
  let hasMarkers = false;
  let offset = 0;

  for (const [index, line] of text.split(/(?<=\n)/).entries()) {
    const start = offset;
    
    offset += line.length;
    const kind = marker.exec(line)?.[1];
    if (kind === '<') {
      hasMarkers = true;
      open.push({ start, content: offset, line: index + 1 });
    } else if (kind === '>') {
      hasMarkers = true;
      const block = open.pop();
      if (!open.length && block?.separator !== undefined) {
        blocks.push({ start: block.start, end: offset, line: block.line,
          current: text.slice(block.content, block.base ?? block.separator.start), incoming: text.slice(block.separator.end, start) });
      }
    } else {
      const block = open.at(-1);
      if (!block || block.separator !== undefined) continue;
      if (kind === '|' && block.base === undefined) block.base = start;
      if (kind === '=' && line.trimEnd().length === markerSize) block.separator = { start, end: offset };
    }
  }
  return { blocks, hasMarkers };
}
