//! llama-server process management: launch, health polling, supervision with
//! bounded auto-restart, logging, and clean shutdown.

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot};

use crate::config::{ALL_GPU_LAYERS, LlamaConfig, SharedConfig};
use crate::gpu::Gpu;
use crate::setup::{self, Hardware};

const MAX_RESTARTS: usize = 3;
const RESTART_WINDOW: Duration = Duration::from_secs(5 * 60);
/// How often a loaded model is checked for being unused.
const IDLE_CHECK: Duration = Duration::from_secs(15);
/// llama-server output lines kept to explain a failed start.
const TAIL_LINES: usize = 40;

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ModelState {
    /// Not loaded, to leave the GPU free; it loads when a chat needs it.
    Idle,
    Starting,
    Ready,
    Error,
}

#[derive(Debug, Clone, Serialize)]
pub struct ModelStatus {
    pub state: ModelState,
    pub message: Option<String>,
    /// True if Relay found a llama-server already running and is using it.
    pub external: bool,
    pub pid: Option<u32>,
    pub port: u16,
    pub model_path: String,
    /// Unexpected exits in the last 5 minutes.
    pub recent_restarts: usize,
    pub since: String,
    /// 0..1 while downloading llama.cpp during first-run setup.
    pub progress: Option<f32>,
    /// Set when the model doesn't fully fit on the GPU at this context, so
    /// part of it runs from system memory and replies are slower.
    pub gpu_fit: Option<GpuFit>,
}

/// The model doesn't fully fit in VRAM: llama.cpp keeps some layers in
/// system memory. Found with llama-fit-params before each launch.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct GpuFit {
    /// Layers on the GPU; the rest run on the CPU from system memory.
    pub gpu_layers: u32,
    /// The context length the model was loaded with.
    pub context_size: u32,
    /// The largest context at which the whole model fits on the GPU, if any
    /// does (otherwise a smaller quant is the fix).
    pub fits_at_context: Option<u32>,
}

enum Cmd {
    Restart,
    /// Load the model if it isn't loaded.
    Wake,
    /// Unload the model now, freeing the GPU.
    Unload,
    Shutdown(oneshot::Sender<()>),
}

/// When the model was last needed, and how many tasks need it now.
struct Activity {
    holds: AtomicUsize,
    last_used: std::sync::Mutex<Instant>,
}

impl Activity {
    fn touch(&self) {
        *self.last_used.lock().unwrap_or_else(|e| e.into_inner()) = Instant::now();
    }

    /// True when no task needs the model and it hasn't been used for `after`.
    fn unused_for(&self, after: Duration) -> bool {
        self.holds.load(Ordering::SeqCst) == 0
            && self
                .last_used
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .elapsed()
                >= after
    }
}

/// Keeps the model loaded while it lives (one per running task).
pub struct ModelHold(Arc<Activity>);

impl Drop for ModelHold {
    fn drop(&mut self) {
        self.0.touch();
        self.0.holds.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone)]
pub struct ModelManager {
    status: Arc<RwLock<ModelStatus>>,
    tx: mpsc::Sender<Cmd>,
    activity: Arc<Activity>,
    /// How fast each model has written replies.
    speeds: Arc<crate::stats::Speeds>,
    /// Shared with the image model.
    gpu: Arc<Gpu>,
}

impl ModelManager {
    /// Starts the supervisor task and returns immediately.
    pub fn start(shared: Arc<SharedConfig>, hardware: Hardware) -> Self {
        Self::start_with_gpu(shared, hardware, Gpu::new())
    }

    /// Like [`ModelManager::start`], sharing the GPU with the image model.
    pub fn start_with_gpu(shared: Arc<SharedConfig>, hardware: Hardware, gpu: Arc<Gpu>) -> Self {
        let cfg = shared.get().llama;
        let (data_dir, logs_dir) = shared.read(|l| (l.data_dir.clone(), l.logs_dir()));
        let status = Arc::new(RwLock::new(ModelStatus {
            state: ModelState::Starting,
            message: None,
            external: false,
            pid: None,
            port: cfg.port,
            model_path: cfg.model_path.clone(),
            recent_restarts: 0,
            since: crate::db::now(),
            progress: None,
            gpu_fit: None,
        }));
        let (tx, rx) = mpsc::channel(16);
        let activity = Arc::new(Activity {
            holds: AtomicUsize::new(0),
            last_used: std::sync::Mutex::new(Instant::now()),
        });
        let sup = Supervisor {
            gpu: gpu.clone(),
            activity: activity.clone(),
            cfg,
            shared,
            hardware,
            data_dir,
            logs_dir,
            status: status.clone(),
            rx,
            http: reqwest::Client::new(),
            tail: Arc::default(),
            no_mtp: HashSet::new(),
            llama_updated_for: None,
        };
        tokio::spawn(sup.run());
        let this = Self {
            status,
            tx,
            activity,
            speeds: Arc::default(),
            gpu: gpu.clone(),
        };
        let stopper = this.clone();
        let busy = this.clone();
        gpu.set_chat_hooks(
            Arc::new(move || {
                let m = stopper.clone();
                Box::pin(async move { m.unload_and_wait().await })
            }),
            Arc::new(move || busy.in_use()),
        );
        this
    }

