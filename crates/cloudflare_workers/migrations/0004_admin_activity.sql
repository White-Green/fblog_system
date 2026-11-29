-- A read model: browsing /admin never modifies these tables.
CREATE TABLE admin_activity (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('comment', 'reaction')),
    id TEXT NOT NULL,
    slug TEXT NOT NULL,
    actor TEXT NOT NULL,
    author TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    published_at TEXT,
    reaction TEXT NOT NULL DEFAULT '',
    object_key TEXT NOT NULL,
    UNIQUE (kind, slug, id)
);
CREATE INDEX admin_activity_time ON admin_activity (received_at DESC, seq DESC);
CREATE INDEX admin_activity_article ON admin_activity (slug, received_at DESC, seq DESC);
CREATE INDEX admin_activity_author ON admin_activity (author, received_at DESC, seq DESC);
CREATE TABLE admin_index_state (
    kind TEXT PRIMARY KEY,
    complete INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0
);
INSERT INTO admin_index_state (kind) VALUES ('comment'), ('reaction');
