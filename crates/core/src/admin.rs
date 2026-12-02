//! Read-only contracts for the authenticated administration UI.
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::de::{DeserializeOwned, Error};
use serde::{Deserialize, Deserializer, Serialize};

pub const PAGE_SIZE: usize = 20;

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct ArticleSlug(#[serde(deserialize_with = "article_slug")] String);

fn article_slug<'de, D: Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    let value = filter_text(de)?;
    if value.trim().is_empty() {
        return Err(D::Error::custom("missing article"));
    }
    Ok(value)
}

fn filter_text<'de, D: Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    let value = String::deserialize(de)?;
    if value.len() > 2048 {
        return Err(D::Error::custom("filter is too long"));
    }
    Ok(value)
}

impl ArticleSlug {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    #[default]
    Comment,
    Reaction,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ArticleFilters {
    pub article: ArticleSlug,
    #[serde(default)]
    pub kind: ActivityKind,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct FollowerFilters {
    #[serde(deserialize_with = "filter_text")]
    pub author: String,
    #[serde(deserialize_with = "filter_text")]
    pub search: String,
    #[serde(deserialize_with = "filter_text")]
    pub domain: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(transparent)]
pub struct After(#[serde(deserialize_with = "nonempty")] pub String);

fn nonempty<'de, D: Deserializer<'de>>(de: D) -> Result<String, D::Error> {
    let value = String::deserialize(de)?;
    if value.is_empty() {
        return Err(D::Error::custom("empty cursor position"));
    }
    Ok(value)
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct FollowerPosition {
    pub after: After,
    pub snapshot: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor<F, P> {
    filters: F,
    position: P,
}

#[derive(Clone, Debug)]
pub struct PageQuery<F, P> {
    pub filters: F,
    pub position: Option<P>,
}

pub type ActivityQuery = PageQuery<ArticleFilters, After>;
pub type FollowerQuery = PageQuery<FollowerFilters, FollowerPosition>;

impl<'de, F: DeserializeOwned + PartialEq, P: DeserializeOwned> Deserialize<'de> for PageQuery<F, P> {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Request<F> {
            cursor: Option<String>,
            #[serde(flatten)]
            filters: F,
        }
        let Request { filters, cursor } = Request::<F>::deserialize(de)?;
        let position = if let Some(token) = cursor {
            if token.len() > 65536 {
                return Err(D::Error::custom("cursor is too long"));
            }
            let bytes = URL_SAFE_NO_PAD.decode(token).map_err(D::Error::custom)?;
            let cursor: Cursor<F, P> = serde_json::from_slice(&bytes).map_err(D::Error::custom)?;
            if cursor.filters != filters {
                return Err(D::Error::custom("cursor does not match filters"));
            }
            Some(cursor.position)
        } else {
            None
        };
        Ok(Self { filters, position })
    }
}

impl<F: Serialize, P: Serialize> PageQuery<F, P> {
    pub fn encode_cursor(&self, position: P) -> String {
        URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&Cursor {
                filters: &self.filters,
                position,
            })
            .unwrap(),
        )
    }
}

#[derive(Debug)]
pub enum AdminError {
    Unavailable,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Activity {
    pub id: String,
    pub kind: ActivityKind,
    pub article: String,
    pub actor: String,
    pub received_at: Option<i64>,
    pub published_at: Option<String>,
    pub content: Option<String>,
    pub unavailable: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ActivityPage {
    pub items: Vec<Activity>,
    pub next_cursor: Option<String>,
    /// Only reactions have an exact count without scanning all R2 objects.
    pub total: Option<u64>,
    pub scanned: usize,
    pub skipped: usize,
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
    fn admin_activities(&self, query: ActivityQuery) -> impl Future<Output = Result<ActivityPage, AdminError>> + Send;
    fn admin_followers(&self, query: FollowerQuery) -> impl Future<Output = Result<FollowerPage, AdminError>> + Send;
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
    use axum::extract::Query;
    use axum::http::Uri;

    fn parse<T: DeserializeOwned>(query: &str) -> Result<Query<T>, axum::extract::rejection::QueryRejection> {
        Query::try_from_uri(&format!("/?{query}").parse::<Uri>().unwrap())
    }

    #[test]
    fn rejects_invalid_filters_at_deserialization() {
        for value in ["", "article=%20", "article=a&author=b", "article=a&kind=bad", "article=a&article=b"] {
            assert!(parse::<ActivityQuery>(value).is_err(), "{value}");
        }
        assert!(parse::<ActivityQuery>(&format!("article={}", "a".repeat(2049))).is_err());
        assert!(parse::<FollowerQuery>("article=a").is_err());
        assert!(parse::<FollowerQuery>(&format!("domain={}", "a".repeat(2049))).is_err());
    }

    #[test]
    fn validates_cursor_format_position_and_filters() {
        let article = parse::<ActivityQuery>("article=nested%2Fpost").unwrap();
        let token = article.encode_cursor(After("key".into()));
        assert!(parse::<ActivityQuery>(&format!("article=nested%2Fpost&kind=comment&cursor={token}")).is_ok());
        for q in ["article=nested%2Fpost&kind=reaction", "article=other"] {
            assert!(parse::<ActivityQuery>(&format!("{q}&cursor={token}")).is_err());
        }
        assert!(parse::<FollowerQuery>(&format!("cursor={token}")).is_err());
        let followers = parse::<FollowerQuery>("search=test").unwrap();
        let token = followers.encode_cursor(FollowerPosition {
            after: After("actor".into()),
            snapshot: 4,
        });
        assert!(parse::<FollowerQuery>(&format!("search=test&cursor={token}")).is_ok());
        assert!(parse::<FollowerQuery>(&format!("domain=test&cursor={token}")).is_err());
        let empty = article.encode_cursor(After(String::new()));
        assert!(serde_json::from_value::<ActivityQuery>(serde_json::json!({"article":"post","cursor":"x".repeat(65537)})).is_err());
        for token in [empty, "invalid".into()] {
            assert!(parse::<ActivityQuery>(&format!("article=nested%2Fpost&cursor={token}")).is_err());
        }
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
