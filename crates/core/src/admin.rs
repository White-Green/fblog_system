//! Read-only contracts for the authenticated administration UI.
use serde::{Deserialize, Serialize};

pub const PAGE_SIZE: usize = 20;

#[derive(Debug, Default, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct AdminQuery {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub article: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub reaction: String,
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub domain: String,
    pub cursor: Option<String>,
}

impl AdminQuery {
    pub fn validate(&self) -> Result<(), AdminError> {
        if !matches!(self.kind.as_str(), "" | "comment" | "reaction")
            || [&self.article, &self.author, &self.reaction, &self.search, &self.domain]
                .iter()
                .any(|s| s.len() > 2048)
            || self.cursor.as_ref().is_some_and(|s| s.len() > 65536)
            || (!self.reaction.is_empty() && serde_json::from_str::<String>(&self.reaction).is_err())
        {
            return Err(AdminError::InvalidQuery);
        }
        Ok(())
    }

    pub fn filter_key(&self) -> String {
        serde_json::to_string(&(&self.kind, &self.article, &self.author, &self.reaction, &self.search, &self.domain)).unwrap()
    }
}

#[derive(Debug)]
pub enum AdminError {
    InvalidQuery,
    Unavailable,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Activity {
    pub id: String,
    pub kind: String,
    pub article: String,
    pub actor: String,
    pub received_at: i64,
    pub published_at: Option<String>,
    pub content: Option<String>,
    pub unavailable: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ReactionCount {
    pub reaction: String,
    pub count: u64,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ActivityPage {
    pub items: Vec<Activity>,
    pub next_cursor: Option<String>,
    pub total: u64,
    pub reactions: Vec<ReactionCount>,
    pub history_complete: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Follower {
    pub actor: String,
    pub domain: String,
    pub authors: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct FollowerPage {
    pub items: Vec<Follower>,
    pub total: u64,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct AdminCatalog {
    pub articles: Vec<CatalogArticle>,
    pub authors: Vec<CatalogAuthor>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CatalogArticle {
    pub slug: String,
    pub title: String,
    pub author: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CatalogAuthor {
    pub id: String,
    pub name: String,
}

pub trait AdminProvider {
    fn admin_activities(&self, query: AdminQuery) -> impl Future<Output = Result<ActivityPage, AdminError>> + Send;
    fn admin_followers(&self, query: AdminQuery) -> impl Future<Output = Result<FollowerPage, AdminError>> + Send;
    fn admin_catalog(&self) -> impl Future<Output = Result<AdminCatalog, AdminError>> + Send;
}

pub fn http_url(value: &str) -> Option<url::Url> {
    url::Url::parse(value)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some() && url.username().is_empty() && url.password().is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_filters_and_scopes_cursor_keys() {
        assert!(
            AdminQuery {
                kind: "delete".into(),
                ..Default::default()
            }
            .validate()
            .is_err()
        );
        assert!(
            AdminQuery {
                search: "x".repeat(2049),
                ..Default::default()
            }
            .validate()
            .is_err()
        );
        let initial = AdminQuery::default();
        let next = AdminQuery {
            cursor: Some("opaque".into()),
            ..Default::default()
        };
        assert_eq!(initial.filter_key(), next.filter_key());
        assert_ne!(
            initial.filter_key(),
            AdminQuery {
                article: "nested/post".into(),
                ..Default::default()
            }
            .filter_key()
        );
    }

    #[test]
    fn rejects_unsafe_external_links() {
        for value in [
            "javascript:alert(1)",
            "data:text/html,test",
            "//example.com",
            "https://user:password@example.com",
        ] {
            assert!(http_url(value).is_none());
        }
        assert!(http_url("https://social.example/users/alice").is_some());
    }
}
