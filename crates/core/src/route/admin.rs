use crate::admin::{AdminError, AdminProvider, AdminQuery};
use askama::Template;
use axum::Json;
use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Serialize;

#[derive(Template)]
#[template(path = "admin.html")]
struct AdminTemplate;

fn content(content_type: &'static str, body: String) -> Response {
    (
        [
            ("content-type", content_type),
            ("cache-control", "private, no-store"),
            ("x-content-type-options", "nosniff"),
            ("referrer-policy", "no-referrer"),
            (
                "content-security-policy",
                "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
            ),
        ],
        body,
    )
        .into_response()
}

pub async fn admin_get() -> Response {
    match AdminTemplate.render() {
        Ok(html) => content("text/html; charset=utf-8", html),
        Err(error) => {
            tracing::error!(?error, "failed to render admin");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub async fn stylesheet() -> Response {
    content("text/css; charset=utf-8", include_str!("../../templates/admin.css").into())
}

pub async fn javascript() -> Response {
    content("text/javascript; charset=utf-8", include_str!("../../templates/admin.js").into())
}

fn json_response<T: Serialize>(value: Result<T, AdminError>) -> Response {
    let mut response = match value {
        Ok(value) => Json(value).into_response(),
        Err(AdminError::InvalidQuery) => (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error":"invalid_query"}))).into_response(),
        Err(AdminError::Unavailable) => (StatusCode::SERVICE_UNAVAILABLE, Json(serde_json::json!({"error":"unavailable"}))).into_response(),
    };
    response.headers_mut().insert("cache-control", "private, no-store".parse().unwrap());
    response.headers_mut().insert("x-content-type-options", "nosniff".parse().unwrap());
    response
}

pub async fn activities<E: AdminProvider>(State(state): State<E>, Query(query): Query<AdminQuery>) -> Response {
    if let Err(error) = query.validate() {
        return json_response::<()>(Err(error));
    }
    json_response(state.admin_activities(query).await)
}

pub async fn followers<E: AdminProvider>(State(state): State<E>, Query(query): Query<AdminQuery>) -> Response {
    if let Err(error) = query.validate() {
        return json_response::<()>(Err(error));
    }
    json_response(state.admin_followers(query).await)
}

pub async fn catalog<E: AdminProvider>(State(state): State<E>) -> Response {
    json_response(state.admin_catalog().await)
}
