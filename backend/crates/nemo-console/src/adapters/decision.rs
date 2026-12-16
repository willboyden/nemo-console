//! NVIDIA Nemotron Decision (addendum 9.18, ADR-0022): a model that writes no text. It reads a state and named
//! questions (`choice`, `noul` = yes/no, `score`) and answers with a probability per option.
//!
//! The lab launcher `decision-local` starts and stops the engine (it checks the card and never stops another engine)
//! and reports its state as JSON. A recording gateway in front of the engine is the only HTTP address this adapter
//! talks to (loopback): `/v1/systemone` for the Decide tab, `/gateway/metrics` for the counters. What was decided is
//! read from the gateway's metadata-only records (`decision_log`).

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Instant;

use async_trait::async_trait;
use indexmap::IndexMap;
use regex::Regex;
use serde_json::{Map, Value, json};

use crate::adapters::base::{
    AdapterContext, AdapterError, AdapterRef, CommandResult, EventStream, SystemAdapter,
};
use crate::adapters::decision_log::{self, Query, SLUG_RE};
use crate::adapters::runviz;
use crate::config::Settings;
use crate::domain::models::{
    ActionResult, ActionSpec, ApplyResult, Component, ConfigFile, ConfigFileSpec, Danger, Endpoint,
    Health, MetricPoint, MetricsSnapshot, ParamSpec, ParamType, Problem, Severity, SystemEvent,
    SystemId, SystemStatus, ValidationResult, now_ts,
};
use crate::services::common::{contained, redact, sha256_hex};
use crate::services::settings::validate_url;
use crate::services::{plumbing as wsb, pystr};

pub const LABEL: &str = "Nemotron Decision";
pub const LAUNCHER: &str = "decision-local";
pub const DEFAULT_URL: &str = "http://127.0.0.1:8037";
pub const CARDS: [&str; 2] = ["ws", "maxq"];
/// One `status-json` at most every this many seconds, whatever polls.
pub const STATUS_TTL: f64 = 8.0;
pub const UP_TIMEOUT: f64 = 1000.0;
pub const MAX_CONFIG_BYTES: u64 = 256 * 1024;
pub const MAX_QUESTIONS: usize = 64;
/// The model's own limit per question (its decision.json has 256 option labels).
pub const MAX_OPTIONS: usize = 256;
pub const LAYOUTS: [&str; 2] = ["state_sees_own_question", "state_sees_no_questions"];
const DECIDE_TIMEOUT: f64 = 60.0;
const MAX_REPLY: usize = 4 * 1024 * 1024;
/// Read-only lane files: (id, file name, format, description).
pub const FILES: [(&str, &str, &str, &str); 2] = [
    (
        "compose",
        "docker-compose.yml",
        "yaml",
        "The two containers: the engine on its internal network and the recording gateway in front of it.",
    ),
    (
        "gateway",
        "gateway/gateway.py",
        "text",
        "The recording gateway: what it forwards, what it writes down for every decision, and what it never writes down.",
    ),
];
pub const WHY_READONLY: &str = "The lane is started and stopped with decision.sh (this page's actions run it as decision-local), which checks the card first; a bare compose start skips those checks. These files change in git, not from the console.";

#[allow(clippy::expect_used)]
static SAMPLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(decision_gw_[a-z_]+)(?:\{([^}]*)\})? (\S+)\z").expect("static regex")
});
#[allow(clippy::expect_used)]
static LABEL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"([a-z_]+)="([^"]*)""#).expect("static regex"));

/// `decision-local status-json`, checked.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Lane {
    pub engine: String,
    pub gateway: String,
    pub card: Option<String>,
    pub cards: Vec<(String, Option<f64>)>,
    pub weights: bool,
    pub image: bool,
    pub healthy: bool,
    pub need_mib: Option<f64>,
}

#[must_use]
pub fn parse_status(text: &str) -> Option<Lane> {
    let v: Value = serde_json::from_str(pystr::strip(text)).ok()?;
    let o = v.as_object()?;
    let state = |k: &str| {
        let s = o.get(k).and_then(Value::as_str).unwrap_or("absent");
        match s {
            "running" | "absent" | "exited" | "dead" | "created" | "restarting" | "paused" => s,
            _ => "unknown",
        }
        .to_owned()
    };
    let flag = |k: &str| o.get(k).and_then(Value::as_bool).unwrap_or(false);
    let card = |s: &str| CARDS.contains(&s).then(|| s.to_owned());
    Some(Lane {
        engine: state("engine"),
        gateway: state("gateway"),
        card: o.get("card").and_then(Value::as_str).and_then(card),
        cards: o
            .get("cards")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|c| {
                        let id = card(c.get("id")?.as_str()?)?;
                        Some((id, wsb::json_num(c.get("free_mib"))))
                    })
                    .collect()
            })
            .unwrap_or_default(),
        weights: flag("weights"),
        image: flag("image"),
        healthy: flag("healthy"),
        need_mib: wsb::json_num(o.get("need_mib")),
    })
}

