use crate::WorkerState;
use fblog_system_core::traits::{ArticleNewReaction, ArticleProvider, Env, UserProvider};
use serde_json::json;
use std::collections::HashSet;

pub async fn run_all_tests(state: WorkerState) {
    test_basic_methods(&state).await;
    test_env_trait_methods(&state).await;
    test_article_provider_methods(&state).await;
    test_user_provider_methods(&state).await;
    test_reaction_methods(&state).await;
    test_admin_read_model(&state).await;
}

async fn test_admin_read_model(state: &WorkerState) {
    use fblog_system_core::admin::{ActivityQuery, AdminProvider, FollowerQuery};
    assert!(serde_json::from_value::<ActivityQuery>(json!({})).is_err());
    // Seed only the original R2 layout, without going through ingestion or a backfill.
    let slug = "admin/nested";
    for i in 0..25 {
        let id = format!("https://admin.test/comments/{i:02}");
        let body = json!({"id":id, "author_id":"https://admin.test/users/alice", "created_at":state.timestamp_now(),
            "proceed_at":state.timestamp_now(), "content":"<p>Existing comment</p>", "raw":"{}"})
        .to_string();
        state.r2().put(format!("comments/{slug}/{id}"), body.clone()).execute().await.unwrap();
        state.r2().put(format!("comments/{slug}/{id}"), body).execute().await.unwrap();
    }
    // Child slugs share the R2 prefix but must not leak into this article.
    for i in 0..21 {
        let id = format!("https://admin.test/child/{i:02}");
        let body = json!({"id":id, "author_id":"https://admin.test/users/alice", "created_at":state.timestamp_now(),
            "proceed_at":state.timestamp_now(), "content":"Wrong article", "raw":"{}"})
        .to_string();
        state.r2().put(format!("comments/{slug}/child/{id}"), body).execute().await.unwrap();
    }
    state
        .r2()
        .put(format!("comments/{slug}/!invalid"), "not JSON".to_owned())
        .execute()
        .await
        .unwrap();
    let mut params = json!({"article": slug});
    let mut ids = HashSet::new();
    let mut skipped = 0;
    let mut requests = 0;
    loop {
        let page = state.admin_activities(serde_json::from_value(params.clone()).unwrap()).await.unwrap();
        assert!(page.total.is_none());
        assert!(page.scanned <= 20);
        assert!(page.items.iter().all(|item| item.article == slug && !item.unavailable));
        for item in page.items {
            assert!(ids.insert(item.id));
        }
        skipped += page.skipped;
        requests += 1;
        if requests == 1 {
            assert!(ids.is_empty());
            assert!(page.next_cursor.is_some());
        }
        let Some(cursor) = page.next_cursor else {
            break;
        };
        params["cursor"] = cursor.into();
        assert!(requests < 10);
    }
    assert_eq!(ids.len(), 25);
    assert_eq!(skipped, 1);
    assert!(requests > 1);

    let query: ActivityQuery = serde_json::from_value(json!({"article":"article1", "kind":"reaction"})).unwrap();
    // The preceding test leaves a public counter of zero, but one active reaction.
    let page = state.admin_activities(query.clone()).await.unwrap();
    assert_eq!(page.total, Some(1));
    assert_eq!(page.items.len(), 1);
    assert!(!page.items[0].unavailable);
    state.remove_reaction_by("article1", "https://actor2.test/users/actor2").await;
    assert_eq!(state.admin_activities(query.clone()).await.unwrap().total, Some(0));
    worker::query!(
        state.db.as_ref(),
        "INSERT INTO reaction_actors VALUES ('article1', 'https://admin.test/missing', 'missing')"
    )
    .run()
    .await
    .unwrap();
    let missing = state.admin_activities(query).await.unwrap();
    assert_eq!(missing.total, Some(1));
    assert!(missing.items[0].unavailable);
    assert!(missing.items[0].received_at.is_none());

    for author in ["user1", "user2", "user1"] {
        state
            .add_follower(author, "https://admin.test/users/alice", "https://admin.test/inbox", "admin-follow")
            .await;
    }
    let followers = state
        .admin_followers(serde_json::from_value(json!({"search":"admin.test"})).unwrap())
        .await
        .unwrap();
    assert_eq!(followers.total, 1);
    assert_eq!(followers.items[0].authors, ["user1", "user2"]);
    let first = state
        .admin_followers(serde_json::from_value::<FollowerQuery>(json!({})).unwrap())
        .await
        .unwrap();
    assert_eq!(first.items.len(), 20);
    let second = state
        .admin_followers(serde_json::from_value(json!({"cursor":first.next_cursor.as_ref().unwrap()})).unwrap())
        .await
        .unwrap();
    assert!(
        second
            .items
            .iter()
            .all(|row| first.items.iter().all(|earlier| row.actor != earlier.actor))
    );
}

async fn test_basic_methods(state: &WorkerState) {
    state.assets();
    state.r2();
}

async fn test_env_trait_methods(state: &WorkerState) {
    assert_eq!(state.url().to_string(), "https://local.test");
    state.signing_key();
}

