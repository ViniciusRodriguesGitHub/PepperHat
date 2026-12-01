/* Legacy-document collaboration: merge only fields changed by this session. */
(function (root) {
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  // Firestore sorts map fields. Field order must not turn the same data into a conflict.
  const canonical = value => JSON.stringify(value, (_, item) => object(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  const equal = (a, b) => a === b || canonical(a) === canonical(b);
  function conflict(path) {
    const error = new Error('Não foi possível combinar alterações em ' + path + '. As alterações pendentes continuam nesta sessão.');
    error.code = 'conflict';
    throw error;
  }
  function merge(base, desired, remote, path = 'quadro') {
    if (equal(base, desired)) return remote;
    if (equal(base, remote) || equal(desired, remote)) return desired;
    // Timestamps describe edits; they must not conflict when two other fields merge.
    if (path.endsWith('/lastUpdated')) return desired > remote ? desired : remote;
    if (Array.isArray(base) && Array.isArray(desired) && Array.isArray(remote) &&
        [...base, ...desired, ...remote].every(item => object(item) && typeof item.id === 'string')) {
      const b = new Map(base.map(item => [item.id, item]));
      const d = new Map(desired.map(item => [item.id, item]));
      const r = new Map(remote.map(item => [item.id, item]));
      const result = [];
      for (const id of new Set([...r.keys(), ...d.keys(), ...b.keys()])) {
        const item = merge(b.get(id), d.get(id), r.get(id), path + '/' + id);
        if (item !== undefined) result.push(item);
      }
      return result;
    }
    if (object(base) && object(desired) && object(remote)) {
      const result = {};
      for (const key of new Set([...Object.keys(remote), ...Object.keys(desired), ...Object.keys(base)])) {
        const value = merge(base[key], desired[key], remote[key], path + '/' + key);
        if (value !== undefined) result[key] = value;
      }
      return result;
    }
    return conflict(path);
  }
  function apply(remote, changes) {
    const result = { ...remote };
    for (const { base, desired } of changes) {
      for (const key of Object.keys(desired)) result[key] = merge(base[key], desired[key], result[key], key);
    }
    const removed = Object.keys(remote.board?.columns || {}).filter(id => !result.board?.columns?.[id]);
    if ((result.clients || []).some(card => removed.includes(card.columnId))) conflict('coluna com novos cartões');
    return result;
  }
  class SaveQueue {
    constructor({ persist, onState = () => {}, onSaved = () => {}, delay = 400 }) {
      Object.assign(this, { persist, onState, onSaved, delay });
      this.items = [];
      this.running = false;
      this.error = null;
    }
    enqueue(change) {
      this.items.push(change);
      this.onState(this.error ? 'error' : 'pending', this.error);
      clearTimeout(this.timer);
      if (!this.error) this.timer = setTimeout(() => this.flush(), this.delay);
    }
    async flush() {
      clearTimeout(this.timer);
      if (this.running || !this.items.length) return;
      this.running = true;
      this.error = null;
      try {
        while (this.items.length) {
          const batch = this.items.slice();
          this.onState('saving');
          const saved = await this.persist(batch);
          this.items.splice(0, batch.length);
          if (!this.items.length) this.onSaved(saved);
        }
        this.onState('saved');
      } catch (error) {
        this.error = error;
        this.onState('error', error);
      } finally {
        this.running = false;
      }
    }
    discard() { clearTimeout(this.timer); this.items = []; this.error = null; }
  }
  root.KanbanSync = { merge, apply, SaveQueue };
  if (typeof module !== 'undefined') module.exports = root.KanbanSync;
})(typeof window === 'undefined' ? globalThis : window);
