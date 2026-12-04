/** Shallow field patches keep unchanged histories out of inventory updates. */
function fields(before, after, omit = []) {
  const set = {}, unset = [];
  for (const key of Object.keys(after)) {
    if (!omit.includes(key) && JSON.stringify(before[key]) !== JSON.stringify(after[key])) set[key] = after[key];
  }
  for (const key of Object.keys(before)) {
    if (!omit.includes(key) && !Object.hasOwn(after, key)) unset.push(key);
  }
  return { set, unset };
}

function sessionKey(session) {
  return session?.id || session?.path || "";
}

function uniqueKeyedSessions(list) {
  if (!Array.isArray(list)) return null;
  const map = new Map();
  const order = [];
  for (const item of list) {
    const k = sessionKey(item);
    if (!k || map.has(k)) return null;
    map.set(k, item);
    order.push(k);
  }
  return { map, order };
}

function diffSessions(beforeSessions, afterSessions) {
  const prev = uniqueKeyedSessions(beforeSessions);
  const next = uniqueKeyedSessions(afterSessions);
  if (!prev || !next) return null;
  const upserts = [];
  const removes = [];
  const appendedKeys = [];
  for (const [k, item] of next.map) {
    const oldItem = prev.map.get(k);
    if (!oldItem) {
      upserts.push(item);
      appendedKeys.push(k);
    } else if (JSON.stringify(oldItem) !== JSON.stringify(item)) {
      upserts.push(item);
    }
  }
  const removeSet = new Set();
  for (const k of prev.order) {
    if (!next.map.has(k)) {
      removes.push(k);
      removeSet.add(k);
    }
  }
  const implicitOrder = [
    ...prev.order.filter((k) => !removeSet.has(k)),
    ...appendedKeys,
  ];
  const orderChanged =
    implicitOrder.length !== next.order.length ||
    implicitOrder.some((k, i) => k !== next.order[i]);
  if (!upserts.length && !removes.length && !orderChanged) {
    return { changed: false };
  }
  return {
    changed: true,
    patch: {
      upserts,
      removes,
      ...(orderChanged ? { order: next.order } : {}),
    },
  };
}

function applySessionChanges(beforeSessions, sessionChanges) {
  const map = new Map();
  for (const item of beforeSessions || []) {
    const k = sessionKey(item);
    if (k) map.set(k, item);
  }
  for (const k of sessionChanges.removes || []) {
    map.delete(k);
  }
  for (const item of sessionChanges.upserts || []) {
    const k = sessionKey(item);
    if (k) map.set(k, item);
  }
  if (Array.isArray(sessionChanges.order)) {
    const ordered = [];
    const seen = new Set();
    for (const k of sessionChanges.order) {
      const item = map.get(k);
      if (item !== undefined) {
        ordered.push(item);
        seen.add(k);
      }
    }
    for (const [k, item] of map) {
      if (!seen.has(k)) ordered.push(item);
    }
    return ordered;
  }
  return [...map.values()];
}

export function overviewDelta(before, after) {
  const patch = fields(before, after, ["hosts"]);
  const previous = new Map((before.hosts || []).map(host => [host.alias, host]));
  const changes = [];
  for (const host of after.hosts || []) {
    const old = previous.get(host.alias);
    const sessionDiff = old ? diffSessions(old.sessions, host.sessions) : null;
    const value = sessionDiff
      ? fields(old, host, ["sessions"])
      : fields(old || {}, host);
    const hasSessionChanges = Boolean(sessionDiff?.changed);
    if (!old || Object.keys(value.set).length || value.unset.length || hasSessionChanges) {
      changes.push({
        alias: host.alias,
        replace: !old,
        ...value,
        ...(hasSessionChanges ? { sessionChanges: sessionDiff.patch } : {}),
      });
    }
  }
  const order = (after.hosts || []).map(host => host.alias);
  const orderChanged = JSON.stringify(order) !== JSON.stringify((before.hosts || []).map(host => host.alias));
  if (changes.length || orderChanged) patch.hosts = { changes, ...(orderChanged ? { order } : {}) };
  return Object.keys(patch.set).length || patch.unset.length || patch.hosts ? patch : null;
}
function applyFields(before, patch) {
  const result = { ...before, ...patch.set };
  for (const key of patch.unset) delete result[key];
  if (patch.sessionChanges) {
    result.sessions = applySessionChanges(before?.sessions, patch.sessionChanges);
  }
  return result;
}
export function applyOverviewDelta(before, patch) {
  const next = applyFields(before, patch);
  if (patch.hosts) {
    const hosts = new Map((before.hosts || []).map(host => [host.alias, host]));
    for (const change of patch.hosts.changes)
      hosts.set(change.alias, applyFields(change.replace ? {} : hosts.get(change.alias), change));
    next.hosts = (patch.hosts.order || [...hosts.keys()]).map(alias => hosts.get(alias));
  }
  return next;
}