    /// Unloads the model and waits (up to 30 s) until llama-server stopped.
    pub async fn unload_and_wait(&self) {
        if !self.gpu.is_chat_loaded() {
            // Not running, but maybe waiting to load: keep it unloaded.
            let _ = self.tx.try_send(Cmd::Unload);
            return;
        }
        self.unload().await;
        let deadline = Instant::now() + Duration::from_secs(30);
        while self.gpu.is_chat_loaded() && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    pub fn gpu(&self) -> &Arc<Gpu> {
        &self.gpu
    }

    /// Writing speeds per model since Relay started.
    pub fn speeds(&self) -> &crate::stats::Speeds {
        &self.speeds
    }

    /// Notes that the model is wanted (a message was sent or Load pressed),
    /// and loads it if it was unloaded.
    pub fn wake(&self) {
        self.activity.touch();
        let idle = {
            let mut st = self.status.write().unwrap_or_else(|e| e.into_inner());
            let idle = st.state == ModelState::Idle;
            if idle {
                st.state = ModelState::Starting;
                st.since = crate::db::now();
                st.message = Some("Loading model".into());
            }
            idle
        };
        if idle {
            let _ = self.tx.try_send(Cmd::Wake);
        }
    }

    /// Keeps the model loaded until the returned value is dropped.
    pub fn hold(&self) -> ModelHold {
        self.activity.holds.fetch_add(1, Ordering::SeqCst);
        self.activity.touch();
        ModelHold(self.activity.clone())
    }

    /// Whether a task is using the model now.
    pub fn in_use(&self) -> bool {
        self.activity.holds.load(Ordering::SeqCst) > 0
    }

    /// Unloads the model now; it loads again when a chat needs it.
    pub async fn unload(&self) {
        let _ = self.tx.send(Cmd::Unload).await;
    }

    /// After a settings change: restarts a loaded model so the change takes
    /// effect. An unloaded one stays unloaded and uses it when it next loads.
    pub async fn settings_changed(&self) {
        if self.status().state != ModelState::Idle {
            self.restart().await;
        }
    }

    pub fn status(&self) -> ModelStatus {
        self.status
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn is_ready(&self) -> bool {
        self.status.read().unwrap_or_else(|e| e.into_inner()).state == ModelState::Ready
    }

    pub fn base_url(&self) -> String {
        let port = self.status.read().unwrap_or_else(|e| e.into_inner()).port;
        format!("http://127.0.0.1:{port}")
    }

    pub async fn restart(&self) {
        let _ = self.tx.send(Cmd::Restart).await;
    }

    /// Restarts llama-server on another model file (already saved to the
    /// config). Marks the model as loading right away, so a task waiting for
    /// it never talks to the old one.
    pub async fn switch_to(&self, path: &str) {
        {
            let mut st = self.status.write().unwrap_or_else(|e| e.into_inner());
            st.state = ModelState::Starting;
            st.since = crate::db::now();
            st.model_path = path.to_string();
            let name = std::path::Path::new(path)
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            st.message = Some(format!("Switching to {name}"));
        }
        self.restart().await;
    }

    /// Stops the child process (if Relay launched it) and waits for it to exit.
    pub async fn shutdown(&self) {
        let (ack_tx, ack_rx) = oneshot::channel();
        if self.tx.send(Cmd::Shutdown(ack_tx)).await.is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(15), ack_rx).await;
        }
    }
}

struct Supervisor {
    gpu: Arc<Gpu>,
    activity: Arc<Activity>,
    /// Snapshot taken at the start of each lifecycle.
    cfg: LlamaConfig,
    shared: Arc<SharedConfig>,
    hardware: Hardware,
    data_dir: PathBuf,
    logs_dir: PathBuf,
    status: Arc<RwLock<ModelStatus>>,
    rx: mpsc::Receiver<Cmd>,
    http: reqwest::Client,
    /// The last lines llama-server wrote, to say why a start failed.
    tail: Arc<std::sync::Mutex<VecDeque<String>>>,
    /// Models that turned out to have no MTP layers: an MTP --spec-type from
    /// the person's extra args is left out for them.
    no_mtp: HashSet<String>,
    /// The llama-server Relay already tried updating for a model it couldn't
    /// read, so a model no release supports doesn't download again and again.
    llama_updated_for: Option<PathBuf>,
}

enum Outcome {
    /// Child exited / failed to come up; counts toward the restart budget.
    Failed(String),
    /// This llama.cpp can't read the model (a newer model type or tokenizer).
    NeedsNewerLlama(String),
    /// MTP speculative decoding was asked for but the model has no MTP layers.
    NoMtpLayers,
    Restart,
    /// Unloaded because it wasn't used, or when asked.
    Unloaded,
    Shutdown(oneshot::Sender<()>),
}

impl Supervisor {
    /// How long the model may sit unused before it's unloaded; None keeps it.
    fn idle_after(&self) -> Option<Duration> {
        match self.shared.get().llama.idle_unload_minutes {
            0 => None,
            m => Some(Duration::from_secs(u64::from(m) * 60)),
        }
    }

    /// Waits, unloaded, until the model is needed. None means shut down.
    async fn wait_idle(&mut self) -> Option<()> {
        {
            let mut st = self.status.write().unwrap_or_else(|e| e.into_inner());
            if st.state != ModelState::Idle {
                st.since = crate::db::now();
            }
            st.state = ModelState::Idle;
            st.message = None;
            st.pid = None;
            st.external = false;
            st.progress = None;
        }
        tracing::info!("model: unloaded; it loads again when a chat needs it");
        loop {
            match self.rx.recv().await {
                Some(Cmd::Wake) | Some(Cmd::Restart) => return Some(()),
                Some(Cmd::Unload) => {}
                Some(Cmd::Shutdown(ack)) => {
                    let _ = ack.send(());
                    return None;
                }
                None => return None,
            }
        }
    }

