-- =============================================================================================
-- 001_init.sql — Local-first zero-trust autonomous workflow engine: initial schema
-- Requires PostgreSQL >= 13 (gen_random_uuid() is built in).
-- =============================================================================================

-- ---------------------------------------------------------------------------------------------
-- workflows: immutable, versioned workflow definitions. (id, version) is the identity; editing a
-- workflow inserts a new version row. Only the `enabled` flag may change after insert.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE workflows (
    id            uuid        NOT NULL,
    version       integer     NOT NULL CHECK (version > 0),
    name          text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    description   text        CHECK (description IS NULL OR char_length(description) <= 2000),
    definition    jsonb       NOT NULL,
    enabled       boolean     NOT NULL DEFAULT true,
    created_by    text        NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id, version)
);

CREATE INDEX idx_workflows_latest ON workflows (id, version DESC);
CREATE INDEX idx_workflows_name ON workflows (name);

CREATE FUNCTION workflows_guard_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.name IS DISTINCT FROM OLD.name
       OR NEW.description IS DISTINCT FROM OLD.description
       OR NEW.definition IS DISTINCT FROM OLD.definition
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'workflow versions are immutable; create a new version instead'
            USING ERRCODE = 'integrity_constraint_violation';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_workflows_immutable
    BEFORE UPDATE ON workflows
    FOR EACH ROW EXECUTE FUNCTION workflows_guard_immutable();

-- ---------------------------------------------------------------------------------------------
-- workflow_executions: one row per run. (workflow_id, idempotency_key) is UNIQUE so duplicate
-- trigger deliveries can never start a second execution.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE workflow_executions (
    id                     uuid        PRIMARY KEY,
    workflow_id            uuid        NOT NULL,
    workflow_version       integer     NOT NULL,
    trace_id               text        NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
    idempotency_key        text        NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
    status                 text        NOT NULL CHECK (status IN (
                               'PENDING', 'RUNNING', 'WAITING_APPROVAL', 'RETRYING',
                               'COMPENSATING', 'COMPLETED', 'FAILED', 'CANCELLED')),
    trigger_type           text        NOT NULL CHECK (trigger_type IN ('webhook', 'manual', 'subworkflow')),
    trigger_payload        jsonb       NOT NULL,
    result                 jsonb,
    error                  jsonb,
    compensation_target    text        CHECK (compensation_target IS NULL OR compensation_target IN ('FAILED', 'CANCELLED')),
    parent_execution_id    uuid        REFERENCES workflow_executions (id) ON DELETE SET NULL,
    parent_node_run_id     uuid,
    depth                  integer     NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 16),
    started_by             text        NOT NULL,
    created_at             timestamptz NOT NULL DEFAULT now(),
    started_at             timestamptz,
    finished_at            timestamptz,
    updated_at             timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT fk_execution_workflow FOREIGN KEY (workflow_id, workflow_version) REFERENCES workflows (id, version),
    CONSTRAINT uq_execution_idempotency UNIQUE (workflow_id, idempotency_key)
);

CREATE INDEX idx_executions_workflow ON workflow_executions (workflow_id, created_at DESC);
CREATE INDEX idx_executions_status ON workflow_executions (status, updated_at);
CREATE INDEX idx_executions_parent ON workflow_executions (parent_execution_id) WHERE parent_execution_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- node_runs: one row per (execution, run_key). run_key = node id for main nodes,
-- "fallback:<node>" / "compensation:<node>" for handler runs. Input is stored redacted; output is
-- the Node Execution Envelope.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE node_runs (
    id                   uuid        PRIMARY KEY,
    execution_id         uuid        NOT NULL REFERENCES workflow_executions (id) ON DELETE CASCADE,
    node_id              text        NOT NULL,
    run_key              text        NOT NULL,
    phase                text        NOT NULL CHECK (phase IN ('main', 'fallback', 'compensation')),
    for_node_id          text,
    node_type            text        NOT NULL,
    status               text        NOT NULL CHECK (status IN (
                             'QUEUED', 'RUNNING', 'RETRYING', 'WAITING_APPROVAL', 'WAITING_SUBWORKFLOW',
                             'COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED')),
    attempt              integer     NOT NULL DEFAULT 0 CHECK (attempt >= 0),
    continued_on_error   boolean     NOT NULL DEFAULT false,
    recovered_by_fallback boolean    NOT NULL DEFAULT false,
    input                jsonb,
    output               jsonb,
    error                jsonb,
    agent_state          jsonb,
    child_execution_id   uuid,
    next_attempt_at      timestamptz,
    queued_at            timestamptz NOT NULL DEFAULT now(),
    started_at           timestamptz,
    finished_at          timestamptz,
    updated_at           timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT uq_node_run_key UNIQUE (execution_id, run_key),
    CONSTRAINT chk_handler_target CHECK ((phase = 'main') = (for_node_id IS NULL))
);

