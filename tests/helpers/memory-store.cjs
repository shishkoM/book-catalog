'use strict';
// Synchronous updates, structured-clone boundaries and serialized atomic commit
// match the provider store backend contract without pretending to be IndexedDB.
function createMemoryStore(initial = []) {
  const records = new Map(initial.map(record => [record.key, structuredClone(record)]));
  let queue = Promise.resolve(), fail = null, transactionCount = 0, writes = 0;
  const commits = [], reads = [];
  const backend = {
    transact(keys, update, { write = false, expand = null, readValue = null } = {}) {
      const execute = async () => {
        transactionCount++;
        const values = new Map(), pending = [...keys];
        while (pending.length) {
          for (const key of pending.splice(0)) if (!values.has(key)) {
            const value = records.has(key) ? structuredClone(records.get(key)) : null;
            values.set(key, readValue ? readValue(key, value) : value);
            reads.push(key);
          }
          if (expand) for (const key of expand(values)) if (!values.has(key)) pending.push(key);
        }
        const output = update(values) || {};
        if (typeof output.then === 'function') throw new Error('Backend updater must be synchronous');
        const puts = output.puts || [], deletes = output.deletes || [];
        if ((puts.length || deletes.length) && !write) throw new Error('Readonly transaction attempted a write');
        const staged = puts.map(record => structuredClone(record));
        if (fail) { const error = fail({ puts: staged, deletes, transaction: transactionCount }); if (error) throw error; }
        for (const record of staged) records.set(record.key, record);
        for (const key of deletes) records.delete(key);
        writes += staged.length;
        if (staged.length || deletes.length) commits.push({ puts: staged.map(record => record.key), deletes: [...deletes] });
        return output.value;
      };
      const result = queue.then(execute); queue = result.catch(() => {}); return result;
    },
    async keys() { await queue; return [...records.keys()]; },
  };
  return { backend, records, commits, reads, setFailure(callback) { fail = callback; },
    stats: () => ({ transactions: transactionCount, writes, chunkWrites: commits.reduce((sum, commit) => sum + commit.puts.filter(key => key.startsWith('catalogChunk:')).length, 0) }) };
}
module.exports = { createMemoryStore };
