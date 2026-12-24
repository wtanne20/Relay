//! A scripted stand-in for llama-server, used by the integration tests and by
//! `cargo run --example mock_llama` to try Relay without a GPU.
//!
//! It implements GET /health and a streaming POST /v1/chat/completions that
//! emits OpenAI-style SSE chunks, including fragmented tool-call deltas.
//!
//! Behaviour, based on the last message:
//! - tool result  -> a short final answer
//! - user text mentioning "hello.txt" -> write_file(hello.txt, "hi")
//! - user text starting with "run:"   -> run_command(<rest>)
//! - user text "tool:<name> <json>"   -> calls <name> with <json> as arguments;
//!   each further line "tool:<name> <json>" is called after the one before
//! - user text containing "slow"      -> streams text slowly (for stop tests)
//! - user text containing "steer me"  -> a reply that takes about a second
//! - user text containing "write code" -> slowly writes a longer app.py
//! - user text containing "edit code"  -> slowly edits app.py
//! - a chat with a user text starting "loop:" -> list_dir(".") every time,
//!   until Relay asks it to stop working, then a short answer
//! - anything else                    -> echoes the prompt
//! - a non-streaming request          -> a chat title, or a summary when
//!   Relay asks for one, or a task's notification line, or a task
//!   leader's review verdict (fail when the evidence says "MOCK_FAIL")
//! - in a task leader's worker chat, a tool result -> the report tool,
//!   then (after the report) a short final answer
//!
//! Streams end with a usage chunk counting a token per 3 bytes of messages,
//! and with `ctx_tokens` set, longer requests are refused the way
//! llama-server refuses them.

#![allow(dead_code)]

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::Router;
use axum::body::Body;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use serde_json::{Value, json};

#[derive(Clone, Default)]
pub struct MockOptions {
    /// /health returns 503 for this long after start (simulates model load).
    pub load_ms: u64,
    /// Refuse prompts longer than this many tokens (0 = no limit).
    pub ctx_tokens: u64,
}

struct MockState {
    started: Instant,
    load: Duration,
    requests: AtomicU64,
    ctx: u64,
}

pub fn router(opts: MockOptions) -> Router {
    let state = Arc::new(MockState {
        started: Instant::now(),
        load: Duration::from_millis(opts.load_ms),
        requests: AtomicU64::new(0),
        ctx: opts.ctx_tokens,
    });
    Router::new()
        .route("/health", get(health))
        .route("/v1/chat/completions", post(chat))
        .with_state(state)
}

pub async fn serve(listener: tokio::net::TcpListener, opts: MockOptions) {
    let _ = axum::serve(listener, router(opts)).await;
}

async fn health(State(s): State<Arc<MockState>>) -> Response {
    if s.started.elapsed() < s.load {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(json!({"error": {"message": "Loading model"}})),
        )
            .into_response();
    }
    axum::Json(json!({"status": "ok"})).into_response()
}

fn chunk(delta: Value, finish: Option<&str>) -> String {
    let v = json!({
        "id": "chatcmpl-mock",
        "object": "chat.completion.chunk",
        "model": "mock",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    });
    format!("data: {v}\n\n")
}

fn tool_call_chunks(id: &str, name: &str, args: &Value) -> Vec<String> {
    let args = args.to_string();
    let mid = args.len() / 2;
    let mid = (mid..args.len())
        .find(|i| args.is_char_boundary(*i))
        .unwrap_or(args.len());
    vec![
        chunk(json!({"content": format!("Calling {name}.")}), None),
        chunk(
            json!({"tool_calls": [{"index": 0, "id": id, "type": "function", "function": {"name": name, "arguments": ""}}]}),
            None,
        ),
        chunk(
            json!({"tool_calls": [{"index": 0, "function": {"arguments": &args[..mid]}}]}),
            None,
        ),
        chunk(
            json!({"tool_calls": [{"index": 0, "function": {"arguments": &args[mid..]}}]}),
            None,
        ),
        chunk(json!({}), Some("tool_calls")),
    ]
}

fn text_chunks(text: &str) -> Vec<String> {
    let mut out: Vec<String> = text
        .split_inclusive(' ')
        .map(|w| chunk(json!({"content": w}), None))
        .collect();
    out.push(chunk(json!({}), Some("stop")));
    out
}

