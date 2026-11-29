INSERT INTO admin_activity
  (kind, id, slug, actor, author, received_at, published_at, reaction, object_key)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
ON CONFLICT (kind, slug, id) DO UPDATE SET
  actor = excluded.actor,
  author = excluded.author,
  published_at = excluded.published_at,
  reaction = excluded.reaction,
  object_key = excluded.object_key
