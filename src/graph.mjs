export function validateConnections(nodes, connections) {
  if (!Array.isArray(connections)) throw new Error('节点连接数据无效。');
  const kinds = new Map(nodes.map(node => [node.id, node.kind || 'video']));
  const next = new Map();
  const previous = new Map();
  for (const edge of connections) {
    if (!edge || !kinds.has(edge.from) || !kinds.has(edge.to)) throw new Error('连接引用了不存在的节点。');
    if (kinds.get(edge.from) !== 'video' || kinds.get(edge.to) !== 'video') throw new Error('只有视频节点可以连接。');
    if (edge.from === edge.to) throw new Error('不能连接节点自身。');
    if (next.has(edge.from) || previous.has(edge.to)) throw new Error('每个视频节点只能有一个输入和一个输出，请先断开已有连接。');
    next.set(edge.from, edge.to);
    previous.set(edge.to, edge.from);
  }
  const visited = new Set();
  const visiting = new Set();
  for (const id of kinds.keys()) {
    let cursor = id;
    while (cursor !== undefined && !visited.has(cursor)) {
      if (visiting.has(cursor)) throw new Error('视频连接不能形成循环。');
      visiting.add(cursor);
      cursor = next.get(cursor);
    }
    for (const item of visiting) visited.add(item);
    visiting.clear();
  }
  return connections.map(({ from, to }) => ({ from, to }));
}

export function videoChains(nodes, connections) {
  const edges = validateConnections(nodes, connections);
  const next = new Map(edges.map(edge => [edge.from, edge.to]));
  const incoming = new Set(edges.map(edge => edge.to));
  return nodes.filter(node => (node.kind || 'video') === 'video' && !incoming.has(node.id)).map(node => {
    const chain = [];
    for (let id = node.id; id !== undefined; id = next.get(id)) chain.push(id);
    return chain;
  });
}