#[derive(Debug, Clone, Default)]
struct Probe {
    ran: bool,
    err: String,
    lane: Lane,
}

/// A background `decision-local up`.
#[derive(Debug, Clone)]
pub struct StartRun {
    pub card: String,
    pub started: f64,
    pub finished: Option<f64>,
    pub ok: Option<bool>,
    pub output: String,
}

/// The last answers of the decision log, by query.
type LogCache = Vec<(Query, Instant, Value)>;

struct Inner {
    ctx: AdapterContext,
    /// Held across the launcher call: one `status-json` at a time, everyone else waits for its answer. The number is
    /// the value of `changes` the report was taken at: a later one makes it stale.
    cache: tokio::sync::Mutex<Option<(Instant, u64, Probe)>>,
    changes: AtomicU64,
    /// Held across a read: one read of the records at a time for this page, the others take its answer.
    log_cache: tokio::sync::Mutex<LogCache>,
    /// Hosts `urls.decision` may name: the text to judge is sent there.
    allowed_hosts: Vec<String>,
    ttl: Mutex<f64>,
    start: Mutex<Option<StartRun>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn done(t0: Instant, ok: bool, out: &str) -> ActionResult {
    ActionResult {
        ok,
        output: pystr::head(&redact(out), 20_000).to_owned(),
        duration_ms: i64::try_from(t0.elapsed().as_millis()).unwrap_or(i64::MAX),
        problems: Vec::new(),
    }
}

impl Inner {
    fn dir(&self) -> Option<&PathBuf> {
        self.ctx.paths.get("decision_dir")
    }

    fn install_fix(&self) -> String {
        let script = self.dir().map_or_else(
            || "inference/vllm-nemotron-decision/decision.sh".to_owned(),
            |d| d.join("decision.sh").display().to_string(),
        );
        format!("ln -s {script} ~/.local/bin/{LAUNCHER}")
    }

    fn base_url(&self) -> String {
        self.ctx
            .urls
            .get("decision")
            .map_or(DEFAULT_URL, String::as_str)
            .trim_end_matches('/')
            .to_owned()
    }

    async fn run(&self, args: &[&str], timeout: f64) -> CommandResult {
        let mut argv = vec![LAUNCHER];
        argv.extend_from_slice(args);
        wsb::run(&self.ctx, &wsb::argv(&argv), wsb::opts(timeout, 64_000)).await
    }

    async fn probe(&self) -> Probe {
        let ttl = *lock(&self.ttl);
        let mut slot = self.cache.lock().await;
        let changes = self.changes.load(Ordering::SeqCst);
        if let Some((at, seen, p)) = slot.as_ref()
            && *seen == changes
            && at.elapsed().as_secs_f64() < ttl
        {
            return p.clone();
        }
        let r = self.run(&["status-json"], 15.0).await;
        let p = if r.returncode == 127 && r.stdout.is_empty() {
            Probe {
                err: pystr::head(pystr::strip(&r.stderr), 300).to_owned(),
                ..Probe::default()
            }
        } else if let Some(lane) = parse_status(&r.stdout) {
            Probe {
                ran: true,
                lane,
                ..Probe::default()
            }
        } else {
            Probe {
                ran: true,
                err: format!(
                    "{LAUNCHER} status-json gave no JSON (exit {})",
                    r.returncode
                ),
                ..Probe::default()
            }
        };
        *slot = Some((Instant::now(), changes, p.clone()));
        p
    }

    /// The next probe runs the launcher again. Never waits: a start must not hang on a probe that is under way.
    fn forget(&self) {
        self.changes.fetch_add(1, Ordering::SeqCst);
    }

