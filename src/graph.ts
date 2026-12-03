import type { Commit } from './shared';

type Lane = { id: string; color: number; chains: number[] };
export type EdgePath = { from: number; to: number; startsAtCommit?: boolean; endsAtCommit?: boolean };
// chains lists every first-parent chain (by color) whose history the segment is part of.
type Edge = EdgePath & { color: number; chains: number[] };
export type GraphRow = { lane: number; color: number; chains: number[]; incoming: boolean; edges: Edge[]; sourceLinks: EdgePath[] };
export const laneWidth = 17;
export const rowHeight = 38;

// Each color is one first-parent chain: tip is its newest commit, mergedBy the merge commit that brought it in, if any.
export type GraphChain = { tip: string; mergedBy?: string };

export type GraphNode = Pick<Commit, 'id' | 'parents' | 'squashSourceId'>;

export function layoutGraph(commits: GraphNode[], pullSourceId: (id: string) => string | undefined) {
  const lanes: (Lane | null)[] = [];
  const rows: GraphRow[] = [];
  const chains: GraphChain[] = [];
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
    if (!incoming) chains[color] = { tip: commit.id };
    const lane = incoming ? existing : place({ id: commit.id, color, chains: [color++] });
    const nodeColor = lanes[lane]!.color;
    const nodeChains = lanes[lane]!.chains;
    const edges: Edge[] = lanes.flatMap((entry, index) => entry && index !== lane ? [{ from: index, to: index, color: entry.color, chains: entry.chains }] : []);
    lanes[lane] = null;

    for (const [index, parent] of commit.parents.entries()) {
      let target = lanes.findIndex((entry) => entry?.id === parent);
      if (target === -1) {
        if (index === 0) {
          lanes[lane] = { id: parent, color: nodeColor, chains: nodeChains };
          target = lane;
        } else {
          chains[color] = { tip: parent, mergedBy: commit.id };
          target = place({ id: parent, color, chains: [color++] });
        }
      } else if (index === 0) {
        // This branch forks from history another lane already carries: that lane now carries it too.
        const entry = lanes[target]!;
        lanes[target] = { ...entry, chains: [...new Set([...entry.chains, ...nodeChains])] };
      }
      edges.push({ from: lane, to: target, color: lanes[target]!.color, chains: index === 0 ? nodeChains : lanes[target]!.chains, startsAtCommit: true });
    }

    width = Math.max(width, lane + 1, lanes.length);
    while (lanes.length > 0 && lanes.at(-1) === null) lanes.pop();
    rows.push({ lane, color: nodeColor, chains: nodeChains, incoming, edges, sourceLinks: [] });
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

  return { rows, chains, width: Math.max(56, width * laneWidth + 16), connectedSources };
}
