use crate::admin::*;
use askama::Template;
use axum::Json;
use axum::extract::rejection::QueryRejection;
use axum::extract::{Query, State};
use axum::http::{StatusCode, Uri, header};
use axum::response::{Html, IntoResponse, Response};
use chrono::{DateTime, Utc};
use serde::Serialize;
use url::form_urlencoded::Serializer;

#[derive(Template)]
#[template(path = "admin_articles.html")]
struct ArticlesTemplate {
    catalog: Option<AdminCatalog>,
    article: String,
    kind: ActivityKind,
    page: Option<ActivityPage>,
    first_url: Option<String>,
    next_url: Option<String>,
}

#[derive(Template)]
#[template(path = "admin_followers.html")]
struct FollowersTemplate {
    catalog: Option<AdminCatalog>,
    filters: FollowerFilters,
    page: FollowerPage,
    first_url: Option<String>,
    next_url: Option<String>,
}

#[derive(Template)]
#[template(path = "admin_error.html")]
struct ErrorTemplate {
    message: &'static str,
    retry: bool,
}

pub async fn response_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
            .parse()
            .unwrap(),
    );
    response
}

pub async fn stylesheet() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        include_str!("../../vendor/bootstrap-5.3.8/bootstrap.min.css"),
    )
}

fn render(status: StatusCode, page: impl Template) -> Response {
    match page.render() {
        Ok(html) => (status, Html(html)).into_response(),
        Err(error) => {
            tracing::error!(?error, "failed to render admin");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

fn bad_query() -> Response {
    render(
        StatusCode::BAD_REQUEST,
        ErrorTemplate {
            message: "表示条件またはページ送りの指定が正しくありません。",
            retry: false,
        },
    )
}

fn unavailable() -> Response {
    render(
        StatusCode::SERVICE_UNAVAILABLE,
        ErrorTemplate {
            message: "データを取得できませんでした。",
            retry: true,
        },
    )
}

fn activity_url(article: &str, kind: ActivityKind) -> String {
    let kind = match kind {
        ActivityKind::Comment => "comment",
        ActivityKind::Reaction => "reaction",
    };
    format!(
        "/admin?{}",
        Serializer::new(String::new())
            .append_pair("article", article)
            .append_pair("kind", kind)
            .finish()
    )
}

fn follower_url(filters: &FollowerFilters) -> String {
    let query = Serializer::new(String::new())
        .extend_pairs([("author", &filters.author), ("search", &filters.search), ("domain", &filters.domain)])
        .finish();
    format!("/admin/followers?{query}")
}

fn article_title<'a>(catalog: &'a Option<AdminCatalog>, slug: &'a str) -> &'a str {
    catalog
        .as_ref()
        .and_then(|c| c.articles.iter().find(|a| a.slug == slug))
        .map_or(slug, |a| &a.title)
}

fn author_name<'a>(catalog: &'a Option<AdminCatalog>, id: &'a str) -> &'a str {
    catalog
        .as_ref()
        .and_then(|c| c.authors.iter().find(|a| a.id == id))
        .map_or(id, |a| &a.name)
}

fn received_at(timestamp: &Option<i64>) -> String {
    timestamp
        .and_then(DateTime::<Utc>::from_timestamp_millis)
        .map_or_else(|| "日時不明".into(), |time| time.format("%Y-%m-%d %H:%M UTC").to_string())
}

fn activity_text(item: &Activity) -> String {
    if item.unavailable {
        return "本文を取得できませんでした。".into();
    }
    let text = item.content.as_deref().unwrap_or_default();
    if item.kind == ActivityKind::Reaction {
        return if text.is_empty() { "いいね" } else { text }.into();
    }
    let plain = html2text::config::plain_no_decorate()
        .allow_width_overflow()
        .string_from_read(text.as_bytes(), 100)
        .unwrap_or_else(|_| text.to_owned());
    if plain.trim().is_empty() {
        "（本文なし）".into()
    } else {
        plain.trim().into()
    }
}

pub async fn articles_page<E: AdminProvider>(State(state): State<E>, uri: Uri) -> Response {
    let mut view = ArticlesTemplate {
        catalog: None,
        article: String::new(),
        kind: ActivityKind::Comment,
        page: None,
        first_url: None,
        next_url: None,
    };
    if uri.query().is_some_and(|q| !q.is_empty()) {
        let Ok(Query(query)) = Query::<ActivityQuery>::try_from_uri(&uri) else {
            return bad_query();
        };
        view.article = query.filters.article.as_str().to_owned();
        view.kind = query.filters.kind;
        let url = activity_url(&view.article, view.kind);
        view.first_url = query.position.is_some().then(|| url.clone());
        let Ok(page) = state.admin_activities(query).await else {
            return unavailable();
        };
        view.next_url = page.next_cursor.as_ref().map(|token| format!("{url}&cursor={token}"));
        view.page = Some(page);
    }
    view.catalog = state.admin_catalog().await.ok();
    render(StatusCode::OK, view)
}

pub async fn followers_page<E: AdminProvider>(State(state): State<E>, query: Result<Query<FollowerQuery>, QueryRejection>) -> Response {
    let Ok(Query(query)) = query else { return bad_query() };
    let filters = query.filters.clone();
    let url = follower_url(&filters);
    let first_url = query.position.is_some().then(|| url.clone());
    let Ok(page) = state.admin_followers(query).await else {
        return unavailable();
    };
    let next_url = page.next_cursor.as_ref().map(|token| format!("{url}&cursor={token}"));
    render(
        StatusCode::OK,
        FollowersTemplate {
            catalog: state.admin_catalog().await.ok(),
            filters,
            page,
            first_url,
            next_url,
        },
    )
}

fn invalid_json_query() -> Response {
    (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error":"invalid_query"}))).into_response()
}

fn json_response<T: Serialize>(value: Result<T, AdminError>) -> Response {
    match value {
        Ok(value) => Json(value).into_response(),
        Err(AdminError::Unavailable) => (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({"error":"unavailable"}))).into_response(),
    }
}

pub async fn activities<E: AdminProvider>(State(state): State<E>, query: Result<Query<ActivityQuery>, QueryRejection>) -> Response {
    let Ok(Query(query)) = query else { return invalid_json_query() };
    json_response(state.admin_activities(query).await)
}

pub async fn followers<E: AdminProvider>(State(state): State<E>, query: Result<Query<FollowerQuery>, QueryRejection>) -> Response {
    let Ok(Query(query)) = query else { return invalid_json_query() };
    json_response(state.admin_followers(query).await)
}

pub async fn catalog<E: AdminProvider>(State(state): State<E>) -> Response {
    json_response(state.admin_catalog().await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_received_text_and_preserves_next_link_on_empty_pages() {
        let article = "親/子 & 1";
        let url = activity_url(article, ActivityKind::Comment);
        let item = Activity {
            id: "https://social.test/1".into(),
            kind: ActivityKind::Comment,
            article: article.into(),
            actor: "someone".into(),
            received_at: None,
            published_at: None,
            content: Some("<p>Tom &amp; &lt;Jane&gt;</p>".into()),
            unavailable: false,
        };
        let mut view = ArticlesTemplate {
            catalog: None,
            article: article.into(),
            kind: ActivityKind::Comment,
            page: Some(ActivityPage {
                items: vec![item],
                next_cursor: Some("opaque".into()),
                scanned: 1,
                skipped: 0,
                total: None,
            }),
            first_url: None,
            next_url: Some(format!("{url}&cursor=opaque")),
        };
        let html = view.render().unwrap();
        assert!(html.contains("Tom") && html.contains("Jane") && !html.contains("<Jane>"));
        assert!(html.contains("<details>"));
        assert!(!html.contains("<script"));
        view.page.as_mut().unwrap().items.clear();
        let html = view.render().unwrap();
        assert!(html.contains("rel=\"next\""));
        let Query(query) = Query::<ActivityQuery>::try_from_uri(&url.parse().unwrap()).unwrap();
        assert_eq!(query.filters.article.as_str(), article);
    }
}