    fn set(&self, state: ModelState, message: Option<String>, pid: Option<u32>, external: bool) {
        let mut s = self.status.write().unwrap_or_else(|e| e.into_inner());
        if s.state != state {
            s.since = crate::db::now();
        }
        s.state = state;
        s.message = message;
        s.pid = pid;
        s.external = external;
        s.progress = None;
        match state {
            ModelState::Error => {
                tracing::error!("model: {}", s.message.clone().unwrap_or_default())
            }
            _ => tracing::info!(
                "model: {:?} {}",
                state,
                s.message.clone().unwrap_or_default()
            ),
        }
    }

    fn health_url(&self) -> String {
        format!("http://127.0.0.1:{}/health", self.cfg.port)
    }

    async fn health_ok(&self) -> bool {
        matches!(
            self.http.get(self.health_url()).timeout(Duration::from_secs(3)).send().await,
            Ok(r) if r.status().is_success()
        )
    }

    /// Waits for an explicit restart after an error. None means shut down.
    async fn wait_restart(&mut self) -> Option<()> {
        loop {
            match self.rx.recv().await {
                Some(Cmd::Restart) => return Some(()),
                Some(Cmd::Wake) => {}
                Some(Cmd::Unload) => return self.wait_idle().await,
                Some(Cmd::Shutdown(ack)) => {
                    let _ = ack.send(());
                    return None;
                }
                None => return None,
            }
        }
    }

    /// The model needs a newer llama.cpp than the one installed. Downloads
    /// the latest release when Relay manages llama.cpp itself. True when a
    /// newer llama-server is now set up and the model should be tried again;
    /// otherwise the status says what's wrong.
    async fn update_llama(&mut self, detail: &str) -> bool {
        let exe = self.cfg.executable();
        let own = self.data_dir.join("llama.cpp");
        let managed = self.cfg.auto_setup && exe.starts_with(&own);
        let fail = |this: &Self, why: String| {
            this.set(
                ModelState::Error,
                Some(format!(
                    "This llama.cpp can't load this model yet ({detail}). {why}"
                )),
                None,
                false,
            );
            false
        };
        if !managed {
            return fail(
                self,
                format!(
                    "Update the llama-server at {} to a newer llama.cpp release, then restart the model.",
                    exe.display()
                ),
            );
        }
        if self.llama_updated_for.as_ref() == Some(&exe) {
            return fail(
                self,
                "Relay already has the newest llama.cpp release, so this model isn't supported yet. Pick another model, or try again after llama.cpp adds support.".into(),
            );
        }
        self.llama_updated_for = Some(exe.clone());
        self.set(
            ModelState::Starting,
            Some("This model needs a newer llama.cpp; updating it".into()),
            None,
            false,
        );
        tracing::info!(
            "updating llama.cpp for a model {} can't load: {detail}",
            exe.display()
        );
        let status = self.status.clone();
        let progress = move |msg: String, frac: Option<f32>| {
            let mut s = status.write().unwrap_or_else(|e| e.into_inner());
            s.message = Some(match frac {
                Some(f) if f < 1.0 => format!("{msg} ({:.0}%)", f * 100.0),
                _ => msg,
            });
            s.progress = frac;
        };
        let new = match setup::download_llama_server(&self.data_dir, &self.hardware, &progress)
            .await
        {
            Ok(p) => p,
            Err(e) => {
                return fail(
                    self,
                    format!("Updating llama.cpp failed: {e:#}. Restart the model to try again."),
                );
            }
        };
        if new == exe {
            return fail(
                self,
                "Relay already has the newest llama.cpp release, so this model isn't supported yet. Pick another model, or try again after llama.cpp adds support.".into(),
            );
        }
        let path = new.to_string_lossy().into_owned();
        tracing::info!("using llama-server at {path}");
        match self
            .shared
            .update(|c| c.llama.llama_server_path = path.clone())
        {
            Ok(c) => {
                self.cfg = c.llama;
                self.llama_updated_for = Some(new);
                true
            }
            Err(e) => fail(self, format!("Saving the new llama.cpp path failed: {e}")),
        }
    }

    async fn run(mut self) {
        let mut failures: VecDeque<Instant> = VecDeque::new();
        // With unloading on, nothing loads until a chat needs it.
        if self.idle_after().is_some() && self.wait_idle().await.is_none() {
            return;
        }
        loop {
            let outcome = self.run_once().await;
            self.gpu.chat_running(false);
            match outcome {
                Outcome::Unloaded => {
                    failures.clear();
                    self.status
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .recent_restarts = 0;
                    if self.wait_idle().await.is_none() {
                        return;
                    }
                }
                Outcome::Shutdown(ack) => {
                    let _ = ack.send(());
                    return;
                }
                Outcome::Restart => {
                    failures.clear();
                    self.status
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .recent_restarts = 0;
                }
                Outcome::NoMtpLayers => {
                    let model = self.cfg.model_path.clone();
                    if self.no_mtp.insert(model) {
                        tracing::warn!(
                            "model has no MTP layers; loading it again without MTP speculative decoding"
                        );
                        self.set(
                            ModelState::Starting,
                            Some("This model has no MTP layers; loading it without MTP speculative decoding".into()),
                            None,
                            false,
                        );
                    } else {
                        // Already left out and it still fails: stop here.
                        self.set(
                            ModelState::Error,
                            Some("llama-server needs MTP layers this model doesn't have. Remove the --spec-type option from llama-server's extra options in Settings, then restart the model.".into()),
                            None,
                            false,
                        );
                        if self.wait_restart().await.is_none() {
                            return;
                        }
                    }
                }
                Outcome::NeedsNewerLlama(detail) => {
                    if self.update_llama(&detail).await {
                        failures.clear();
                        continue;
                    }
                    if self.wait_restart().await.is_none() {
                        return;
                    }
                    failures.clear();
                    self.status
                        .write()
                        .unwrap_or_else(|e| e.into_inner())
                        .recent_restarts = 0;
                }
                Outcome::Failed(msg) => {
                    let now = Instant::now();
                    while failures
                        .front()
                        .is_some_and(|t| now.duration_since(*t) > RESTART_WINDOW)
                    {
                        failures.pop_front();
                    }
                    if failures.len() >= MAX_RESTARTS {
                        self.set(
                            ModelState::Error,
                            Some(format!(
                                "{msg}. Gave up after {MAX_RESTARTS} restarts in 5 minutes; use restart to try again."
                            )),
                            None,
                            false,
                        );
                        self.status
                            .write()
                            .unwrap_or_else(|e| e.into_inner())
                            .recent_restarts = failures.len();
                        if self.wait_restart().await.is_none() {
                            return;
                        }
                        failures.clear();
                        self.status
                            .write()
                            .unwrap_or_else(|e| e.into_inner())
                            .recent_restarts = 0;
                    } else {
                        failures.push_back(now);
                        self.status
                            .write()
                            .unwrap_or_else(|e| e.into_inner())
                            .recent_restarts = failures.len();
                        tracing::warn!(
                            "llama-server failed ({msg}); restarting ({}/{MAX_RESTARTS})",
                            failures.len()
                        );
                        self.set(
                            ModelState::Starting,
                            Some(format!("Restarting after failure: {msg}")),
                            None,
                            false,
                        );
                        tokio::time::sleep(Duration::from_secs(2)).await;
                    }
                }
            }
        }
    }