async fn test_article_provider_methods(state: &WorkerState) {
    // Test exists_article
    assert!(state.exists_article("article1").await);
    assert!(!state.exists_article("non_existent_article").await);

    // Test get_article_html
    let article_html = state.get_article_html("article1").await;
    assert!(article_html.is_some());
    let non_existent_article_html = state.get_article_html("non_existent_article").await;
    assert!(non_existent_article_html.is_none());

    // Test get_article_ap
    let article_ap = state.get_article_ap("article1").await;
    assert!(article_ap.is_some());
    let non_existent_article_ap = state.get_article_ap("non_existent_article").await;
    assert!(non_existent_article_ap.is_none());

    // Test get_author_id
    let author_id = state.get_author_id("article1").await;
    assert!(author_id.is_some());
    let non_existent_author_id = state.get_author_id("non_existent_article").await;
    assert!(non_existent_author_id.is_none());

    // Test nested article paths
    let nested_article_html = state.get_article_html("dir0/dir1/dir2/4th-article").await;
    assert!(nested_article_html.is_some());
}

async fn test_user_provider_methods(state: &WorkerState) {
    // Test exists_user
    assert!(state.exists_user("user1").await);
    assert!(state.exists_user("user2").await);
    assert!(!state.exists_user("non_existent_user").await);

    // Test get_user_html
    let user_html = state.get_user_html("user1").await;
    assert!(user_html.is_some());
    let non_existent_user_html = state.get_user_html("non_existent_user").await;
    assert!(non_existent_user_html.is_none());

    // Test get_user_ap
    let user_ap = state.get_user_ap("user1").await;
    assert!(user_ap.is_some());
    let non_existent_user_ap = state.get_user_ap("non_existent_user").await;
    assert!(non_existent_user_ap.is_none());

    let username = "user1";
    let mut expect_all_followers_inbox = HashSet::new();

    for c in 'a'..='z' {
        let follower_id1 = format!("https://{c}.test/user1");
        let inbox_url = format!("https://{c}.test/inbox");
        let event_id = format!("https://{c}.test/follow/event-1");
        state.add_follower("user1", &follower_id1, &inbox_url, &event_id).await;

        let follower_id2 = format!("https://{c}.test/user2");
        let event_id = format!("https://{c}.test/follow/event-2");
        state.add_follower("user1", &follower_id2, &inbox_url, &event_id).await;

        expect_all_followers_inbox.insert(inbox_url);
    }

    let mut actual_all_followers_inbox = HashSet::new();
    let mut last_inbox = String::new();
    loop {
        let (inboxes, next_last_inbox) = state.get_followers_inbox_batch(username, &last_inbox).await;
        if inboxes.is_empty() {
            break;
        } else {
            actual_all_followers_inbox.extend(inboxes.iter().cloned());
            last_inbox = next_last_inbox;
        }
    }

    assert_eq!(actual_all_followers_inbox, expect_all_followers_inbox);
}

async fn test_reaction_methods(state: &WorkerState) {
    // initial count should be zero
    assert_eq!(state.reaction_count("article1").await, 0);

    // add first reaction
    let event_id1 = "https://actor1.test/events/reaction-1";
    let actor_id1 = "https://actor1.test/users/actor1";
    let raw1 = serde_json::to_string(&json!({
        "@context": "https://www.w3.org/ns/activitystreams",
        "id": event_id1,
        "type": "Like",
        "actor": actor_id1,
        "object": format!("{}/articles/{}", state.url(), "article1"),
        "content": "👍"
    }))
    .unwrap();
    let reaction1 = ArticleNewReaction {
        id: event_id1.to_owned(),
        author_id: actor_id1.to_owned(),
        reaction: "👍".to_owned(),
        proceed_at: state.timestamp_now(),
        raw: raw1,
    };
    state.add_reaction("article1", reaction1).await;
    assert_eq!(state.reaction_count("article1").await, 1);

    // add second reaction by another actor
    let event_id2 = "https://actor2.test/events/reaction-2";
    let actor_id2 = "https://actor2.test/users/actor2";
    let raw2 = serde_json::to_string(&json!({
        "@context": "https://www.w3.org/ns/activitystreams",
        "id": event_id2,
        "type": "Like",
        "actor": actor_id2,
        "object": format!("{}/articles/{}", state.url(), "article1"),
        "content": "❤️"
    }))
    .unwrap();
    let reaction2 = ArticleNewReaction {
        id: event_id2.to_owned(),
        author_id: actor_id2.to_owned(),
        reaction: "❤️".to_owned(),
        proceed_at: state.timestamp_now(),
        raw: raw2,
    };
    state.add_reaction("article1", reaction2).await;
    assert_eq!(state.reaction_count("article1").await, 2);

    // remove reactions of actor1
    state.remove_reaction_by("article1", "https://actor1.test/users/actor1").await;
    assert_eq!(state.reaction_count("article1").await, 1);

    // removing again should not make count negative
    state.remove_reaction_by("article1", "https://actor1.test/users/actor1").await;
    assert_eq!(state.reaction_count("article1").await, 0);
}
