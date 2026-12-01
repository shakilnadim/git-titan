import type { Commit } from './shared';

type Lane = { id: string; color: number };
export type EdgePath = { from: number; to: number; startsAtCommit?: boolean; endsAtCommit?: boolean };
type Edge = EdgePath & { color: number };
export type GraphRow = { lane: number; color: number; incoming: boolean; edges: Edge[]; sourceLinks: EdgePath[] };
export const laneWidth = 17;
export const rowHeight = 38;

export type GraphNode = Pick<Commit, 'id' | 'parents' | 'squashSourceId'>;

export function layoutGraph(commits: GraphNode[], pullSourceId: (id: string) => string | undefined) {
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

  const indices = new Map(commits.map(({ id }, index) => [id, index]));
  const connectedSources = new Map<string, string>();
  for (const [index, commit] of commits.entries()) {
    const sourceId = commit.squashSourceId ?? pullSourceId(commit.id);
    if (!sourceId || commit.parents.includes(sourceId)) continue;
    const sourceIndex = indices.get(sourceId);
    if (sourceIndex === undefined || sourceIndex === index) continue;
    connectedSources.set(commit.id, sourceId);

    const first = Math.min(index, sourceIndex);
    const last = Math.max(index, sourceIndex);
    const targetLane = rows[last].lane;
    rows[first].sourceLinks.push({ from: rows[first].lane, to: targetLane, startsAtCommit: true });
    for (let row = first + 1; row <= last; row++) {
      rows[row].sourceLinks.push({ from: targetLane, to: targetLane, endsAtCommit: row === last });
    }
  }

  return { rows, width: Math.max(56, width * laneWidth + 16), connectedSources };
}
