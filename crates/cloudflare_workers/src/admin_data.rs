//! Reads existing R2 objects and D1 tables without maintaining a separate index.
use crate::WorkerState;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use fblog_system_core::admin::*;
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};

const FOLLOWER_FROM: &str = include_str!("admin_data/follower_from.sql");
const REACTION_FROM: &str = include_str!("admin_data/reaction_from.sql");

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    scope: String,
    filters: String,
    after: String,
    snapshot: i64,
}

fn encode_cursor(cursor: &Cursor) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(cursor).unwrap())
}

fn decode_cursor(query: &AdminQuery, scope: &str) -> Result<Option<Cursor>, AdminError> {
    query
        .cursor
        .as_ref()
        .map(|value| {
            let bytes = URL_SAFE_NO_PAD.decode(value).map_err(|_| AdminError::InvalidQuery)?;
            let cursor: Cursor = serde_json::from_slice(&bytes).map_err(|_| AdminError::InvalidQuery)?;
            if cursor.scope != scope || cursor.filters != query.filter_key() || cursor.snapshot < 0 || cursor.after.is_empty() {
                return Err(AdminError::InvalidQuery);
            }
            Ok(cursor)
        })
        .transpose()
}

fn unavailable(error: impl std::fmt::Debug) -> AdminError {
    tracing::error!(?error, "admin read failed");
    AdminError::Unavailable
}

fn bind(statement: worker::D1PreparedStatement, values: &[String]) -> worker::Result<worker::D1PreparedStatement> {
    statement.bind(&values.iter().map(|value| wasm_bindgen::JsValue::from_str(value)).collect::<Vec<_>>())
}

#[derive(Deserialize)]
struct Count {
    count: u64,
}

#[derive(Deserialize)]
struct ReactionRow {
    actor_id: String,
    reaction_id: String,
}

#[derive(Deserialize)]
struct FollowerRow {
    actor: String,
    domain: String,
    authors: String,
}

#[derive(Deserialize)]
struct StoredActivity {
    id: String,
    author_id: String,
    proceed_at: DateTime<Utc>,
    created_at: Option<DateTime<Utc>>,
    content: Option<String>,
    reaction: Option<String>,
}

impl AdminProvider for WorkerState {
    #[worker::send]
    async fn admin_catalog(&self) -> Result<AdminCatalog, AdminError> {
        let response = self.fetch_asset("/raw__/admin/catalog.json").await;
        if !response.status().is_success() {
            return Err(AdminError::Unavailable);
        }
        let body = response.into_body().collect().await.map_err(unavailable)?;
        serde_json::from_slice(&body.to_bytes()).map_err(unavailable)
    }

    #[worker::send]
    async fn admin_activities(&self, query: AdminQuery) -> Result<ActivityPage, AdminError> {
        query.validate()?;
        if query.article.trim().is_empty() || !query.author.is_empty() || !query.search.is_empty() || !query.domain.is_empty() {
            return Err(AdminError::InvalidQuery);
        }
        if query.kind == "reaction" {
            self.read_reactions(&query).await
        } else {
            self.read_comments(&query).await
        }
    }