    fn starting(&self) -> Option<StartRun> {
        lock(&self.start).clone().filter(|s| s.finished.is_none())
    }
}

/// The body of `POST /systems/decision/decide`, checked and turned into the engine's request. The message of an `Err`
/// names the field, never its content.
pub fn check_request(body: &Value) -> Result<Map<String, Value>, String> {
    let o = body.as_object().ok_or("the body must be a JSON object")?;
    if let Some(k) = o
        .keys()
        .find(|k| !["state", "questions", "layout", "purpose"].contains(&k.as_str()))
    {
        return Err(format!("unknown field {:?}", pystr::head(k, 40)));
    }
    let state = match o.get("state") {
        Some(Value::String(s)) if s.trim().is_empty() => return Err("state is empty".to_owned()),
        Some(v @ (Value::String(_) | Value::Object(_) | Value::Array(_))) => v.clone(),
        _ => return Err("state must be text, an object or a list".to_owned()),
    };
    let questions = o
        .get("questions")
        .and_then(Value::as_object)
        .filter(|q| (1..=MAX_QUESTIONS).contains(&q.len()))
        .ok_or_else(|| format!("questions must be an object with 1 to {MAX_QUESTIONS} entries"))?;
    for (id, q) in questions {
        let n = id.chars().count();
        if !(1..=80).contains(&n) || id.chars().any(char::is_control) {
            return Err("a question id must be 1 to 80 printable characters".to_owned());
        }
        check_question(q).map_err(|m| format!("question {:?}: {m}", pystr::head(id, 80)))?;
    }
    let mut out = Map::new();
    out.insert("state".to_owned(), state);
    out.insert("questions".to_owned(), Value::Object(questions.clone()));
    match o.get("layout") {
        None | Some(Value::Null) => {}
        Some(Value::String(s)) if LAYOUTS.contains(&s.as_str()) => {
            out.insert(
                "read_kwargs".to_owned(),
                json!({"decision_attention_layout": s}),
            );
        }
        Some(_) => return Err(format!("layout must be {}", LAYOUTS.join(" or "))),
    }
    match o.get("purpose") {
        None | Some(Value::Null) => {}
        // kept in the map for `decide`, which moves it into a header
        Some(Value::String(s)) if SLUG_RE.is_match(s) => {
            out.insert("purpose".to_owned(), json!(s));
        }
        Some(_) => {
            return Err("purpose must be a label (a-z, 0-9 and . _ -, at most 40)".to_owned());
        }
    }
    Ok(out)
}

fn check_question(q: &Value) -> Result<(), String> {
    let q = q.as_object().ok_or("must be an object")?;
    if let Some(k) = q
        .keys()
        .find(|k| !["type", "instructions", "criteria"].contains(&k.as_str()))
    {
        return Err(format!("unknown field {:?}", pystr::head(k, 40)));
    }
    let asked = match q.get("instructions") {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.trim().is_empty(),
        Some(Value::Object(_) | Value::Array(_)) => true,
        Some(_) => return Err("instructions must be text".to_owned()),
    };
    let criteria = q.get("criteria").filter(|c| !c.is_null());
    match (q.get("type").and_then(Value::as_str), criteria) {
        (Some("choice"), Some(Value::Object(c))) if (2..=MAX_OPTIONS).contains(&c.len()) => Ok(()),
        (Some("choice"), _) => Err(format!(
            "criteria must be an object of 2 to {MAX_OPTIONS} options"
        )),
        (Some("score"), Some(Value::Array(c))) if (2..=MAX_OPTIONS).contains(&c.len()) => Ok(()),
        (Some("score"), _) => Err("criteria must be a list of levels, lowest first".to_owned()),
        (Some("noul"), None) if asked => Ok(()),
        (Some("noul"), Some(Value::Object(c)))
            if c.keys().all(|k| k == "true" || k == "false") && (asked || !c.is_empty()) =>
        {
            Ok(())
        }
        (Some("noul"), _) => Err(
            "a yes/no question needs instructions (criteria may describe true and false)".into(),
        ),
        _ => Err("type must be choice, noul or score".to_owned()),
    }
}

/// The gateway's counters as metric points. Label values are the gateway's own slugs; only `type` is kept.
#[must_use]
pub fn parse_gateway_metrics(text: &str) -> Vec<MetricPoint> {
    let mut sums: IndexMap<(&'static str, Option<String>), f64> = IndexMap::new();
    for k in [
        "dec.requests_total",
        "dec.errors_total",
        "dec.records_dropped_total",
    ] {
        sums.insert((k, None), 0.0); // the gateway is up and counts from zero
    }
    for line in text.lines().take(20_000) {
        let Some(c) = SAMPLE_RE.captures(line) else {
            continue;
        };
        let Some(v) = c[3].parse::<f64>().ok().filter(|v| v.is_finite()) else {
            continue;
        };
        let label = |k: &str| {
            c.get(2).and_then(|l| {
                LABEL_RE
                    .captures_iter(l.as_str())
                    .find(|m| &m[1] == k)
                    .map(|m| m[2].to_owned())
            })
        };
        let mut add = |k: &'static str, l: Option<String>| *sums.entry((k, l)).or_default() += v;
        match &c[1] {
            "decision_gw_requests_total" => {
                add("dec.requests_total", None);
                if label("code").is_some_and(|c| !c.starts_with('2')) {
                    add("dec.errors_total", None);
                }
            }
            "decision_gw_answers_total" => {
                let t = label("type").filter(|t| ["choice", "noul", "score"].contains(&t.as_str()));
                add(
                    "dec.answers_total",
                    Some(t.unwrap_or_else(|| "other".to_owned())),
                );
            }
            "decision_gw_input_tokens_total" => add("dec.input_tokens_total", None),
            "decision_gw_records_dropped_total" => add("dec.records_dropped_total", None),
            "decision_gw_in_flight" => add("dec.in_flight", None),
            _ => {}
        }
    }
    sums.into_iter()
        .map(|((k, l), v)| {
            let mut p = MetricPoint::new(k, v);
            if k == "dec.input_tokens_total" {
                p.unit = "tok".to_owned();
            }
            if let Some(t) = l {
                p.labels.insert("type".to_owned(), t);
            }
            p
        })
        .collect()
}

/// Marks the background start as finished however its task ends (a panic included): a slot left open would refuse
/// every later start.
struct Finish(Arc<Inner>, Option<CommandResult>);

impl Drop for Finish {
    fn drop(&mut self) {
        if let Some(s) = lock(&self.0.start).as_mut() {
            s.finished = Some(now_ts());
            match &self.1 {
                Some(r) => {
                    let out = format!("{}\n{}", r.stdout, r.stderr);
                    s.ok = Some(r.returncode == 0);
                    s.output = pystr::head(&redact(pystr::strip(&out)), 20_000).to_owned();
                }
                None => {
                    s.ok = Some(false);
                    "the start was interrupted".clone_into(&mut s.output);
                }
            }
        }
        self.0.forget();
    }
}

pub struct DecisionAdapter {
    inner: Arc<Inner>,
}

/// How long one answer of the decision log serves every viewer.
pub const LOG_TTL: f64 = 4.0;

impl DecisionAdapter {
    #[must_use]
    pub fn new(ctx: AdapterContext, allowed_hosts: &[String]) -> Self {
        DecisionAdapter {
            inner: Arc::new(Inner {
                ctx,
                allowed_hosts: allowed_hosts.to_vec(),
                changes: AtomicU64::new(0),
                log_cache: tokio::sync::Mutex::new(Vec::new()),
                cache: tokio::sync::Mutex::new(None),
                ttl: Mutex::new(STATUS_TTL),
                start: Mutex::new(None),
            }),
        }
    }

    /// Tests: 0 makes every status call run the launcher again.
    pub fn set_status_ttl(&self, s: f64) {
        *lock(&self.inner.ttl) = s;
    }

    #[must_use]
    pub fn last_start(&self) -> Option<StartRun> {
        lock(&self.inner.start).clone()
    }

    fn file(&self, file_id: &str) -> Result<(PathBuf, ConfigFileSpec), AdapterError> {
        let unknown = || AdapterError::UnknownId(file_id.to_owned());
        let &(id, name, fmt, desc) = FILES.iter().find(|f| f.0 == file_id).ok_or_else(unknown)?;
        let dir = self.inner.dir().ok_or_else(unknown)?;
        Ok((
            dir.join(name),
            ConfigFileSpec {
                id: id.to_owned(),
                label: name.to_owned(),
                description: desc.to_owned(),
                display_path: format!("inference/vllm-nemotron-decision/{name}"),
                format: fmt.to_owned(),
                editable: false,
                why_readonly: Some(WHY_READONLY.to_owned()),
                validators: Vec::new(),
                authoritative: false,
                apply_effect: "read-only: nothing to apply".to_owned(),
            },
        ))
    }

    fn start_up(&self, card: &str, t0: Instant) -> ActionResult {
        {
            let mut slot = lock(&self.inner.start);
            if slot.as_ref().is_some_and(|s| s.finished.is_none()) {
                return done(t0, false, "A start is already running; one at a time.");
            }
            *slot = Some(StartRun {
                card: card.to_owned(),
                started: now_ts(),
                finished: None,
                ok: None,
                output: String::new(),
            });
        }
        self.inner.forget();
        let mut finish = Finish(Arc::clone(&self.inner), None);
        let card_arg = card.to_owned();
        tokio::spawn(async move {
            let task = async {
                let r = finish.0.run(&["up", &card_arg], UP_TIMEOUT).await;
                finish.1 = Some(r);
            };
            contained("decision start", task).await;
            drop(finish);
        });
        done(
            t0,
            true,
            &format!(
                "Starting on the {card} card in the background. {LAUNCHER} refuses when the card has too little free memory and stops nothing for you. Watch the status, then 'Show the last start' and 'Probe'."
            ),
        )
    }
}

fn state_word(s: &str) -> &'static str {
    match s {
        "running" | "restarting" => "running",
        "absent" => "absent",
        "exited" | "dead" => "failed",
        "created" | "paused" => "stopped",
        _ => "unknown",
    }
}

#[async_trait]
impl SystemAdapter for DecisionAdapter {
    fn id(&self) -> SystemId {
        SystemId::Decision
    }