    /// One lifecycle: use an existing server or launch one, wait until ready,
    /// then supervise until it exits or a command arrives.
    async fn run_once(&mut self) -> Outcome {
        self.cfg = self.shared.get().llama;
        {
            let mut st = self.status.write().unwrap_or_else(|e| e.into_inner());
            st.port = self.cfg.port;
            st.model_path = self.cfg.model_path.clone();
        }
        self.set(ModelState::Starting, None, None, false);

        if self.health_ok().await {
            self.set(
                ModelState::Ready,
                Some("Using llama-server already running on this port".into()),
                None,
                true,
            );
            return self.watch_external().await;
        }

        if let Err(e) = self.ensure_setup().await {
            self.set(ModelState::Error, Some(format!("{e:#}")), None, false);
            return self.wait_command().await;
        }
        self.status
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .model_path = self.cfg.model_path.clone();

        // The image model may be on the GPU: wait for its picture, then stop it.
        if let Some(outcome) = self.claim_gpu().await {
            return outcome;
        }

        let mut child = match self.spawn().await {
            Ok(c) => c,
            Err(e) => {
                self.set(ModelState::Error, Some(format!("{e:#}")), None, false);
                // Configuration problems won't fix themselves; wait for a command.
                return self.wait_command().await;
            }
        };
        let pid = child.id();
        self.gpu.chat_running(true);
        self.set(
            ModelState::Starting,
            Some("Loading model".into()),
            pid,
            false,
        );

        // Wait for /health while watching the child and commands.
        let deadline =
            tokio::time::Instant::now() + Duration::from_secs(self.cfg.health_timeout_seconds);
        loop {
            tokio::select! {
                st = child.wait() => {
                    let code = st.map(|s| s.to_string()).unwrap_or_else(|e| e.to_string());
                    // Let the output pipes catch up with the last lines.
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let tail: Vec<String> = self
                        .tail
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .iter()
                        .cloned()
                        .collect();
                    return match startup_failure(&tail) {
                        StartupFailure::NeedsNewerLlama(d) => Outcome::NeedsNewerLlama(d),
                        StartupFailure::NoMtpLayers => Outcome::NoMtpLayers,
                        StartupFailure::Other(Some(line)) => Outcome::Failed(format!(
                            "llama-server exited during startup ({code}): {line}; see logs/llama-server.log"
                        )),
                        StartupFailure::Other(None) => Outcome::Failed(format!(
                            "llama-server exited during startup ({code}); see logs/llama-server.log"
                        )),
                    };
                }
                cmd = self.rx.recv() => {
                    if matches!(cmd, Some(Cmd::Wake)) {
                        continue;
                    }
                    kill(&mut child).await;
                    return cmd_outcome(cmd);
                }
                _ = tokio::time::sleep_until(deadline) => {
                    kill(&mut child).await;
                    return Outcome::Failed(format!(
                        "llama-server did not become healthy within {}s",
                        self.cfg.health_timeout_seconds
                    ));
                }
                _ = tokio::time::sleep(Duration::from_millis(1000)) => {
                    if self.health_ok().await {
                        break;
                    }
                }
            }
        }
        self.set(ModelState::Ready, None, pid, false);
        self.activity.touch();

        loop {
            tokio::select! {
                st = child.wait() => {
                    let code = st.map(|s| s.to_string()).unwrap_or_else(|e| e.to_string());
                    return Outcome::Failed(format!("llama-server exited unexpectedly ({code})"));
                }
                cmd = self.rx.recv() => {
                    if matches!(cmd, Some(Cmd::Wake)) {
                        continue;
                    }
                    kill(&mut child).await;
                    return cmd_outcome(cmd);
                }
                _ = tokio::time::sleep(IDLE_CHECK) => {
                    if let Some(after) = self.idle_after()
                        && self.activity.unused_for(after)
                    {
                        tracing::info!("model unused for {} min; unloading", after.as_secs() / 60);
                        kill(&mut child).await;
                        return Outcome::Unloaded;
                    }
                }
            }
        }
    }