    #[worker::send]
    async fn admin_followers(&self, query: AdminQuery) -> Result<FollowerPage, AdminError> {
        query.validate()?;
        if !query.article.is_empty() || !query.kind.is_empty() {
            return Err(AdminError::InvalidQuery);
        }
        let cursor = decode_cursor(&query, "followers")?;
        let snapshot = match &cursor {
            Some(cursor) => cursor.snapshot,
            None => self
                .db
                .prepare("SELECT COALESCE(MAX(rowid), 0) AS snapshot FROM followers")
                .first::<i64>(Some("snapshot"))
                .await
                .map_err(unavailable)?
                .unwrap_or(0),
        };
        let mut params = vec![snapshot.to_string(), query.author.clone(), query.search.clone(), query.domain.clone()];
        let total_query = bind(self.db.prepare(format!("SELECT COUNT(DISTINCT actor) AS count {FOLLOWER_FROM}")), &params).map_err(unavailable)?;
        params.push(cursor.as_ref().map_or_else(String::new, |c| c.after.clone()));
        let rows_query = bind(self.db.prepare(format!(
            "SELECT actor, MIN(domain) AS domain, json_group_array(DISTINCT username) AS authors {FOLLOWER_FROM} AND actor > ?5 GROUP BY actor ORDER BY actor LIMIT {}", PAGE_SIZE + 1
        )), &params).map_err(unavailable)?;
        let mut batch = self.db.batch(vec![total_query, rows_query]).await.map_err(unavailable)?.into_iter();
        let total = batch
            .next()
            .unwrap()
            .results::<Count>()
            .map_err(unavailable)?
            .first()
            .map_or(0, |r| r.count);
        let mut rows = batch.next().unwrap().results::<FollowerRow>().map_err(unavailable)?;
        let has_more = rows.len() > PAGE_SIZE;
        rows.truncate(PAGE_SIZE);
        let next_cursor = if has_more {
            rows.last().map(|row| {
                encode_cursor(&Cursor {
                    scope: "followers".into(),
                    filters: query.filter_key(),
                    snapshot,
                    after: row.actor.clone(),
                })
            })
        } else {
            None
        };
        let items = rows
            .into_iter()
            .map(|row| {
                let mut authors: Vec<String> = serde_json::from_str(&row.authors).map_err(unavailable)?;
                authors.sort();
                Ok(Follower {
                    actor: row.actor,
                    domain: row.domain,
                    authors,
                })
            })
            .collect::<Result<Vec<_>, AdminError>>()?;
        Ok(FollowerPage { items, total, next_cursor })
    }
}

impl WorkerState {
    async fn read_stored_activity(&self, key: &str) -> Result<Option<StoredActivity>, AdminError> {
        let Some(object) = self.r2().get(key).execute().await.map_err(unavailable)? else {
            return Ok(None);
        };
        let Some(body) = object.body() else {
            return Ok(None);
        };
        let text = body.text().await.map_err(unavailable)?;
        match serde_json::from_str(&text) {
            Ok(body) => Ok(Some(body)),
            Err(error) => {
                tracing::warn!(?error, key, "invalid stored activity");
                Ok(None)
            }
        }
    }

    async fn read_comments(&self, query: &AdminQuery) -> Result<ActivityPage, AdminError> {
        let cursor = decode_cursor(query, "comments")?;
        let bucket = self.r2();
        let mut listing = bucket.list().prefix(format!("comments/{}/", query.article)).limit(PAGE_SIZE as u32);
        if let Some(cursor) = cursor {
            listing = listing.cursor(cursor.after);
        }
        // Bound work by scanned objects, not matches: nested slugs can share this prefix.
        let page = listing.execute().await.map_err(unavailable)?;
        let scanned = page.objects().len();
        let mut items = Vec::new();
        let mut skipped = 0;
        for object in page.objects() {
            let key = object.key();
            let Some(body) = self.read_stored_activity(&key).await? else {
                skipped += 1;
                continue;
            };
            let Some(slug) = stored_slug("comment", &key, &body.id) else {
                skipped += 1;
                continue;
            };
            if slug != query.article {
                continue;
            }
            if body.content.is_none() || body.author_id.is_empty() {
                skipped += 1;
                continue;
            }
            items.push(Activity {
                id: body.id,
                kind: "comment".into(),
                article: slug,
                actor: body.author_id,
                received_at: Some(body.proceed_at.timestamp_millis()),
                published_at: body.created_at.map(|date| date.to_rfc3339()),
                content: body.content,
                unavailable: false,
            });
        }
        let next_cursor = if page.truncated() {
            let after = page.cursor().filter(|value| !value.is_empty()).ok_or(AdminError::Unavailable)?;
            Some(encode_cursor(&Cursor {
                scope: "comments".into(),
                filters: query.filter_key(),
                after,
                snapshot: 0,
            }))
        } else {
            None
        };
        Ok(ActivityPage {
            items,
            next_cursor,
            total: None,
            scanned,
            skipped,
        })
    }

