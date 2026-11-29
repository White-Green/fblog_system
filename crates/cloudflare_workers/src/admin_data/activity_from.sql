FROM admin_activity a
WHERE a.seq <= ?1
  AND (?2 = '' OR a.kind = ?2)
  AND (?3 = '' OR a.slug = ?3)
  AND (?4 = '' OR a.author = ?4)
  AND (?5 = '' OR (a.kind = 'reaction' AND json_quote(a.reaction) = ?5))
  AND (a.kind = 'comment' OR EXISTS (
    SELECT 1 FROM reaction_actors r
    WHERE r.slug = a.slug AND r.actor_id = a.actor AND r.reaction_id = a.id
  ))
