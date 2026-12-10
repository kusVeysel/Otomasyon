-- Scheduled (cron) workflows: executions started by the worker's scheduler carry trigger_type 'schedule'.
-- The original inline CHECK got PostgreSQL's default name workflow_executions_trigger_type_check.
ALTER TABLE workflow_executions DROP CONSTRAINT IF EXISTS workflow_executions_trigger_type_check;
ALTER TABLE workflow_executions
    ADD CONSTRAINT workflow_executions_trigger_type_check CHECK (trigger_type IN ('webhook', 'manual', 'subworkflow', 'schedule'));
