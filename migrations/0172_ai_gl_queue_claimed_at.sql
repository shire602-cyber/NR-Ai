-- 0172_ai_gl_queue_claimed_at W4-A Idempotent (T-067: recover stale AI GL processing claims)
-- ai_gl_queue.claimed_at records when a worker took the row (status 'processing'). A worker that
-- dies after the claim leaves the row 'processing' for ever; the gl.releaseStaleClaims job uses this
-- column to give such rows back. NULL = not claimed (or claimed by a release before this column
-- existed; the job adopts those rows on its first sweep). Additive and nullable: no rewrite.

ALTER TABLE ai_gl_queue ADD COLUMN IF NOT EXISTS claimed_at timestamp;

CREATE INDEX IF NOT EXISTS idx_ai_gl_queue_processing_claimed
  ON ai_gl_queue (claimed_at)
  WHERE status = 'processing';
