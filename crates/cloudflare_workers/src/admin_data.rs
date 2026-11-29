use crate::WorkerState;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Utc};
use fblog_system_core::admin::*;
use fblog_system_core::traits::{ArticleProvider, QueueData};
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};

const ACTIVITY_FROM: &str = include_str!("admin_data/activity_from.sql");
const FOLLOWER_FROM: &str = include_str!("admin_data/follower_from.sql");
const UPSERT: &str = include_str!("admin_data/upsert.sql");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "admin_job", rename_all = "snake_case")]
pub(crate) enum AdminJob {
    Index {
        kind: String,
        key: String,
    },
    Backfill {
        kind: String,
        #[serde(default)]
        cursor: Option<String>,
        #[serde(default)]
        skipped: u32,
    },
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub(crate) enum WorkerMessage {
    Admin(AdminJob),
    Activity(QueueData),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    scope: String,
    filters: String,
    snapshot: i64,
    time: i64,
    seq: i64,
    actor: String,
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
            if cursor.scope != scope || cursor.filters != query.filter_key() || cursor.snapshot < 0 || cursor.seq < 0 || cursor.seq > cursor.snapshot
            {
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
struct ActivityRow {
    seq: i64,
    kind: String,
    id: String,
    slug: String,
    actor: String,
    received_at: i64,
    published_at: Option<String>,
    reaction: String,
    object_key: String,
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
        let cursor = decode_cursor(&query, "activities")?;
        let snapshot = match &cursor {
            Some(cursor) => cursor.snapshot,
            None => self
                .db
                .prepare("SELECT COALESCE(MAX(seq), 0) AS snapshot FROM admin_activity")
                .first::<i64>(Some("snapshot"))
                .await
                .map_err(unavailable)?
                .unwrap_or(0),
        };
        let params = vec![
            snapshot.to_string(),
            query.kind.clone(),
            query.article.clone(),
            query.author.clone(),
            query.reaction.clone(),
        ];
        let totals = bind(self.db.prepare(format!("SELECT COUNT(*) AS count {ACTIVITY_FROM}")), &params).map_err(unavailable)?;
        let buckets = bind(
            self.db.prepare(format!(
                "SELECT reaction, COUNT(*) AS count {ACTIVITY_FROM} AND a.kind = 'reaction' GROUP BY reaction ORDER BY count DESC, reaction"
            )),
            &params,
        )
        .map_err(unavailable)?;
        let mut page_params = params;
        page_params.push(cursor.as_ref().map_or(i64::MAX, |c| c.time).to_string());
        page_params.push(cursor.as_ref().map_or(i64::MAX, |c| c.seq).to_string());
        let rows = bind(self.db.prepare(format!(
            "SELECT a.* {ACTIVITY_FROM} AND (a.received_at < ?6 OR (a.received_at = ?6 AND a.seq < ?7)) ORDER BY a.received_at DESC, a.seq DESC LIMIT {}", PAGE_SIZE + 1
        )), &page_params).map_err(unavailable)?;
        // One D1 batch keeps totals, buckets, status and rows on the same read snapshot.
        let mut batch = self
            .db
            .batch(vec![
                totals,
                buckets,
                rows,
                self.db.prepare("SELECT MIN(complete) AS complete FROM admin_index_state"),
            ])
            .await
            .map_err(unavailable)?
            .into_iter();
        #[derive(Deserialize)]
        struct Count {
            count: u64,
        }
        #[derive(Deserialize)]
        struct Complete {
            complete: Option<i64>,
        }
        let total = batch
            .next()
            .unwrap()
            .results::<Count>()
            .map_err(unavailable)?
            .first()
            .map_or(0, |r| r.count);
        let reactions = batch.next().unwrap().results::<ReactionCount>().map_err(unavailable)?;
        let mut rows = batch.next().unwrap().results::<ActivityRow>().map_err(unavailable)?;
        let history_complete = batch
            .next()
            .unwrap()
            .results::<Complete>()
            .map_err(unavailable)?
            .first()
            .is_some_and(|r| r.complete == Some(1));
        let has_more = rows.len() > PAGE_SIZE;
        rows.truncate(PAGE_SIZE);
        let next_cursor = if has_more {
            rows.last().map(|row| {
                encode_cursor(&Cursor {
                    scope: "activities".into(),
                    filters: query.filter_key(),
                    snapshot,
                    time: row.received_at,
                    seq: row.seq,
                    actor: String::new(),
                })
            })
        } else {
            None
        };
        let mut items = Vec::with_capacity(rows.len());
        for row in rows {
            let (content, missing) = if row.kind == "comment" {
                match self.read_stored_activity(&row.object_key).await {
                    Ok(body) => (body.content, false),
                    Err(error) => {
                        tracing::warn!(?error, "admin comment body unavailable");
                        (None, true)
                    }
                }
            } else {
                (Some(row.reaction), false)
            };
            items.push(Activity {
                id: row.id,
                kind: row.kind,
                article: row.slug,
                actor: row.actor,
                received_at: row.received_at,
                published_at: row.published_at,
                content,
                unavailable: missing,
            });
        }
        Ok(ActivityPage {
            items,
            next_cursor,
            total,
            reactions,
            history_complete,
        })
    }

    #[worker::send]
    async fn admin_followers(&self, query: AdminQuery) -> Result<FollowerPage, AdminError> {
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
        params.push(cursor.as_ref().map_or_else(String::new, |c| c.actor.clone()));
        let rows_query = bind(self.db.prepare(format!(
            "SELECT actor, MIN(domain) AS domain, json_group_array(DISTINCT username) AS authors {FOLLOWER_FROM} AND actor > ?5 GROUP BY actor ORDER BY actor LIMIT {}", PAGE_SIZE + 1
        )), &params).map_err(unavailable)?;
        let mut batch = self.db.batch(vec![total_query, rows_query]).await.map_err(unavailable)?.into_iter();
        #[derive(Deserialize)]
        struct Count {
            count: u64,
        }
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
                    time: 0,
                    seq: 0,
                    actor: row.actor.clone(),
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
    async fn read_stored_activity(&self, key: &str) -> worker::Result<StoredActivity> {
        let object = self
            .r2()
            .get(key)
            .execute()
            .await?
            .ok_or_else(|| worker::Error::RustError("missing activity body".into()))?;
        let body = object
            .body()
            .ok_or_else(|| worker::Error::RustError("missing activity body".into()))?
            .text()
            .await?;
        Ok(serde_json::from_str(&body)?)
    }

    pub(crate) async fn index_saved_activity(&self, kind: &str, key: &str) {
        if let Err(error) = self.index_activity(kind, key).await {
            tracing::error!(?error, "admin index update failed; scheduling retry");
            if let Ok(statement) = worker::query!(self.db.as_ref(), "UPDATE admin_index_state SET complete = 0 WHERE kind = ?1", kind) {
                let _ = statement.run().await;
            }
            if let Err(error) = self
                .queue
                .send(AdminJob::Index {
                    kind: kind.into(),
                    key: key.into(),
                })
                .await
            {
                tracing::error!(?error, "admin index retry could not be queued; backfill required");
            }
        }
    }

    async fn index_activity(&self, kind: &str, key: &str) -> worker::Result<()> {
        let body = self.read_stored_activity(key).await?;
        let slug = stored_slug(kind, key, &body.id).ok_or_else(|| worker::Error::RustError("invalid activity key".into()))?;
        let author = self.get_author_id(&slug).await.unwrap_or_default();
        let reaction = if kind == "reaction" {
            body.reaction.unwrap_or_default()
        } else {
            String::new()
        };
        let published = body.created_at.map(|date| date.to_rfc3339());
        worker::query!(
            self.db.as_ref(),
            UPSERT,
            kind,
            body.id,
            slug,
            body.author_id,
            author,
            body.proceed_at.timestamp_millis(),
            published,
            reaction,
            key
        )?
        .run()
        .await?;
        Ok(())
    }

    pub(crate) async fn process_admin_job(&self, job: AdminJob) -> worker::Result<()> {
        match job {
            AdminJob::Index { kind, key } => self.index_activity(&kind, &key).await,
            AdminJob::Backfill { kind, cursor, mut skipped } => {
                let prefix = match kind.as_str() {
                    "comment" => "comments/",
                    "reaction" => "reactions/",
                    _ => return Err(worker::Error::RustError("invalid backfill kind".into())),
                };
                worker::query!(self.db.as_ref(), "UPDATE admin_index_state SET complete = 0 WHERE kind = ?1", &kind)?
                    .run()
                    .await?;
                let bucket = self.r2();
                let mut listing = bucket.list().prefix(prefix).limit(20);
                if let Some(cursor) = cursor {
                    listing = listing.cursor(cursor);
                }
                let page = listing.execute().await?;
                for object in page.objects() {
                    // Invalid legacy records are visible as incomplete coverage, not silently declared complete.
                    let key = object.key();
                    match self.read_stored_activity(&key).await {
                        Ok(body) if stored_slug(&kind, &key, &body.id).is_some() => self.index_activity(&kind, &key).await?,
                        Ok(_) => {
                            skipped += 1;
                            tracing::warn!(key, "invalid legacy activity key");
                        }
                        Err(error) => {
                            skipped += 1;
                            tracing::warn!(?error, key, "legacy activity could not be read");
                        }
                    }
                }
                if page.truncated() {
                    let cursor = page
                        .cursor()
                        .ok_or_else(|| worker::Error::RustError("R2 listing cursor missing".into()))?;
                    self.queue
                        .send(AdminJob::Backfill {
                            kind,
                            cursor: Some(cursor),
                            skipped,
                        })
                        .await?;
                } else {
                    worker::query!(
                        self.db.as_ref(),
                        "UPDATE admin_index_state SET complete = ?1, skipped = ?2 WHERE kind = ?3",
                        i32::from(skipped == 0),
                        skipped,
                        &kind
                    )?
                    .run()
                    .await?;
                }
                Ok(())
            }
        }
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
    fn backfill_preserves_nested_slugs_and_url_ids() {
        let id = "https://social.example/users/a/status/1";
        assert_eq!(
            stored_slug("comment", &format!("comments/2026/nested/post/{id}"), id).as_deref(),
            Some("2026/nested/post")
        );
        assert!(stored_slug("comment", "comments/wrong", id).is_none());
        assert!(stored_slug("other", "comments/a/b", "b").is_none());
    }

    #[test]
    fn cursors_cannot_cross_views_or_filters() {
        let mut query = AdminQuery::default();
        query.cursor = Some(encode_cursor(&Cursor {
            scope: "activities".into(),
            filters: query.filter_key(),
            snapshot: 2,
            time: 100,
            seq: 1,
            actor: String::new(),
        }));
        assert!(decode_cursor(&query, "activities").unwrap().is_some());
        assert!(decode_cursor(&query, "followers").is_err());
        query.article = "another".into();
        assert!(decode_cursor(&query, "activities").is_err());
        query.cursor = Some("invalid".into());
        assert!(decode_cursor(&query, "activities").is_err());
    }

    #[test]
    fn queue_messages_are_backward_compatible() {
        assert!(matches!(
            serde_json::from_str::<WorkerMessage>(r#"{"event_type":"DeliveryNewArticleToAll","slug":"post"}"#).unwrap(),
            WorkerMessage::Activity(_)
        ));
        assert!(matches!(
            serde_json::from_str::<WorkerMessage>(r#"{"admin_job":"backfill","kind":"comment"}"#).unwrap(),
            WorkerMessage::Admin(_)
        ));
    }
}
