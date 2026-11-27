import type { Commit } from './shared';

type Lane = { id: string; color: number };
type Edge = { from: number; to: number; color: number; startsAtCommit?: boolean };
type SourceSegment = { x: number; position: 'start' | 'middle' | 'end' };
export type GraphRow = { lane: number; color: number; incoming: boolean; edges: Edge[]; sourceLinks: SourceSegment[] };
export const laneWidth = 17;
export const rowHeight = 38;

export function layoutGraph(commits: Commit[], pullSourceId: (id: string) => string | undefined) {
  const lanes: (Lane | null)[] = [];
  const rows: GraphRow[] = [];
  let color = 0;
  let width = 1;

  function place(entry: Lane) {
    const free = lanes.indexOf(null);
    const index = free === -1 ? lanes.length : free;
    lanes[index] = entry;
    return index;
  }

  for (const commit of commits) {
    const existing = lanes.findIndex((lane) => lane?.id === commit.id);
    const incoming = existing !== -1;
    const lane = incoming ? existing : place({ id: commit.id, color: color++ });
    const nodeColor = lanes[lane]!.color;
    const edges: Edge[] = lanes.flatMap((entry, index) => entry && index !== lane ? [{ from: index, to: index, color: entry.color }] : []);
    lanes[lane] = null;

    for (const [index, parent] of commit.parents.entries()) {
      let target = lanes.findIndex((entry) => entry?.id === parent);
      if (target === -1) {
        if (index === 0) {
          lanes[lane] = { id: parent, color: nodeColor };
          target = lane;
        } else {
          target = place({ id: parent, color: color++ });
        }
      }
      edges.push({ from: lane, to: target, color: lanes[target]!.color, startsAtCommit: true });
    }

    width = Math.max(width, lane + 1, lanes.length);
    while (lanes.length > 0 && lanes.at(-1) === null) lanes.pop();
    rows.push({ lane, color: nodeColor, incoming, edges, sourceLinks: [] });
  }

  const graphWidth = Math.max(56, width * laneWidth + 16);
  const indices = new Map(commits.map(({ id }, index) => [id, index]));
  const connectedSources = new Map<string, string>();
  const links = commits.flatMap((commit, index) => {
    const sourceId = commit.squashSourceId ?? pullSourceId(commit.id);
    if (!sourceId || commit.parents.includes(sourceId)) return [];
    const sourceIndex = indices.get(sourceId);
    if (sourceIndex === undefined || sourceIndex === index) return [];
    connectedSources.set(commit.id, sourceId);
    return [{ first: Math.min(index, sourceIndex), last: Math.max(index, sourceIndex) }];
  }).sort((a, b) => a.first - b.first || a.last - b.last);

  const laneEnds: number[] = [];
  for (const { first, last } of links) {
    const free = laneEnds.findIndex((end) => end < first);
    const track = free < 0 ? laneEnds.length : free;
    laneEnds[track] = last;
    const x = graphWidth + track * 11;
    for (let index = first; index <= last; index++) {
      rows[index].sourceLinks.push({ x, position: index === first ? 'start' : index === last ? 'end' : 'middle' });
    }
  }

  return { rows, width: graphWidth + laneEnds.length * 11, connectedSources };
}
