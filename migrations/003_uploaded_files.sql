-- Files picked in the UI ("📎 Dosya seç") for pdf_text / image_analyze nodes. A run's trigger payload
-- carries only a short reference (dosya://<id>/<name>), never the file itself. Rows expire (default 7
-- days) and are purged on the next upload.
CREATE TABLE IF NOT EXISTS uploaded_files (
    id          uuid PRIMARY KEY,
    name        text        NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    mime        text        NOT NULL CHECK (mime IN ('application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp')),
    size_bytes  integer     NOT NULL CHECK (size_bytes > 0),
    sha256      text        NOT NULL,
    content     bytea       NOT NULL,
    created_by  text        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    expires_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS uploaded_files_expires_idx ON uploaded_files (expires_at);