    fn label(&self) -> String {
        LABEL.to_owned()
    }

    async fn status(&self) -> Result<SystemStatus, AdapterError> {
        let inner = &self.inner;
        let p = inner.probe().await;
        let l = &p.lane;
        let starting = inner.starting();
        let mut problems = Vec::new();
        let mut components = vec![Component {
            kind: "process".into(),
            name: LAUNCHER.into(),
            state: if p.ran { "running" } else { "absent" }.into(),
            image: None,
            detail: Some(if p.ran {
                "the lab launcher: checks the card and the weights, starts and stops the engine"
                    .into()
            } else {
                format!("{LAUNCHER} is not on the console's PATH")
            }),
        }];
        if p.ran && p.err.is_empty() {
            components.push(Component {
                kind: "container".into(),
                name: "engine".into(),
                state: state_word(&l.engine).into(),
                image: None,
                detail: Some(format!(
                    "{}{} · image {} · weights {}",
                    l.engine,
                    l.card
                        .as_ref()
                        .map_or(String::new(), |c| format!(" on the {c} card")),
                    if l.image { "loaded" } else { "not loaded" },
                    if l.weights { "present" } else { "missing" },
                )),
            });
            components.push(Component {
                kind: "container".into(),
                name: "recording gateway".into(),
                state: state_word(&l.gateway).into(),
                image: None,
                detail: Some("the only way to the engine; records metadata, never the text".into()),
            });
            for (card, free) in &l.cards {
                let Some(free) = free else { continue };
                components.push(Component {
                    kind: "gpu".into(),
                    name: format!("{card} card"),
                    state: "running".into(),
                    image: None,
                    detail: Some(format!("{free:.0} MiB free")),
                });
            }
        }
        let up = p.ran && l.healthy;
        let mut problem = |sev, code: &str, msg: String, fix: Option<String>| {
            problems.push(Problem::new(sev, code, msg, fix));
        };
        if !p.ran {
            problem(
                Severity::Error,
                "decision.not_installed",
                format!("The lab launcher ({LAUNCHER}) is not on the console's PATH."),
                Some(inner.install_fix()),
            );
        } else if !p.err.is_empty() {
            problem(
                Severity::Error,
                "decision.status_failed",
                p.err.clone(),
                Some(format!("{LAUNCHER} status-json")),
            );
        } else if !up {
            if !l.weights {
                problem(
                    Severity::Error,
                    "decision.no_weights",
                    "The model's weights are not on this machine.".into(),
                    Some("download them as the lane's README says".into()),
                );
            }
            if !l.image {
                problem(
                    Severity::Error,
                    "decision.no_image",
                    "The engine's container image is not loaded.".into(),
                    Some("pull the pinned image as the lane's README says".into()),
                );
            }
            if l.engine == "running" && starting.is_none() {
                problem(
                    Severity::Warn,
                    "decision.loading",
                    "The engine's container runs but does not answer yet (loading, or failing)."
                        .into(),
                    Some(format!("{LAUNCHER} log")),
                );
            } else if matches!(l.engine.as_str(), "exited" | "dead") {
                problem(
                    Severity::Warn,
                    "decision.exited",
                    "The engine's container has stopped.".into(),
                    Some(format!("{LAUNCHER} log")),
                );
            } else if l.weights && l.image && starting.is_none() {
                problem(
                    Severity::Info,
                    "decision.stopped",
                    "The decision model is not running (it is started on demand).".into(),
                    Some(format!("{LAUNCHER} up")),
                );
            }
        }
        if lock(&inner.start)
            .as_ref()
            .is_some_and(|s| s.ok == Some(false))
            && !up
        {
            problem(
                Severity::Warn,
                "decision.last_start_failed",
                "The last start failed.".into(),
                Some("'Show the last start' has the launcher's output".into()),
            );
        }
        let (health, summary) = if up {
            let on = l
                .card
                .as_ref()
                .map_or(String::new(), |c| format!(" on the {c} card"));
            (Health::Up, format!("serving{on}"))
        } else if let Some(s) = &starting {
            (Health::Degraded, format!("starting on the {} card", s.card))
        } else if p.ran && l.engine == "running" {
            (Health::Degraded, "loading".to_owned())
        } else if p.ran && problems.iter().all(|x| x.severity == Severity::Info) {
            // started on demand, and nothing is wrong: stopped on purpose, not broken
            (Health::Off, "not running (started on demand)".to_owned())
        } else if p.ran {
            (Health::Down, "not running".to_owned())
        } else {
            (Health::Down, format!("{LAUNCHER} is not on PATH"))
        };
        Ok(SystemStatus {
            system: SystemId::Decision,
            health,
            version: None,
            summary,
            endpoints: if up {
                vec![Endpoint {
                    name: "Decisions".into(),
                    url: format!("{}/v1/systemone", inner.base_url()),
                    role: "api".into(),
                    auth: "none".into(),
                }]
            } else {
                Vec::new()
            },
            components,
            problems,
            checked_at: now_ts(),
        })
    }