    /// Takes the GPU from the image model. Some(outcome) if a command came
    /// first (an unload, restart or shutdown).
    async fn claim_gpu(&mut self) -> Option<Outcome> {
        let status = self.status.clone();
        let gpu = self.gpu.clone();
        let claim = gpu.claim_for_chat(move || {
            let mut s = status.write().unwrap_or_else(|e| e.into_inner());
            s.message = Some("Waiting for a picture to finish".into());
        });
        tokio::pin!(claim);
        loop {
            tokio::select! {
                _ = &mut claim => return None,
                cmd = self.rx.recv() => {
                    if matches!(cmd, Some(Cmd::Wake)) {
                        continue;
                    }
                    return Some(cmd_outcome(cmd));
                }
            }
        }
    }

    /// After an error that won't fix itself: waits for a command.
    async fn wait_command(&mut self) -> Outcome {
        loop {
            match self.rx.recv().await {
                Some(Cmd::Wake) => {}
                cmd => return cmd_outcome(cmd),
            }
        }
    }

    /// For a server Relay did not launch: poll health; report when it goes away.
    async fn watch_external(&mut self) -> Outcome {
        let mut misses = 0;
        loop {
            tokio::select! {
                cmd = self.rx.recv() => match cmd {
                    // Relay didn't start this server, so it can't unload it.
                    Some(Cmd::Wake) | Some(Cmd::Unload) => {}
                    cmd => return cmd_outcome(cmd),
                },
                _ = tokio::time::sleep(Duration::from_secs(10)) => {
                    if self.health_ok().await {
                        misses = 0;
                    } else {
                        misses += 1;
                        if misses >= 3 {
                            return Outcome::Failed("external llama-server stopped responding".into());
                        }
                    }
                }
            }
        }
    }

    /// First-run setup: find or download llama-server and pick a model when
    /// they aren't configured (only if `auto_setup` is on). Saves the result
    /// to config.toml.
    async fn ensure_setup(&mut self) -> Result<()> {
        if !self.cfg.auto_setup {
            return Ok(());
        }
        let exe = self.cfg.executable();
        let broken = exe.parent().is_some_and(setup::has_foreign_dlls);
        if broken {
            tracing::warn!(
                "{} has DLLs for another CPU architecture; downloading llama.cpp again",
                exe.display()
            );
        }
        let exe_ok = !self.cfg.llama_server_path.trim().is_empty() && exe.is_file() && !broken;
        if !exe_ok {
            let found = match setup::find_llama_server(&self.data_dir) {
                Some(p) => p,
                None => {
                    let status = self.status.clone();
                    let progress = move |msg: String, frac: Option<f32>| {
                        let mut s = status.write().unwrap_or_else(|e| e.into_inner());
                        s.message = Some(match frac {
                            Some(f) if f < 1.0 => format!("{msg} ({:.0}%)", f * 100.0),
                            _ => msg,
                        });
                        s.progress = frac;
                    };
                    self.set(
                        ModelState::Starting,
                        Some("Setting up llama.cpp".into()),
                        None,
                        false,
                    );
                    tracing::info!("llama-server not found; downloading llama.cpp");
                    setup::download_llama_server(&self.data_dir, &self.hardware, &progress)
                        .await
                        .map_err(|e| anyhow!("could not download llama.cpp automatically ({e:#}). Install it and set llama_server_path in config.toml"))?
                }
            };
            let path = found.to_string_lossy().into_owned();
            tracing::info!("using llama-server at {path}");
            self.cfg = self
                .shared
                .update(|c| c.llama.llama_server_path = path.clone())
                .map_err(|e| anyhow!("{e}"))?
                .llama;
        }
        let model_ok =
            !self.cfg.model_path.trim().is_empty() && PathBuf::from(&self.cfg.model_path).is_file();
        if !model_ok {
            let dirs = self.shared.read(|l| l.model_dirs());
            let models = tokio::task::spawn_blocking(move || setup::discover_models(&dirs)).await?;
            let Some(pick) = setup::pick_model(&models, self.hardware.total_vram_mb()) else {
                let data = self.data_dir.join("models");
                bail!(
                    "no model yet. Open Settings, then Download models to get one (or copy a .gguf file into {}), then tap Restart model",
                    data.display()
                );
            };
            tracing::info!("selected model {}", pick.path);
            self.cfg = self
                .shared
                .update(|c| c.llama.model_path = pick.path.clone())
                .map_err(|e| anyhow!("{e}"))?
                .llama;
        }
        Ok(())
    }

