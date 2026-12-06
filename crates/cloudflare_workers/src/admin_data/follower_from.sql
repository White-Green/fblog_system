FROM (
  SELECT follower_id AS actor, username,
    lower(substr(host_path, 1, instr(host_path || '/', '/') - 1)) AS domain
  FROM (
    SELECT follower_id, username,
      substr(follower_id, instr(follower_id, '://') + 3) AS host_path
    FROM followers
    WHERE rowid <= ?1 AND follower_id IS NOT NULL AND follower_id != ''
      AND (?2 = '' OR username = ?2)
      AND (?3 = '' OR instr(lower(follower_id), lower(?3)) > 0)
  )
)
WHERE (?4 = '' OR domain = lower(?4))
