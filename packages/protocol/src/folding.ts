/**
 * 折叠降噪。
 *
 * 实测结论（开发手册 9.5）：不能按「连续重复调用」折叠，只省 1%。
 * 正确策略：按 `(symbol, parentSymbol)` 分组。同一父节点下的同名调用
 * 合并成一个节点并标记 ×N，子节点递归合并。
 *
 * 例：GameServiceImpl#toItem × 20，每个内部 applyDiscount × 2
 *  -> toItem ×20 -> applyDiscount ×40（2 个节点，而不是 60 个）
 */

export interface FoldableNode {
  /** 首次出现的 spanId，用于稳定 key 与跳转 */
  id: string;
  /** 'call' | 'db' | 'http' | 'entry' | 'user.op' */
  type: string;
  /** 折叠分组键；不接受折叠的节点用唯一 id 代替 */
  foldKey?: string;
  foldable?: boolean;
  /** 同层排序键（同探针用 seq，跨探针用接收时间） */
  order: number;
  durUs?: number;
  error?: string | null;
  meta?: Record<string, unknown>;
  children: FoldableNode[];
}

export interface FoldedNode {
  id: string;
  type: string;
  foldKey: string;
  /** 出现次数 */
  count: number;
  order: number;
  /** 代表节点的耗时（单次） */
  durUs: number;
  /** 所有出现次数耗时之和 */
  durUsTotal: number;
  /** 单次最大耗时 */
  durUsMax: number;
  errorCount: number;
  meta: Record<string, unknown>;
  /** 最多保留 20 个出现过的 spanId，便于回溯 */
  ids: string[];
  children: FoldedNode[];
}

interface Group {
  rep: FoldableNode;
  order: number;
  count: number;
  durTotal: number;
  durMax: number;
  errors: number;
  ids: string[];
  rawChildren: FoldableNode[];
}

function foldSiblings(list: FoldableNode[]): FoldedNode[] {
  const sorted = [...list].sort((a, b) => a.order - b.order);
  const groups = new Map<string, Group>();
  const keyOrder: string[] = [];

  for (const node of sorted) {
    const key =
      node.foldable === false || !node.foldKey
        ? `id:${node.type}:${node.id}`
        : node.foldKey;

    let group = groups.get(key);
    if (!group) {
      group = {
        rep: node,
        order: node.order,
        count: 0,
        durTotal: 0,
        durMax: 0,
        errors: 0,
        ids: [],
        rawChildren: []
      };
      groups.set(key, group);
      keyOrder.push(key);
    }

    group.count += 1;
    group.durTotal += node.durUs || 0;
    group.durMax = Math.max(group.durMax, node.durUs || 0);
    if (node.error) group.errors += 1;
    if (group.ids.length < 20) group.ids.push(node.id);
    group.rawChildren.push(...node.children);
  }

  return keyOrder.map((key) => {
    const group = groups.get(key)!;
    return {
      id: group.rep.id,
      type: group.rep.type,
      foldKey: key,
      count: group.count,
      order: group.order,
      durUs: group.rep.durUs || 0,
      durUsTotal: group.durTotal,
      durUsMax: group.durMax,
      errorCount: group.errors,
      meta: group.rep.meta || {},
      ids: group.ids,
      children: foldSiblings(group.rawChildren)
    };
  });
}

export function foldForest(roots: FoldableNode[]): FoldedNode[] {
  return foldSiblings(roots);
}

export interface FoldStats {
  rawNodes: number;
  foldedNodes: number;
  reduction: number;
}

export function foldStats(roots: FoldedNode[]): FoldStats {
  let folded = 0;
  let raw = 0;
  const walk = (nodes: FoldedNode[]): void => {
    for (const node of nodes) {
      folded += 1;
      raw += node.count;
      walk(node.children);
    }
  };
  walk(roots);
  return {
    rawNodes: raw,
    foldedNodes: folded,
    reduction: raw > 0 ? 1 - folded / raw : 0
  };
}
