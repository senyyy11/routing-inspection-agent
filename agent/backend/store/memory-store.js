export async function migrateMemoryTables(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS inspection_chat_memory (
      chat_id text PRIMARY KEY REFERENCES inspection_chats(id),
      summary text NOT NULL DEFAULT '',
      summarized_up_to_msg_id bigint NOT NULL DEFAULT 0,
      version integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS inspection_task_memories (
      task_id text PRIMARY KEY REFERENCES inspection_tasks(id),
      chat_id text NOT NULL REFERENCES inspection_chats(id),
      memory jsonb NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS inspection_task_memories_chat
      ON inspection_task_memories(chat_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS inspection_memory_chunks (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      chat_id text NOT NULL REFERENCES inspection_chats(id),
      source text NOT NULL,
      source_msg_id bigint,
      text text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS inspection_memory_chunks_chat
      ON inspection_memory_chunks(chat_id, id);
  `);
}

function toWatermark(value) {
  if (value === undefined || value === null || value === '') return 0;
  const num = Number(value);
  return Number.isSafeInteger(num) && num >= 0 ? num : String(value);
}

export function createMemoryStore(pool) {
  return {
    async getChatMemory(chatId) {
      const { rows: [row] } = await pool.query(
        `SELECT chat_id, summary, summarized_up_to_msg_id, version, updated_at
         FROM inspection_chat_memory
         WHERE chat_id = $1`,
        [chatId]
      );
      if (!row) {
        return {
          chatId,
          summary: '',
          summarizedUpToMsgId: 0,
          version: 0,
          updatedAt: null,
          exists: false
        };
      }
      return {
        chatId: row.chat_id,
        summary: row.summary ?? '',
        summarizedUpToMsgId: toWatermark(row.summarized_up_to_msg_id),
        version: Number(row.version ?? 0),
        updatedAt: row.updated_at ?? null,
        exists: true
      };
    },

    async updateChatMemoryOptimistic(chatId, { summary, summarizedUpToMsgId, expectedVersion }) {
      const nextSummary = String(summary ?? '');
      const watermark = summarizedUpToMsgId ?? 0;
      const expected = Number(expectedVersion ?? 0);

      if (expected === 0) {
        const inserted = await pool.query(
          `INSERT INTO inspection_chat_memory (chat_id, summary, summarized_up_to_msg_id, version, updated_at)
           VALUES ($1, $2, $3::bigint, 1, now())
           ON CONFLICT (chat_id) DO NOTHING
           RETURNING version`,
          [chatId, nextSummary, watermark]
        );
        if ((inserted.rowCount ?? inserted.rows?.length ?? 0) > 0) return true;
      }

      const updated = await pool.query(
        `UPDATE inspection_chat_memory
         SET summary = $2,
             summarized_up_to_msg_id = GREATEST(summarized_up_to_msg_id, $3::bigint),
             version = version + 1,
             updated_at = now()
         WHERE chat_id = $1 AND version = $4
         RETURNING version`,
        [chatId, nextSummary, watermark, expected]
      );
      return (updated.rowCount ?? updated.rows?.length ?? 0) > 0;
    },

    async getTaskMemory(taskId) {
      const { rows: [row] } = await pool.query(
        `SELECT task_id, chat_id, memory, updated_at
         FROM inspection_task_memories
         WHERE task_id = $1`,
        [taskId]
      );
      if (!row) return null;
      return {
        taskId: row.task_id,
        chatId: row.chat_id,
        memory: row.memory,
        updatedAt: row.updated_at ?? null
      };
    },

    async listTaskMemories(chatId, { taskIds, limit = 20 } = {}) {
      const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 20;
      let result;
      if (Array.isArray(taskIds) && taskIds.length > 0) {
        result = await pool.query(
          `SELECT task_id, chat_id, memory, updated_at
           FROM inspection_task_memories
           WHERE chat_id = $1 AND task_id = ANY($2::text[])
           ORDER BY updated_at DESC
           LIMIT $3`,
          [chatId, taskIds.map(String), safeLimit]
        );
      } else {
        result = await pool.query(
          `SELECT task_id, chat_id, memory, updated_at
           FROM inspection_task_memories
           WHERE chat_id = $1
           ORDER BY updated_at DESC
           LIMIT $2`,
          [chatId, safeLimit]
        );
      }
      return (result.rows ?? []).map(row => ({
        taskId: row.task_id,
        chatId: row.chat_id,
        memory: row.memory,
        updatedAt: row.updated_at ?? null
      }));
    },

    async upsertTaskMemory(taskId, chatId, memory) {
      const { rows: [row] } = await pool.query(
        `INSERT INTO inspection_task_memories (task_id, chat_id, memory, updated_at)
         VALUES ($1, $2, $3::jsonb, now())
         ON CONFLICT (task_id)
         DO UPDATE SET memory = EXCLUDED.memory, updated_at = now()
         RETURNING task_id, chat_id, memory, updated_at`,
        [taskId, chatId, memory]
      );
      return row
        ? { taskId: row.task_id, chatId: row.chat_id, memory: row.memory, updatedAt: row.updated_at ?? null }
        : { taskId, chatId, memory, updatedAt: null };
    },

    async appendMemoryChunk(chatId, { source = 'turn', sourceMsgId = null, text } = {}) {
      const cleaned = String(text ?? '').trim();
      if (!cleaned) return null;
      const { rows: [row] } = await pool.query(
        `INSERT INTO inspection_memory_chunks (chat_id, source, source_msg_id, text)
         VALUES ($1, $2, $3::bigint, $4)
         RETURNING id, chat_id, source, source_msg_id, text, created_at`,
        [chatId, source, sourceMsgId ?? null, cleaned]
      );
      if (!row) return null;
      return {
        id: row.id,
        chatId: row.chat_id,
        source: row.source,
        sourceMsgId: row.source_msg_id ?? null,
        text: row.text,
        createdAt: row.created_at ?? null
      };
    },

    async listMemoryChunks(chatId, { beforeMsgId = null, limit = 200 } = {}) {
      const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
      const { rows } = await pool.query(
        `SELECT id, chat_id, source, source_msg_id, text, created_at
         FROM inspection_memory_chunks
         WHERE chat_id = $1
           AND ($2::bigint IS NULL OR source_msg_id IS NULL OR source_msg_id < $2::bigint)
         ORDER BY id DESC
         LIMIT $3`,
        [chatId, beforeMsgId ?? null, safeLimit]
      );
      return rows.slice().reverse().map(row => ({
        id: row.id,
        chatId: row.chat_id,
        source: row.source,
        sourceMsgId: row.source_msg_id ?? null,
        text: row.text,
        createdAt: row.created_at ?? null
      }));
    },

    async listMessagesAfter(chatId, afterMsgId = 0, limit = 200) {
      const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? limit : 200;
      const { rows } = await pool.query(
        `SELECT id, role, body, created_at
         FROM inspection_chat_messages
         WHERE chat_id = $1 AND id > $2::bigint
         ORDER BY id ASC
         LIMIT $3`,
        [chatId, afterMsgId ?? 0, safeLimit]
      );
      return rows.map(row => ({
        ...(row.body ?? {}),
        id: row.id,
        role: row.role,
        text: row.body?.text ?? '',
        createdAt: row.created_at ?? null
      }));
    },

    async getMessageById(chatId, msgId) {
      if (msgId === undefined || msgId === null) return null;
      const { rows: [row] } = await pool.query(
        `SELECT id, role, body, created_at
         FROM inspection_chat_messages
         WHERE chat_id = $1 AND id = $2::bigint`,
        [chatId, msgId]
      );
      if (!row) return null;
      return {
        ...(row.body ?? {}),
        id: row.id,
        role: row.role,
        text: row.body?.text ?? '',
        createdAt: row.created_at ?? null
      };
    }
  };
}