    async fn metrics(&self) -> Result<MetricsSnapshot, AdapterError> {
        let p = self.inner.probe().await;
        let mut points = vec![MetricPoint::new(
            "dec.up",
            f64::from(u8::from(p.ran && p.lane.healthy)),
        )];
        for (card, free) in &p.lane.cards {
            let Some(free) = free else { continue };
            let mut m = MetricPoint::new("dec.card_free_mib", *free);
            m.unit = "MiB".to_owned();
            m.labels.insert("card".to_owned(), card.clone());
            points.push(m);
        }
        if p.lane.gateway == "running" {
            let url = format!("{}/gateway/metrics", self.inner.base_url());
            if let Ok(Some(r)) = self
                .inner
                .ctx
                .http
                .get_query_capped(&url, &[], 3.0, 1024 * 1024)
                .await
                && r.status == 200
            {
                points.extend(parse_gateway_metrics(&r.text()));
            }
        }
        Ok(MetricsSnapshot {
            system: SystemId::Decision,
            ts: now_ts(),
            available: p.ran,
            points,
            error: (!p.ran).then(|| format!("{LAUNCHER} is not on PATH")),
        })
    }

    async fn recent_events(&self, _limit: usize) -> Result<Vec<SystemEvent>, AdapterError> {
        Ok(Vec::new()) // the decision log has its own route and page
    }

