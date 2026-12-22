-- Adam's coding faculty: code RAG chunks + action log

CREATE TABLE IF NOT EXISTS obi_code_chunks (
  id          SERIAL PRIMARY KEY,
  file_path   TEXT NOT NULL,
  chunk_index INT  NOT NULL,
  content     TEXT NOT NULL,
  embedding   JSONB,
  indexed_at  TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(file_path, chunk_index)
);
CREATE INDEX IF NOT EXISTS obi_code_chunks_path_idx ON obi_code_chunks(file_path);

-- Log of every write/deploy/check Adam performs so the Lab can show diffs + revert.
CREATE TABLE IF NOT EXISTS adam_code_actions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  action      TEXT NOT NULL,       -- 'write' | 'deploy' | 'check'
  file_path   TEXT,
  reason      TEXT,
  outcome     TEXT,
  backed_up_to TEXT,               -- path of the pre-write backup (for revert)
  status      TEXT DEFAULT 'done'  -- done | reverted
);