    async fn spawn(&self) -> Result<Child> {
        let exe = self.cfg.executable();
        if self.cfg.llama_server_path.trim().is_empty() {
            bail!(
                "llama-server is not set up: set llama_server_path in config.toml, or turn auto_setup on"
            );
        }
        if !exe.is_file() {
            bail!("llama-server not found at {}", exe.display());
        }
        if self.cfg.model_path.trim().is_empty() {
            bail!("no model selected: choose one in the app (Settings → Model)");
        }
        if !PathBuf::from(&self.cfg.model_path).is_file() {
            bail!("model file not found at {}", self.cfg.model_path);
        }

        let mut args: Vec<String> = vec![
            "-m".into(),
            self.cfg.model_path.clone(),
            "--port".into(),
            self.cfg.port.to_string(),
        ];
        args.extend(sanitize_args(&self.cfg.server_args()));
        if self.no_mtp.contains(&self.cfg.model_path) {
            args = without_mtp(&args);
        }
        // Parts of a model always run from system memory: whatever doesn't
        // fit on the GPU, and big lookup tables such as Qwen4's per-layer
        // embeddings, which llama.cpp reads row by row as tokens need them.
        // Memory-mapped (llama.cpp's default), those reads go to the model
        // file once the OS drops it from its cache, after a reboot or under
        // memory pressure: from a hard drive that is 10 tok/s instead of 150.
        // So read the model into RAM once when it fits there.
        let model_mib =
            std::fs::metadata(&self.cfg.model_path).map_or(0, |m| m.len() / (1024 * 1024));
        let into_ram = into_ram_env(&args, model_mib, available_ram_mib());
        if !into_ram.is_empty() {
            tracing::info!("keeping the model in RAM ({model_mib} MiB): {into_ram:?}");
        }
        // A vision file next to the model lets it read pictures.
        let mut mmproj_mib = 0;
        if !args
            .iter()
            .any(|a| a.starts_with("--mmproj") || a == "--no-mmproj" || a == "-mm")
            && let Some(p) = crate::images::mmproj_for(Path::new(&self.cfg.model_path))
        {
            tracing::info!("vision file: {}", p.display());
            mmproj_mib = std::fs::metadata(&p).map_or(0, |m| m.len() / (1024 * 1024));
            args.push("--mmproj".into());
            args.push(p.to_string_lossy().into_owned());
        }

        // With -ngl left out, llama-server's --fit keeps what doesn't fit in
        // VRAM in system memory. That works but is slower, so find out
        // whether it will happen and tell the person.
        let auto_layers = self.cfg.gpu_layers >= ALL_GPU_LAYERS
            && !self.hardware.gpus.is_empty()
            && !args
                .iter()
                .any(|a| matches!(a.as_str(), "-ngl" | "--gpu-layers" | "--n-gpu-layers"));
        let mut fit = None;
        if auto_layers {
            // --fit doesn't count the vision file, which loads after it.
            let margin = FIT_MARGIN_MIB + mmproj_mib;
            if !args.iter().any(|a| a == "-fitt" || a == "--fit-target") {
                args.extend(["-fitt".into(), margin.to_string()]);
            }
            fit = check_fit(&exe, &self.cfg, margin).await;
            match &fit {
                Some(f) => tracing::warn!(
                    "model doesn't fully fit in VRAM at {} context: {} layers on the GPU, the rest in system memory (fits fully at {})",
                    f.context_size,
                    f.gpu_layers,
                    f.fits_at_context
                        .map_or("no context".into(), |c| c.to_string()),
                ),
                None => {
                    tracing::info!("model fits in VRAM (or llama-fit-params isn't there to check)")
                }
            }
        }
        self.status
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .gpu_fit = fit;

        tokio::fs::create_dir_all(&self.logs_dir).await?;
        let log_path = self.logs_dir.join("llama-server.log");
        let mut file = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .await?;
        let banner = format!(
            "\n===== {} starting {} {} =====\n",
            crate::db::now(),
            exe.display(),
            args.join(" ")
        );
        file.write_all(banner.as_bytes()).await?;
        let log = Arc::new(Mutex::new(file));
        self.tail.lock().unwrap_or_else(|e| e.into_inner()).clear();

        tracing::info!("launching {} {}", exe.display(), args.join(" "));
        let mut cmd = Command::new(&exe);
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        cmd.envs(into_ram.iter().copied());
        if let Some(dir) = exe.parent() {
            // So CUDA/ggml DLLs next to the exe are found.
            cmd.current_dir(dir);
        }
        #[cfg(windows)]
        {
            // CREATE_NEW_PROCESS_GROUP: keep Ctrl+C in Relay's console from
            // reaching llama-server; Relay stops it itself.
            // CREATE_NO_WINDOW: no extra console window.
            cmd.creation_flags(0x0000_0200 | 0x0800_0000);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| anyhow!("failed to launch {}: {e}", exe.display()))?;
        crate::process_guard::tie_to_relay(&child);
        if let Some(out) = child.stdout.take() {
            tokio::spawn(pipe_to_log(out, log.clone(), self.tail.clone()));
        }
        if let Some(err) = child.stderr.take() {
            tokio::spawn(pipe_to_log(err, log, self.tail.clone()));
        }
        Ok(child)
    }
}

/// System memory free for new use, in MiB (0 if unknown).
fn available_ram_mib() -> u64 {
    let Ok(mut sys) = sysinfo::System::new() else {
        return 0;
    };
    sys.refresh_memory();
    sys.available_memory() / (1024 * 1024)
}

/// RAM to leave for everything else after reading the model in, in MiB.
const RAM_SPARE_MIB: u64 = 8 * 1024;

/// Flags with which the person has chosen how the model file is read.
const LOAD_FLAGS: &[&str] = &[
    "--mmap",
    "--no-mmap",
    "--mlock",
    "--load-mode",
    "-lm",
    "--direct-io",
    "--no-direct-io",
];

/// Flags with which the person has chosen whether big tensors are read
/// from disk on demand.
const LAZY_FLAGS: &[&str] = &["--lazy-mode", "-lzm"];

/// Read the model into RAM instead of mapping it. llama.cpp renamed the
/// setting (--no-mmap became --load-mode) and each build refuses the flag
/// it doesn't know, but ignores an environment variable it doesn't know,
/// so these work with either.
const LOAD_ENV: &[(&str, &str)] = &[("LLAMA_ARG_LOAD_MODE", "none"), ("LLAMA_ARG_NO_MMAP", "1")];

/// Keep big tensors in RAM. llama.cpp's lazy mode otherwise leaves any
/// tensor over 4 GiB on disk and reads its rows as tokens need them: for
/// Qwen4's 13 GB per-layer embeddings, a disk read on every token. It is
/// its own setting: reading the model in doesn't turn it off.
const LAZY_ENV: &[(&str, &str)] = &[("LLAMA_ARG_LAZY_MODE", "off")];