    fn follow_events(self: Arc<Self>, _since_ts: Option<f64>) -> EventStream {
        Box::pin(futures::stream::empty())
    }

    fn config_files(&self) -> Result<Vec<ConfigFileSpec>, AdapterError> {
        if self.inner.dir().is_none() {
            return Ok(Vec::new());
        }
        FILES
            .iter()
            .map(|f| self.file(f.0).map(|(_, s)| s))
            .collect()
    }

    fn config_path(&self, file_id: &str) -> Result<PathBuf, AdapterError> {
        let (p, _) = self.file(file_id)?;
        // containment: the real file stays inside the lane directory (no symlink out of it)
        if let Some(d) = self.inner.dir() {
            let real = std::fs::canonicalize(&p).unwrap_or_else(|_| p.clone());
            let root = std::fs::canonicalize(d).unwrap_or_else(|_| d.clone());
            if !real.starts_with(&root) {
                return Err(AdapterError::UnknownId(file_id.to_owned()));
            }
        }
        Ok(p)
    }

    async fn read_config(&self, file_id: &str) -> Result<ConfigFile, AdapterError> {
        let p = self.config_path(file_id)?;
        let (_, spec) = self.file(file_id)?;
        let nf = || AdapterError::FileNotFound(file_id.to_owned());
        let md = std::fs::symlink_metadata(&p).map_err(|_| nf())?;
        if !md.is_file() || md.len() > MAX_CONFIG_BYTES {
            return Err(nf());
        }
        let raw = std::fs::read(&p).map_err(|_| nf())?;
        Ok(ConfigFile {
            spec,
            content: String::from_utf8_lossy(&raw).into_owned(),
            sha256: sha256_hex(&raw),
            mtime: crate::services::config_store::mtime_f64(&md).unwrap_or(0.0),
        })
    }

