//! Desktop notifications: the same notices the phone gets (a chat finished,
//! needs approval, or the agent sent an update or a question with its
//! notify tool), shown while the Relay window is closed to the tray, hidden
//! behind other windows or minimized. The window itself shows them in the
//! chat when it's in front.
//!
//! It checks the brain's notice log (`GET /notices`) every few seconds over
//! the same connection the window uses, so it works on the brain and on
//! linked computers alike.

use std::time::{Duration, Instant};

use relay::notify::{UpdateThrottle, toast};
use relay::tasks::Notice;
use serde::Deserialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::Desktop;

const EVERY: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
struct Notices {
    #[serde(default)]
    notices: Vec<Notice>,
    last_id: i64,
}

/// Runs for the life of the app.
pub async fn watch(app: AppHandle) {
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap_or_default();
    let mut throttle = UpdateThrottle::default();
    // Where we're reading from, and the newest notice seen there.
    let mut from: Option<(String, i64)> = None;
    loop {
        tokio::time::sleep(EVERY).await;
        let conn = app
            .state::<Desktop>()
            .connection
            .lock()
            .ok()
            .and_then(|c| c.clone());
        let Some(conn) = conn else { continue };
        let after = from.as_ref().filter(|(url, _)| *url == conn.url).map(|(_, id)| *id);
        // The first look only learns where the log is, so old news stays old.
        let query = match after {
            Some(id) => format!("?after={id}&limit=50"),
            None => String::new(),
        };
        let res = http
            .get(format!("{}/notices{query}", conn.url.trim_end_matches('/')))
            .bearer_auth(&conn.token)
            .send()
            .await;
        let page: Notices = match res {
            Ok(r) if r.status().is_success() => match r.json().await {
                Ok(p) => p,
                Err(_) => continue,
            },
            // An older brain without notices, or out of reach: try later.
            _ => continue,
        };
        let newest = page.notices.iter().map(|n| n.id).max().unwrap_or(page.last_id).max(after.unwrap_or(0));
        from = Some((conn.url.clone(), newest));
        if after.is_none() || in_front(&app) {
            continue;
        }
        let now = Instant::now();
        for n in &page.notices {
            // Updates that a later notice about the same chat makes stale.
            if n.status == "update" && page.notices.iter().any(|m| m.id > n.id && m.session_id == n.session_id) {
                continue;
            }
            if !throttle.allow(n, now) {
                continue;
            }
            if let Some((title, body)) = toast(n)
                && let Err(e) = app.notification().builder().title(title).body(body).show()
            {
                tracing::warn!("could not show a notification: {e}");
            }
        }
    }
}

/// Whether the Relay window is open and in front (then the chat shows it).
fn in_front(app: &AppHandle) -> bool {
    app.get_webview_window("main").is_some_and(|w| {
        w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) && !w.is_minimized().unwrap_or(false)
    })
}