CREATE INDEX idx_node_runs_execution ON node_runs (execution_id, phase, status);
CREATE INDEX idx_node_runs_stale_queue ON node_runs (status, queued_at) WHERE status = 'QUEUED';

-- ---------------------------------------------------------------------------------------------
-- approval_requests: Human-in-the-Loop gates. Only SHA-256(token) is stored; tokens are single-use.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE approval_requests (
    id               uuid        PRIMARY KEY,
    execution_id     uuid        NOT NULL REFERENCES workflow_executions (id) ON DELETE CASCADE,
    node_run_id      uuid        NOT NULL REFERENCES node_runs (id) ON DELETE CASCADE,
    kind             text        NOT NULL CHECK (kind IN ('agent_action', 'node_gate')),
    reason           text        NOT NULL,
    token_hash       bytea       NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    status           text        NOT NULL CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
    request          jsonb       NOT NULL,
    decision_comment text        CHECK (decision_comment IS NULL OR char_length(decision_comment) <= 2000),
    decided_by       text,
    created_at       timestamptz NOT NULL DEFAULT now(),
    expires_at       timestamptz NOT NULL,
    decided_at       timestamptz,
    CONSTRAINT chk_decision_consistency CHECK ((status = 'PENDING') = (decided_at IS NULL))
);

CREATE UNIQUE INDEX uq_approval_pending_per_node_run ON approval_requests (node_run_id) WHERE status = 'PENDING';
CREATE INDEX idx_approvals_status ON approval_requests (status, created_at DESC);

-- ---------------------------------------------------------------------------------------------
-- encrypted_credentials: envelope-encrypted secrets. Plaintext and raw DEKs are never stored.
-- wrapped_dek = iv(12) || gcm_tag(16) || encrypted_dek(32)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE encrypted_credentials (
    id           uuid        PRIMARY KEY,
    name         text        NOT NULL UNIQUE CHECK (name ~ '^[A-Za-z0-9_.:-]{1,128}$'),
    type         text        NOT NULL CHECK (char_length(type) BETWEEN 1 AND 64),
    ciphertext   bytea       NOT NULL,
    wrapped_dek  bytea       NOT NULL CHECK (octet_length(wrapped_dek) = 60),
    iv           bytea       NOT NULL CHECK (octet_length(iv) = 12),
    auth_tag     bytea       NOT NULL CHECK (octet_length(auth_tag) = 16),
    key_version  integer     NOT NULL CHECK (key_version > 0),
    created_by   text        NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_credentials_key_version ON encrypted_credentials (key_version);

-- ---------------------------------------------------------------------------------------------
-- audit_logs: append-only, hash-chained. UPDATE / DELETE / TRUNCATE are rejected by triggers.
-- hash = SHA-256(prev_hash || canonical_json(record))
-- ---------------------------------------------------------------------------------------------
CREATE TABLE audit_logs (
    id             bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    occurred_at    timestamptz NOT NULL,
    actor          text        NOT NULL,
    action         text        NOT NULL,
    resource_type  text        NOT NULL,
    resource_id    text,
    outcome        text        NOT NULL CHECK (outcome IN ('success', 'failure', 'denied')),
    trace_id       text,
    execution_id   uuid,
    details        jsonb       NOT NULL DEFAULT '{}'::jsonb,
    prev_hash      bytea       CHECK (prev_hash IS NULL OR octet_length(prev_hash) = 32),
    hash           bytea       NOT NULL UNIQUE CHECK (octet_length(hash) = 32)
);

CREATE INDEX idx_audit_occurred ON audit_logs (occurred_at DESC);
CREATE INDEX idx_audit_execution ON audit_logs (execution_id) WHERE execution_id IS NOT NULL;
CREATE INDEX idx_audit_actor ON audit_logs (actor, occurred_at DESC);

CREATE FUNCTION audit_logs_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is append-only (% rejected)', TG_OP
        USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER trg_audit_logs_no_update_delete
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION audit_logs_reject_mutation();

CREATE TRIGGER trg_audit_logs_no_truncate
    BEFORE TRUNCATE ON audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION audit_logs_reject_mutation();

-- ---------------------------------------------------------------------------------------------
-- api_tokens: RBAC principals for the management / approval API. Only SHA-256(token) is stored.
-- ---------------------------------------------------------------------------------------------
CREATE TABLE api_tokens (
    id            uuid        PRIMARY KEY,
    name          text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    token_hash    bytea       NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    role          text        NOT NULL CHECK (role IN ('admin', 'editor', 'operator', 'approver', 'viewer')),
    created_by    text        NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz,
    revoked_at    timestamptz,
    last_used_at  timestamptz
);

CREATE INDEX idx_api_tokens_active ON api_tokens (token_hash) WHERE revoked_at IS NULL;