/// The environment that keeps the whole model in RAM, for each part the
/// person hasn't chosen themselves, when the file fits in free RAM with
/// room to spare. Empty to leave llama.cpp's defaults.
fn into_ram_env(
    args: &[String],
    model_mib: u64,
    free_ram_mib: u64,
) -> Vec<(&'static str, &'static str)> {
    if model_mib == 0 || free_ram_mib < model_mib + RAM_SPARE_MIB {
        return Vec::new();
    }
    let chosen = |flags: &[&str]| {
        args.iter()
            .any(|a| flags.contains(&a.split('=').next().unwrap_or(a)))
    };
    let mut env = Vec::new();
    if !chosen(LOAD_FLAGS) {
        env.extend_from_slice(LOAD_ENV);
    }
    if !chosen(LAZY_FLAGS) {
        env.extend_from_slice(LAZY_ENV);
    }
    env
}

/// llama.cpp's default --fit margin, in MiB.
const FIT_MARGIN_MIB: u64 = 1024;

fn fit_exe(server: &Path) -> PathBuf {
    server.with_file_name(if cfg!(windows) {
        "llama-fit-params.exe"
    } else {
        "llama-fit-params"
    })
}

/// Arguments for llama-fit-params that use memory the way llama-server will.
fn fit_args(cfg: &LlamaConfig, context: u32, margin_mib: u64) -> Vec<String> {
    vec![
        "-m".into(),
        cfg.model_path.clone(),
        "-c".into(),
        context.to_string(),
        "--flash-attn".into(),
        cfg.flash_attn.clone(),
        "--cache-type-k".into(),
        cfg.cache_type_k.clone(),
        "--cache-type-v".into(),
        cfg.cache_type_v.clone(),
        "-fitt".into(),
        margin_mib.to_string(),
    ]
}

/// The `-c N -ngl M` line llama-fit-params prints. M is -1 when the whole
/// model fits as it is.
fn parse_fit(stdout: &str) -> Option<(u32, i64)> {
    let line = stdout.lines().rev().find(|l| l.contains("-ngl"))?;
    let words: Vec<&str> = line.split_whitespace().collect();
    let after = |flag: &str| {
        let i = words.iter().position(|w| *w == flag)?;
        words.get(i + 1).copied()
    };
    Some((after("-c")?.parse().ok()?, after("-ngl")?.parse().ok()?))
}

async fn run_fit(exe: &Path, args: &[String]) -> Option<(u32, i64)> {
    let mut cmd = Command::new(exe);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let out = tokio::time::timeout(Duration::from_secs(60), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    parse_fit(&String::from_utf8_lossy(&out.stdout))
}

/// None when the model fits on the GPU, or when this can't be checked
/// (no llama-fit-params next to llama-server, or it failed).
async fn check_fit(server: &Path, cfg: &LlamaConfig, margin_mib: u64) -> Option<GpuFit> {
    let exe = fit_exe(server);
    if !exe.is_file() {
        return None;
    }
    let (_, ngl) = run_fit(&exe, &fit_args(cfg, cfg.context_size, margin_mib)).await?;
    if ngl < 0 {
        return None;
    }
    // -c 0: let it shrink the context until the model fits.
    let fits_at_context = match run_fit(&exe, &fit_args(cfg, 0, margin_mib)).await {
        Some((c, -1)) if c > 0 && c < cfg.context_size => Some(c),
        _ => None,
    };
    Some(GpuFit {
        gpu_layers: ngl as u32,
        context_size: cfg.context_size,
        fits_at_context,
    })
}

fn cmd_outcome(cmd: Option<Cmd>) -> Outcome {
    match cmd {
        Some(Cmd::Restart) | Some(Cmd::Wake) => Outcome::Restart,
        Some(Cmd::Unload) => Outcome::Unloaded,
        Some(Cmd::Shutdown(ack)) => Outcome::Shutdown(ack),
        None => Outcome::Shutdown(oneshot::channel().0),
    }
}

/// Relay owns -m/--model, --port and --host; drop them from user args and
/// always bind to localhost.
fn sanitize_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if matches!(a, "-m" | "--model" | "--port" | "--host") {
            i += 2;
            continue;
        }
        if a.starts_with("--port=") || a.starts_with("--host=") || a.starts_with("--model=") {
            i += 1;
            continue;
        }
        out.push(args[i].clone());
        i += 1;
    }
    out.push("--host".into());
    out.push("127.0.0.1".into());
    out
}

#[derive(Debug, PartialEq)]
enum StartupFailure {
    /// The model's architecture or tokenizer is newer than this llama.cpp.
    NeedsNewerLlama(String),
    NoMtpLayers,
    /// Anything else, with llama-server's own error line if it wrote one.
    Other(Option<String>),
}

/// Why llama-server stopped during startup, from the last lines it wrote.
fn startup_failure(tail: &[String]) -> StartupFailure {
    for line in tail {
        for key in ["unknown pre-tokenizer type", "unknown model architecture"] {
            if let Some(i) = line.find(key) {
                return StartupFailure::NeedsNewerLlama(line[i..].trim().to_string());
            }
        }
        if line.contains("doesn't contain MTP layers") {
            return StartupFailure::NoMtpLayers;
        }
    }
    // The first error line usually says why; the last ones are the shutdown.
    let first_error = tail.iter().find_map(|l| {
        let i = l.find(" E ")?;
        let msg = l[i + 3..].trim();
        // Drop llama.cpp's source tag ("srv    load_model:") when there is one.
        let msg = msg.rsplit_once(": ").map_or(msg, |(_, m)| m).trim();
        (!msg.is_empty()).then(|| msg.to_string())
    });
    StartupFailure::Other(first_error)
}