    async fn read_reactions(&self, query: &AdminQuery) -> Result<ActivityPage, AdminError> {
        let cursor = decode_cursor(query, "reactions")?;
        let count_query = bind(
            self.db.prepare(format!("SELECT COUNT(*) AS count {REACTION_FROM}")),
            std::slice::from_ref(&query.article),
        )
        .map_err(unavailable)?;
        let params = vec![query.article.clone(), cursor.map_or_else(String::new, |cursor| cursor.after)];
        let rows_query = bind(
            self.db.prepare(format!(
                "SELECT actor_id, reaction_id {REACTION_FROM} AND actor_id > ?2 ORDER BY actor_id LIMIT {}",
                PAGE_SIZE + 1
            )),
            &params,
        )
        .map_err(unavailable)?;
        let mut batch = self.db.batch(vec![count_query, rows_query]).await.map_err(unavailable)?.into_iter();
        let total = batch
            .next()
            .unwrap()
            .results::<Count>()
            .map_err(unavailable)?
            .first()
            .map_or(0, |r| r.count);
        let mut rows = batch.next().unwrap().results::<ReactionRow>().map_err(unavailable)?;
        let has_more = rows.len() > PAGE_SIZE;
        rows.truncate(PAGE_SIZE);
        let next_cursor = if has_more {
            rows.last().map(|row| {
                encode_cursor(&Cursor {
                    scope: "reactions".into(),
                    filters: query.filter_key(),
                    after: row.actor_id.clone(),
                    snapshot: 0,
                })
            })
        } else {
            None
        };
        let scanned = rows.len();
        let mut items = Vec::with_capacity(scanned);
        for row in rows {
            let key = format!("reactions/{}/{}", query.article, row.reaction_id);
            let body = self
                .read_stored_activity(&key)
                .await?
                .filter(|body| body.id == row.reaction_id && body.author_id == row.actor_id && body.reaction.is_some());
            items.push(Activity {
                id: row.reaction_id,
                kind: "reaction".into(),
                article: query.article.clone(),
                actor: row.actor_id,
                received_at: body.as_ref().map(|body| body.proceed_at.timestamp_millis()),
                published_at: None,
                unavailable: body.is_none(),
                content: body.and_then(|body| body.reaction),
            });
        }
        Ok(ActivityPage {
            items,
            next_cursor,
            total: Some(total),
            scanned,
            skipped: 0,
        })
    }
}

fn stored_slug(kind: &str, key: &str, id: &str) -> Option<String> {
    let prefix = match kind {
        "comment" => "comments/",
        "reaction" => "reactions/",
        _ => return None,
    };
    let slug = key.strip_prefix(prefix)?.strip_suffix(&format!("/{id}"))?;
    (!slug.is_empty() && !id.is_empty()).then(|| slug.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_slugs_and_url_ids_are_distinguished() {
        let id = "https://social.example/users/a/status/1";
        assert_eq!(
            stored_slug("comment", &format!("comments/2026/nested/post/{id}"), id).as_deref(),
            Some("2026/nested/post")
        );
        assert_ne!(
            stored_slug("comment", &format!("comments/2026/post/child/{id}"), id).as_deref(),
            Some("2026/post")
        );
        assert!(stored_slug("comment", "comments/wrong", id).is_none());
    }

    #[test]
    fn cursors_cannot_cross_kinds_articles_or_views() {
        let mut query = AdminQuery {
            article: "nested/post".into(),
            ..Default::default()
        };
        query.cursor = Some(encode_cursor(&Cursor {
            scope: "comments".into(),
            filters: query.filter_key(),
            after: "r2-cursor".into(),
            snapshot: 0,
        }));
        assert!(decode_cursor(&query, "comments").unwrap().is_some());
        assert!(decode_cursor(&query, "reactions").is_err());
        assert!(decode_cursor(&query, "followers").is_err());
        query.article = "other".into();
        assert!(decode_cursor(&query, "comments").is_err());
        query.cursor = Some("invalid".into());
        assert!(decode_cursor(&query, "comments").is_err());
    }
}
