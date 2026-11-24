const blank = () => ({ session: null, history: { items: [], first: 1000000000, before: null },
  draft: '', area: '', areaOpen: false, loading: false, paging: false, error: '', atBottom: true,
  scroll: null, request: { state: 'idle' }, lifecycle: 'idle', lastSubmission: null, localRequest: false });

export function createSessionStore() {
  const records = new Map();
  const aliases = new Map();
  const listeners = new Set();
  let selected = null;
  const notify = () => listeners.forEach(listener => listener());
  const resolve = key => aliases.get(key) ?? key;
  const get = key => {
    key = resolve(key);
    if (!records.has(key)) records.set(key, blank());
    return records.get(key);
  };
  const update = (key, patch) => {
    key = resolve(key);
    const current = get(key);
    records.set(key, { ...current, ...(typeof patch === 'function' ? patch(current) : patch) });
    notify();
  };
  return {
    get, update,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    bind(key, id) {
      const record = get(key);
      records.set(id, record);
      // Existing request callbacks retain their original key while the sidebar uses the saved ID.
      aliases.set(key, id);
      records.delete(key);
    },
    select(key) {
      selected = key;
      if (get(key).lifecycle === 'completed_unseen') update(key, { lifecycle: 'idle' });
      notify();
    },
    isSelected: key => resolve(selected) === resolve(key),
    hasActiveRequest: () => [...records.values()].some(record => ['pending', 'queued'].includes(record.request?.state)),
    remove(key) {
      const target = resolve(key);
      records.delete(target);
      for (const [alias, id] of aliases) {
        if (alias === key || id === target) aliases.delete(alias);
      }
      notify();
    },
    complete(key, request) {
      update(key, { request, localRequest: false, lifecycle: request.state === 'failed' ? 'failed'
        : request.state === 'cancelled' ? 'cancelled' : resolve(selected) === resolve(key) ? 'idle' : 'completed_unseen' });
    }
  };
}

export const sessionStore = createSessionStore();