async fn chat(State(s): State<Arc<MockState>>, axum::Json(body): axum::Json<Value>) -> Response {
    let n = s.requests.fetch_add(1, Ordering::SeqCst);
    let tokens = serde_json::to_string(&body["messages"])
        .map(|t| t.len())
        .unwrap_or(0) as u64
        / 3;
    if s.ctx > 0 && tokens > s.ctx {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(json!({"error": {"code": 400, "message": format!("request ({tokens} tokens) exceeds the available context size ({} tokens), try increasing it", s.ctx), "type": "exceed_context_size_error"}})),
        )
            .into_response();
    }
    let system = body["messages"][0]["content"].as_str().unwrap_or("");
    if system.starts_with("You keep the running summary") {
        let input = body["messages"][1]["content"].as_str().unwrap_or("");
        let users = input.matches("USER:").count();
        return axum::Json(json!({
            "choices": [{"message": {"role": "assistant", "content": format!("## Goal\nMock summary covering {users} user messages.")}}]
        }))
        .into_response();
    }
    if system.starts_with("You write the text of a phone notification") {
        return axum::Json(json!({
            "choices": [{"message": {"role": "assistant", "content": "\"Mock task summary: all done.\""}}]
        }))
        .into_response();
    }
    if body.pointer("/response_format/type").and_then(Value::as_str) == Some("json_schema") {
        let evidence = body["messages"][1]["content"].as_str().unwrap_or("");
        let verdict = if evidence.contains("MOCK_FAIL") {
            json!({"verdict": "fail", "reason": "Mock review: the file says MOCK_FAIL."})
        } else {
            json!({"verdict": "pass", "reason": "Mock review: the work matches the user's words."})
        };
        return axum::Json(json!({
            "choices": [{"message": {"role": "assistant", "content": verdict.to_string()}}]
        }))
        .into_response();
    }
    if body.get("stream").and_then(Value::as_bool) != Some(true) {
        // Otherwise Relay's only non-streaming request is the chat title.
        return axum::Json(json!({
            "choices": [{"message": {"role": "assistant", "content": "\"Mock chat title.\""}}]
        }))
        .into_response();
    }
    let system = body["messages"][0]["content"].as_str().unwrap_or("");
    // Plain chats send no tools; agent chats must.
    if !system.contains("This is a plain chat")
        && body
            .get("tools")
            .and_then(Value::as_array)
            .is_none_or(|t| t.is_empty())
    {
        return (StatusCode::BAD_REQUEST, "expected tool definitions").into_response();
    }
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let last = messages.last().cloned().unwrap_or(Value::Null);
    let role = last.get("role").and_then(Value::as_str).unwrap_or("");
    // Pictures come as content parts; the mock says how many it got.
    let pictures = last
        .get("content")
        .and_then(Value::as_array)
        .map(|parts| {
            parts
                .iter()
                .filter(|p| {
                    p.pointer("/image_url/url")
                        .and_then(Value::as_str)
                        .is_some_and(|u| u.starts_with("data:image/"))
                })
                .count()
        })
        .unwrap_or(0);
    let content = match last.get("content") {
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" "),
        Some(v) => v.as_str().unwrap_or("").to_string(),
        None => String::new(),
    };
    let content = if pictures > 0 {
        format!("[{pictures} picture(s)] {content}")
    } else {
        content
    };

    let mut delay = Duration::from_millis(5);
    let mut chunks = vec![chunk(json!({"role": "assistant", "content": null}), None)];
    let worker = system.contains("# You are a worker");
    let last_tool = messages
        .iter()
        .rev()
        .find(|m| m["role"] == "assistant")
        .and_then(|m| m.pointer("/tool_calls/0/function/name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    // A task leader given a plain request plans two steps up front, then
    // delegates them: one that a worker can do (hello.txt) and one it
    // can't (it never reports), then sums up. Prompts starting with "tool:" are left to the tests.
    let last_user = messages
        .iter()
        .rposition(|m| m["role"] == "user")
        .unwrap_or(0);
    let user_text = messages
        .get(last_user)
        .and_then(|m| m["content"].as_str())
        .unwrap_or("")
        .to_string();
    let leading = system.contains("# You are this project's task leader")
        && !user_text.starts_with("tool:")
        && !user_text.starts_with("(Relay)");
    let delegated = messages[last_user..]
        .iter()
        .filter(|m| m["role"] == "tool")
        .count();
    let edit = user_text.to_lowercase().starts_with("change");
    // A model stuck in a loop: lists the folder again and again for as long
    // as it is offered tools.
    let looping = messages
        .iter()
        .any(|m| m["role"] == "user" && m["content"].as_str().is_some_and(|c| c.starts_with("loop:")));
    // "browse": a model that looks around before it answers, many reads in a
    // row, for trying how runs of the same step show in the chat.
    let browsing = !leading && user_text.to_lowercase().starts_with("browse");
    const BROWSE: &[(&str, &str)] = &[
        ("list_dir", "."),
        ("list_dir", "src"),
        ("read_file", "src/App.tsx"),
        ("read_file", "src/types.ts"),
        ("read_file", "src/data/units.ts"),
        ("read_file", "src/data/factions.ts"),
        ("read_file", "src/data/weapons.ts"),
        ("read_file", "src/store/armyStore.ts"),
        ("read_file", "src/hooks/usePoints.ts"),
        ("read_file", "src/components/ArmyList.tsx"),
        ("read_file", "src/components/UnitRow.tsx"),
        ("read_file", "src/screens/ArmyScreen.tsx"),
        ("read_file", "src/utils/points.ts"),
        ("read_file", "src/components/UnitCard.tsx"),
        ("fetch_url", "https://reactnative.dev/docs/flatlist"),
        ("fetch_url", "https://reactnative.dev/docs/sectionlist"),
        ("fetch_url", "https://docs.expo.dev/router/introduction"),
    ];
    if browsing && delegated < BROWSE.len() {
        delay = Duration::from_millis(150);
        let (name, arg) = BROWSE[delegated];
        let args = if name == "fetch_url" { json!({"url": arg}) } else { json!({"path": arg}) };
        // Like most models, no text between the calls.
        chunks.extend(tool_call_chunks(&format!("call_{n}"), name, &args).into_iter().skip(1));
    } else if browsing {
        chunks.extend(text_chunks("I've looked through the project. A roster screen fits best next to ArmyScreen, using `unitCost` from points.ts."));
    } else if looping && !user_text.starts_with("(Relay) Stop working") {
        chunks.extend(tool_call_chunks(&format!("call_{n}"), "list_dir", &json!({"path": "."})));
    } else if looping {
        chunks.extend(text_chunks("Wrapped up: the folder listing never changed."));
    } else if leading && edit && delegated == 0 {
        let quote: String = user_text.split(['.', '\n']).next().unwrap_or("").trim().chars().take(200).collect();
        chunks.push(chunk(json!({"reasoning_content": "Step 1 made hello.txt, so its worker carries on."}), None));
        chunks.extend(tool_call_chunks(
            &format!("call_{n}"),
            "delegate",
            &json!({
                "goal": "Change hello.txt so it says hi there instead of hi.",
                "files": ["hello.txt"],
                "user_words": [quote],
                "constraints": [],
                "continue_step": 1,
                "done_when": [{"kind": "file_contains", "path": "hello.txt", "text": "hi"}]
            }),
        ));
    } else if leading && edit {
        chunks.extend(text_chunks("Done: step 1's worker updated hello.txt in the same chat, and it passed the checks and the review."));
    } else if leading && delegated == 0 {
        chunks.push(chunk(json!({"reasoning_content": "Two steps: the file, then a README."}), None));
        chunks.extend(tool_call_chunks(
            &format!("call_{n}"),
            "plan",
            &json!({"steps": ["Create hello.txt containing the word hi", "Write README.md explaining what hello.txt is for"]}),
        ));
    } else if leading && delegated < 3 {
        let quote: String = user_text.split(['.', '\n']).next().unwrap_or("").trim().chars().take(200).collect();
        let brief = if delegated == 1 {
            json!({
                "goal": "Create hello.txt in the project folder containing the word hi.",
                "files": [],
                "user_words": [quote],
                "constraints": ["Change no other files."],
                "done_when": [
                    {"kind": "file_exists", "path": "hello.txt"},
                    {"kind": "file_contains", "path": "hello.txt", "text": "hi"}
                ]
            })
        } else {
            json!({
                "goal": "Write README.md explaining what hello.txt is for, in two sentences.",
                "files": [],
                "user_words": [quote],
                "constraints": [],
                "done_when": [{"kind": "file_contains", "path": "README.md", "text": "hello.txt"}]
            })
        };
        chunks.push(chunk(json!({"reasoning_content": "Next step goes to a worker."}), None));
        chunks.extend(tool_call_chunks(&format!("call_{n}"), "delegate", &brief));
    } else if leading {
        chunks.extend(text_chunks(
            "Here's where things stand:\n\n- **hello.txt**: done. It says hi, and it passed Relay's checks and the review.\n- **README.md**: not done. The worker said it was finished, but Relay's check found no README.md, so I didn't count it.\n\nWant me to try the README again as a smaller step?",
        ));
    } else if let Some(line) = (role == "tool" && user_text.starts_with("tool:"))
        .then(|| user_text.lines().filter(|l| l.starts_with("tool:")).nth(delegated))
        .flatten()
    {
        // The next scripted call of a "tool:" prompt.
        let rest = &line["tool:".len()..];
        let (name, args) = rest.trim().split_once(' ').unwrap_or((rest.trim(), "{}"));
        let args: Value = serde_json::from_str(args).unwrap_or_else(|_| json!({}));
        chunks.extend(tool_call_chunks(&format!("call_{n}"), name, &args));
    } else if role == "tool" && worker && last_tool != "report" {
        let changed: Vec<String> = messages
            .iter()
            .filter_map(|m| m.pointer("/tool_calls/0/function"))
            .filter(|f| f["name"] == "write_file")
            .filter_map(|f| serde_json::from_str::<Value>(f["arguments"].as_str().unwrap_or("")).ok())
            .filter_map(|a| a["path"].as_str().map(str::to_string))
            .collect();
        chunks.extend(tool_call_chunks(
            &format!("call_{n}"),
            "report",
            &json!({"status": "done", "changed_files": changed, "summary": "Wrote the file the task asked for.", "uncertain": []}),
        ));
    } else if role == "tool" {
        let first = content.lines().next().unwrap_or("").to_string();
        chunks.push(chunk(
            json!({"reasoning_content": "The tool finished."}),
            None,
        ));
        chunks.extend(text_chunks(&format!("Done. Tool said: {first}")));
    } else {
        let lower = content.to_lowercase();
        if let Some(rest) = content.strip_prefix("tool:") {
            let rest = rest.lines().next().unwrap_or("");
            let (name, args) = rest.trim().split_once(' ').unwrap_or((rest.trim(), "{}"));
            let args: Value = serde_json::from_str(args).unwrap_or_else(|_| json!({}));
            chunks.extend(tool_call_chunks(&format!("call_{n}"), name, &args));
        } else if lower.contains("hello.txt") {
            chunks.push(chunk(
                json!({"reasoning_content": "I should create the file."}),
                None,
            ));
            chunks.extend(tool_call_chunks(
                &format!("call_{n}"),
                "write_file",
                &json!({"path": "hello.txt", "content": "hi"}),
            ));
        } else if let Some(q) = content.strip_prefix("docs:") {
            chunks.extend(tool_call_chunks(
                &format!("call_{n}"),
                "search_documents",
                &json!({"query": q.trim()}),
            ));
        } else if let Some(rest) = content.strip_prefix("tool:") {
            let rest = rest.lines().next().unwrap_or("");
            let (name, args) = rest.trim().split_once(' ').unwrap_or((rest.trim(), "{}"));
            let args: Value = serde_json::from_str(args).unwrap_or_else(|_| json!({}));
            chunks.extend(tool_call_chunks(&format!("call_{n}"), name, &args));
        } else if let Some(cmd) = content.strip_prefix("run:") {
            chunks.extend(tool_call_chunks(
                &format!("call_{n}"),
                "run_command",
                &json!({"command": cmd.trim()}),
            ));
        } else if lower.contains("write code") || lower.contains("edit code") {
            delay = Duration::from_millis(30);
            let (name, args) = if lower.contains("edit code") {
                (
                    "edit_file",
                    json!({"path": "app.py", "old_text": "def greet(name):\n    return f\"Hello, {name}!\"\n", "new_text": "def greet(name, excited=False):\n    mark = \"!\" if excited else \".\"\n    return f\"Hello, {name}{mark}\"\n"}),
                )
            } else {
                let body: String = (1..=40)
                    .map(|i| format!("def step_{i}(x):\n    \"\"\"Step {i} of the pipeline.\"\"\"\n    return x + {i}\n\n"))
                    .collect();
                (
                    "write_file",
                    json!({"path": "app.py", "content": format!("def greet(name):\n    return f\"Hello, {{name}}!\"\n\n{body}")}),
                )
            };
            chunks.push(chunk(json!({"content": "Writing the code now."}), None));
            chunks.push(chunk(
                json!({"tool_calls": [{"index": 0, "id": format!("call_{n}"), "type": "function", "function": {"name": name, "arguments": ""}}]}),
                None,
            ));
            let text = args.to_string();
            let mut piece = String::new();
            for c in text.chars() {
                piece.push(c);
                if piece.len() >= 12 {
                    chunks.push(chunk(json!({"tool_calls": [{"index": 0, "function": {"arguments": std::mem::take(&mut piece)}}]}), None));
                }
            }
            if !piece.is_empty() {
                chunks.push(chunk(
                    json!({"tool_calls": [{"index": 0, "function": {"arguments": piece}}]}),
                    None,
                ));
            }
            chunks.push(chunk(json!({}), Some("tool_calls")));
        } else if lower.contains("which reply style") {
            // Says which formatting instructions it was given.
            let style = if system.contains("# Voice conversation")
                && !system.contains("# How to format answers")
            {
                "spoken"
            } else {
                "written"
            };
            chunks.extend(text_chunks(&format!("Style: {style}")));
        } else if lower.contains("steer me") {
            // Long enough to send a message while it's being written.
            delay = Duration::from_millis(100);
            chunks.extend(text_chunks("Working on it, one careful step at a time."));
        } else if lower.contains("formatted answer") {
            // A Markdown reply, for trying out how answers stream in.
            delay = Duration::from_millis(35);
            chunks.push(chunk(json!({"reasoning_content": "Lay it out with a list and some code."}), None));
            chunks.extend(text_chunks(concat!(
                "Here's how **streaming** works in Relay.\n\n",
                "## The steps\n\n",
                "1. The model sends a few tokens at a time.\n",
                "2. Relay forwards them over the WebSocket.\n",
                "3. The app shows them at an even pace, already formatted.\n\n",
                "A quick example:\n\n",
                "```python\ndef greet(name):\n    return f\"Hello, {name}!\"\n```\n\n",
                "That's all: see [the API notes](https://example.com/api) for the event names, ",
                "and use `text_delta` for the text itself."
            )));
        } else if lower.contains("slow") {
            delay = Duration::from_millis(200);
            chunks.extend(text_chunks(&"word ".repeat(200)));
        } else {
            chunks.push(chunk(json!({"reasoning_content": "Echo."}), None));
            chunks.extend(text_chunks(&format!("You said: {content}")));
        }
    }
    chunks.push(format!(
        "data: {}\n\n",
        json!({
            "choices": [],
            "usage": {"prompt_tokens": tokens, "completion_tokens": 10},
            "timings": {"prompt_n": tokens, "prompt_per_second": 500.0, "predicted_n": 10, "predicted_per_second": 40.0}
        })
    ));
    chunks.push("data: [DONE]\n\n".to_string());

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(4);
    tokio::spawn(async move {
        for c in chunks {
            tokio::time::sleep(delay).await;
            if tx.send(Ok(c)).await.is_err() {
                return; // client went away (e.g. task stopped)
            }
        }
    });
    let stream = ReceiverStream(rx);
    Response::builder()
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Minimal mpsc -> Stream adapter (avoids a dependency on tokio-stream).
struct ReceiverStream(tokio::sync::mpsc::Receiver<Result<String, std::io::Error>>);

impl futures_core::Stream for ReceiverStream {
    type Item = Result<String, std::io::Error>;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}
