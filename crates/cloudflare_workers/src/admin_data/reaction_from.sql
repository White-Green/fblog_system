FROM reaction_actors
WHERE slug = ?1
  AND actor_id IS NOT NULL AND actor_id != ''
  AND reaction_id IS NOT NULL AND reaction_id != ''