/// The arguments without an MTP speculative decoding `--spec-type`.
fn without_mtp(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let is_mtp = |v: &str| v.to_ascii_lowercase().contains("mtp");
        if a == "--spec-type" && args.get(i + 1).is_some_and(|v| is_mtp(v)) {
            i += 2;
            continue;
        }
        if let Some(v) = a.strip_prefix("--spec-type=")
            && is_mtp(v)
        {
            i += 1;
            continue;
        }
        out.push(args[i].clone());
        i += 1;
    }
    out
}

async fn kill(child: &mut Child) {
    tracing::info!("stopping llama-server");
    let _ = child.start_kill();
    let _ = tokio::time::timeout(Duration::from_secs(10), child.wait()).await;
}

async fn pipe_to_log<R: AsyncRead + Unpin>(
    r: R,
    log: Arc<Mutex<tokio::fs::File>>,
    tail: Arc<std::sync::Mutex<VecDeque<String>>>,
) {
    let mut lines = BufReader::new(r).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        {
            let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
            if t.len() >= TAIL_LINES {
                t.pop_front();
            }
            t.push_back(line.clone());
        }
        let mut f = log.lock().await;
        let _ = f.write_all(line.as_bytes()).await;
        let _ = f.write_all(b"\n").await;
    }
    let _ = log.lock().await.flush().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_fit_params_output() {
        let out =
            "llama_fit_params: printing fitted CLI arguments to stdout...\n-c 262144 -ngl 58\n";
        assert_eq!(parse_fit(out), Some((262144, 58)));
        assert_eq!(parse_fit("-c 131072 -ngl -1\n"), Some((131072, -1)));
        assert_eq!(parse_fit("error: no model\n"), None);
    }

    fn lines(s: &[&str]) -> Vec<String> {
        s.iter().map(|l| l.to_string()).collect()
    }

    #[test]
    fn spots_a_model_too_new_for_llama_cpp() {
        let tail = lines(&[
            "0.00.376.747 E llama_model_load: error loading model: error loading model vocabulary: unknown pre-tokenizer type: 'qwen4'",
            "0.00.376.752 E llama_model_load_from_file_impl: failed to load model",
            "0.00.505.687 E srv  server_run_i: exiting due to model loading error",
        ]);
        assert_eq!(
            startup_failure(&tail),
            StartupFailure::NeedsNewerLlama("unknown pre-tokenizer type: 'qwen4'".into())
        );
    }

    #[test]
    fn spots_mtp_asked_for_a_model_without_it() {
        let tail = lines(&[
            "0.10.967.472 W llama_init_from_model: context type MTP requested but model doesn't contain MTP layers",
            "0.10.967.472 E common_speculative_init_result: failed to create MTP context",
        ]);
        assert_eq!(startup_failure(&tail), StartupFailure::NoMtpLayers);
    }

    #[test]
    fn reports_the_first_error_line() {
        let tail = lines(&[
            "0.00.1 I srv  load_model: loading model 'x.gguf'",
            "0.00.2 E srv    load_model: failed to open GGUF file",
            "0.00.3 E srv  server_run_i: exiting due to model loading error",
        ]);
        assert_eq!(
            startup_failure(&tail),
            StartupFailure::Other(Some("failed to open GGUF file".into()))
        );
        assert_eq!(startup_failure(&[]), StartupFailure::Other(None));
    }

    #[test]
    fn leaves_out_only_mtp_spec_type() {
        let args = lines(&[
            "-np",
            "1",
            "--spec-type",
            "draft-mtp",
            "--jinja",
            "--spec-type=ngram",
        ]);
        assert_eq!(
            without_mtp(&args),
            lines(&["-np", "1", "--jinja", "--spec-type=ngram"])
        );
        let args = lines(&["--spec-type=draft-mtp", "-c", "10"]);
        assert_eq!(without_mtp(&args), lines(&["-c", "10"]));
    }

    #[test]
    fn keeps_the_model_in_ram_when_it_fits() {
        let all: Vec<(&str, &str)> = [LOAD_ENV, LAZY_ENV].concat();
        let none: Vec<String> = Vec::new();
        // 35.6 GB model, 90 GB free: read it in, lazy mode off.
        assert_eq!(into_ram_env(&none, 35_580, 90_000), all);
        assert_eq!(into_ram_env(&lines(&["-np", "1"]), 35_580, 90_000), all);
        // Not enough RAM to hold it with room to spare: leave the defaults.
        assert!(into_ram_env(&none, 35_580, 40_000).is_empty());
        assert!(into_ram_env(&none, 0, 90_000).is_empty());
        // The person's own load mode wins, but lazy mode still goes off.
        for args in [
            &["--mmap"][..],
            &["--no-mmap"],
            &["--mlock"],
            &["--load-mode", "none"],
            &["-lm", "mlock"],
            &["--load-mode=dio"],
        ] {
            assert_eq!(
                into_ram_env(&lines(args), 35_580, 90_000),
                LAZY_ENV,
                "{args:?}"
            );
        }
        // And their own lazy mode wins over ours.
        assert_eq!(
            into_ram_env(&lines(&["--lazy-mode", "on"]), 35_580, 90_000),
            LOAD_ENV
        );
        assert!(
            into_ram_env(
                &lines(&["--load-mode", "mmap", "-lzm", "auto"]),
                35_580,
                90_000
            )
            .is_empty()
        );
    }

    #[test]
    fn sanitize_forces_localhost() {
        let args: Vec<String> = ["--jinja", "--host", "0.0.0.0", "--port", "9", "-c", "10"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let out = sanitize_args(&args);
        assert_eq!(out, ["--jinja", "-c", "10", "--host", "127.0.0.1"]);
    }
}
