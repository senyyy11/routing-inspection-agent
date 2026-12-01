export async function migrateSemanticVectors(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS inspection_semantic_vectors (
      corpus text NOT NULL,
      ref_id text NOT NULL,
      content_hash text NOT NULL,
      model text NOT NULL,
      dims integer NOT NULL,
      vector real[] NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (corpus, ref_id, model)
    );
    CREATE INDEX IF NOT EXISTS inspection_semantic_vectors_corpus_model
      ON inspection_semantic_vectors(corpus, model);
  `);
}

function parseVector(raw) {
  if (raw instanceof Float32Array) return raw;
  if (Array.isArray(raw)) return Float32Array.from(raw, Number);
  if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/^\{|\}$/g, '');
    if (!trimmed) return new Float32Array(0);
    return Float32Array.from(trimmed.split(','), Number);
  }
  return new Float32Array(0);
}

export function createPgVectorStore(pool) {
  return {
    async loadCorpus(corpus, model) {
      const { rows } = await pool.query(
        `SELECT corpus, ref_id, content_hash, model, dims, vector, updated_at
         FROM inspection_semantic_vectors
         WHERE corpus = $1 AND model = $2`,
        [corpus, model]
      );
      return rows.map(row => ({
        corpus: row.corpus,
        refId: row.ref_id,
        contentHash: row.content_hash,
        model: row.model,
        dims: Number(row.dims),
        vector: parseVector(row.vector),
        updatedAt: row.updated_at
      }));
    },

    async upsertVectors(rows) {
      if (!Array.isArray(rows) || rows.length === 0) return 0;
      let count = 0;
      for (const row of rows) {
        const refId = row.refId ?? row.ref_id;
        const contentHash = row.contentHash ?? row.content_hash;
        const vectorArray = Array.from(row.vector ?? [], Number);
        const dims = Number(row.dims ?? vectorArray.length);
        await pool.query(
          `INSERT INTO inspection_semantic_vectors (corpus, ref_id, content_hash, model, dims, vector, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6::real[], now())
           ON CONFLICT (corpus, ref_id, model)
           DO UPDATE SET
             content_hash = EXCLUDED.content_hash,
             dims = EXCLUDED.dims,
             vector = EXCLUDED.vector,
             updated_at = now()`,
          [row.corpus, refId, contentHash, row.model, dims, vectorArray]
        );
        count++;
      }
      return count;
    },

    async deleteStale(corpus, model, activeRefIds) {
      if (!Array.isArray(activeRefIds) || activeRefIds.length === 0) {
        const res = await pool.query(
          'DELETE FROM inspection_semantic_vectors WHERE corpus = $1 AND model = $2',
          [corpus, model]
        );
        return res.rowCount ?? 0;
      }
      const res = await pool.query(
        `DELETE FROM inspection_semantic_vectors
         WHERE corpus = $1 AND model = $2 AND NOT (ref_id = ANY($3::text[]))`,
        [corpus, model, activeRefIds]
      );
      return res.rowCount ?? 0;
    }
  };
}