    async fn validate_config(
        &self,
        file_id: &str,
        _content: &str,
    ) -> Result<ValidationResult, AdapterError> {
        self.file(file_id)?;
        Ok(ValidationResult {
            ok: true,
            validator: "none (read-only)".to_owned(),
            authoritative: false,
            diagnostics: Vec::new(),
            note: Some(WHY_READONLY.to_owned()),
        })
    }

    async fn post_apply(&self, file_id: &str, _restart: bool) -> Result<ApplyResult, AdapterError> {
        self.file(file_id)?;
        Ok(ApplyResult::new(
            false,
            "read-only: the console never writes the lane's files",
        ))
    }

    fn actions(&self) -> Result<Vec<ActionSpec>, AdapterError> {
        let mut up = ActionSpec::new(
            "up",
            "Start the decision model",
            "`decision-local up <card>` in the background: refuses when the card has too little free memory (nothing is stopped for you), starts the engine and its recording gateway, and waits until it answers. disruptive: it holds its share of the card for as long as it runs.",
            Danger::Disruptive,
        );
        let mut card = ParamSpec::new(
            "card",
            "Card",
            "ws = the Workstation Edition card, maxq = the Max-Q card. The status shows how much memory each has free.",
            ParamType::Enum,
        );
        card.choices = Some(CARDS.iter().map(|c| (*c).to_owned()).collect());
        card.default = json!(CARDS[0]);
        card.requires_restart = false;
        up.params = vec![card];
        let down = ActionSpec::new(
            "down",
            "Stop the decision model",
            "`decision-local down`: stops and removes this lane's two containers and frees the card. The records stay. Callers get connection errors until it is started again.",
            Danger::Disruptive,
        );
        let probe = ActionSpec::new(
            "probe",
            "Probe",
            "`decision-local probe`: three real decisions, one of each type, with known answers, and a check that the engine has no route out.",
            Danger::Safe,
        );
        let mut log = ActionSpec::new(
            "log",
            "Show the engine log",
            "The newest lines of the engine's container log.",
            Danger::Safe,
        );
        let mut lines = ParamSpec::new(
            "lines",
            "Lines",
            "Newest log lines (1-500).",
            ParamType::Int,
        );
        lines.default = json!(80);
        lines.min = Some(1.0);
        lines.max = Some(500.0);
        lines.requires_restart = false;
        log.params = vec![lines];
        let last = ActionSpec::new(
            "last_start",
            "Show the last start",
            "The output of the last background start, or that it is still running.",
            Danger::Safe,
        );
        Ok(vec![up, down, probe, log, last])
    }

    async fn run_action(
        &self,
        action_id: &str,
        params: &Map<String, Value>,
    ) -> Result<ActionResult, AdapterError> {
        let t0 = Instant::now();
        let finish = |r: CommandResult| {
            let mut text = pystr::strip(&format!("{}\n{}", r.stdout, r.stderr)).to_owned();
            if r.returncode == 127 && r.stdout.is_empty() {
                text = format!("{text}\nfix: {}", self.inner.install_fix());
            }
            done(t0, r.returncode == 0, &text)
        };
        match action_id {
            "up" => {
                let card = params
                    .get("card")
                    .and_then(Value::as_str)
                    .unwrap_or(CARDS[0]);
                if !CARDS.contains(&card) {
                    return Ok(done(t0, false, "card must be ws or maxq"));
                }
                Ok(self.start_up(card, t0))
            }
            "down" => {
                let r = self.inner.run(&["down"], 120.0).await;
                self.inner.forget();
                Ok(finish(r))
            }
            "probe" => Ok(finish(self.inner.run(&["probe"], 60.0).await)),
            "log" => {
                let n = wsb::json_num(params.get("lines")).unwrap_or(80.0);
                if n.fract() != 0.0 || !(1.0..=500.0).contains(&n) {
                    return Ok(done(
                        t0,
                        false,
                        "lines must be a whole number from 1 to 500",
                    ));
                }
                Ok(finish(
                    self.inner.run(&["log", &format!("{n:.0}")], 30.0).await,
                ))
            }
            "last_start" => Ok(match self.last_start() {
                None => done(t0, true, "No start since the console started."),
                Some(s) if s.finished.is_none() => done(
                    t0,
                    true,
                    &format!(
                        "Still starting on the {} card (started {:.0} s ago).",
                        s.card,
                        now_ts() - s.started
                    ),
                ),
                Some(s) => done(t0, s.ok == Some(true), &s.output),
            }),
            _ => Err(AdapterError::UnknownId(action_id.to_owned())),
        }
    }

    async fn decision_log(&self, query: Query) -> Result<Value, AdapterError> {
        let mut cache = self.inner.log_cache.lock().await;
        let ttl = LOG_TTL.min(*lock(&self.inner.ttl));
        cache.retain(|(_, at, _)| at.elapsed().as_secs_f64() < ttl);
        if let Some((_, _, v)) = cache.iter().find(|(q, _, _)| *q == query) {
            return Ok(v.clone());
        }
        let dir = self.inner.ctx.paths.get("decision_records_dir").cloned();
        let q = query.clone();
        let v = runviz::blocking(move || {
            Ok(decision_log::read(&dir.unwrap_or_default(), &q, now_ts()))
        })
        .await?;
        if cache.len() >= 4 {
            cache.remove(0);
        }
        cache.push((query, Instant::now(), v.clone()));
        Ok(v)
    }

    async fn decision_evals(&self) -> Result<Value, AdapterError> {
        let dir = self.inner.dir().map(|d| d.join("results"));
        runviz::blocking(move || Ok(decision_log::read_evals(&dir.unwrap_or_default()))).await
    }

    async fn decide(&self, mut request: Map<String, Value>) -> Result<Value, AdapterError> {
        let purpose = request
            .shift_remove("purpose")
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| "try-it".to_owned());
        let failed = |m: String| AdapterError::failed("DecideError", m);
        // the text to judge goes to this address, so the rule the settings apply to every URL is applied here as well
        if validate_url(&self.inner.base_url(), &self.inner.allowed_hosts).is_err() {
            return Err(failed(
                "urls.decision must be a plain http address on an allowed (loopback) host".into(),
            ));
        }
        let t0 = Instant::now();
        let rb = self
            .inner
            .ctx
            .http
            .client
            .post(format!("{}/v1/systemone", self.inner.base_url()))
            .header("X-Decision-Client", "nemo-console")
            .header("X-Decision-Purpose", purpose)
            .json(&Value::Object(request));
        let r = match self.inner.ctx.http.send(rb, DECIDE_TIMEOUT).await {
            Ok(r) => r,
            Err(e) if e.is_timeout() => {
                return Err(failed("the engine did not answer in time".into()));
            }
            Err(_) => {
                return Err(AdapterError::FileNotFound(
                    "the decision model is not running: start it on the Actions tab".to_owned(),
                ));
            }
        };
        let total_ms = t0.elapsed().as_secs_f64() * 1000.0;
        if r.body.len() > MAX_REPLY {
            return Err(failed("the engine's answer is too large".into()));
        }
        let v = r.json().unwrap_or(Value::Null);
        if r.status == 503 && v.get("error").and_then(|e| e.get("code")) == Some(&json!("busy")) {
            return Err(failed("too many decisions at once: try again".into()));
        }
        if matches!(r.status, 502 | 503) {
            return Err(AdapterError::FileNotFound(
                "the engine behind the gateway does not answer: it is loading or stopped"
                    .to_owned(),
            ));
        }
        if r.status != 200 {
            let e = v.get("error").unwrap_or(&v);
            let msg = e
                .get("message")
                .or_else(|| e.get("detail"))
                .map_or_else(|| wsb::json_str(e), wsb::json_str);
            return Err(failed(format!(
                "the engine refused the request ({}): {}",
                r.status,
                pystr::head(&msg, 400)
            )));
        }
        let Some(answers) = v.get("answers").filter(|a| a.is_object()) else {
            return Err(failed("the engine's answer has no answers".into()));
        };
        let engine_ms = r
            .header("server-timing")
            .and_then(|s| s.strip_prefix("engine;dur="))
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|x| x.is_finite());
        let trace = r
            .header("x-trace-id")
            .filter(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()));
        Ok(
            json!({"model": v.get("model"), "answers": answers, "usage": v.get("usage"), "trace_id": trace,
            "engine_ms": engine_ms, "total_ms": total_ms}),
        )
    }
}

/// Build the adapter (no configure hook).
pub fn build(ctx: &AdapterContext, cfg: &Settings) -> Result<AdapterRef, AdapterError> {
    Ok(Arc::new(DecisionAdapter::new(
        ctx.clone(),
        &cfg.allowed_url_hosts,
    )))
}
