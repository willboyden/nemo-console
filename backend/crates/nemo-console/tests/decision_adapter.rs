//! Nemotron Decision (addendum 9.18, ADR-0022, PORTING.md D-45): the decision log reader, the request check, the
//! adapter over a fake launcher and a fake gateway, and the three routes with their roles. Hermetic: synthetic records
//! in a temp dir, no Docker, no GPU, no real port (wiremock or the closed port).
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::cast_precision_loss,
    clippy::needless_pass_by_value,
    clippy::redundant_clone
)]

mod common;
#[path = "fixtures/dcgm/support.rs"]
mod support;

use std::collections::HashMap;
use std::os::unix::fs::symlink;
use std::path::Path;
use std::sync::Arc;

use nemo_console::adapters::base::{AdapterError, CommandRunner, SystemAdapter};
use nemo_console::adapters::decision::{
    DecisionAdapter, check_request, parse_gateway_metrics, parse_status,
};
use nemo_console::adapters::decision_log::{
    Query, bin_of, parse_line, read, read_capped, read_evals,
};
use nemo_console::config::settings_for_test;
use nemo_console::container::{AppState, Overrides, build_container};
use nemo_console::domain::models::{Danger, Health, Role, SystemId, now_ts};
use nemo_console::services::audit::{summarize_body, summarize_request};
use nemo_console::services::environ::Environ;
use nemo_console::services::http::Http;
use nemo_console::services::plumbing::gmtime;
use serde_json::{Map, Value, json};
use support::{CLOSED, FakeRunner, ok, rc, with};
use wiremock::matchers::{body_partial_json, header, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const L: &str = "decision-local";
/// Planted where private text could be; no answer may carry it.
const MARK: &str = "ZZMARKERZZ";
const UP: &str = r#"{"engine":"running","gateway":"running","card":"ws","cards":[{"id":"ws","free_mib":80000},{"id":"maxq","free_mib":null}],"weights":true,"image":true,"healthy":true,"need_mib":16000}"#;
const STOPPED: &str = r#"{"engine":"absent","gateway":"absent","card":null,"cards":[{"id":"ws","free_mib":97000}],"weights":true,"image":true,"healthy":false,"need_mib":16000}"#;

fn rec(ts: f64, client: &str, status: u64, ms: f64, answers: Value) -> Value {
    json!({"v": 1, "ts": ts, "trace_id": "a".repeat(32), "span_id": "b".repeat(16), "client": client,
        "purpose": "triage", "status": status, "duration_ms": ms, "engine_ms": ms - 1.0, "state_kind": "text",
        "state_chars": 40, "layout": "default", "questions": 1, "input_tokens": 90, "model": "m",
        "secret_extra": MARK, "answers": answers})
}

fn choice(p: f64, picked: &str) -> Value {
    json!([{"id": "team", "type": "choice", "options": 2, "picked": picked, "p_top": p, "margin": 2.0 * p - 1.0,
        "top": [[picked, p], ["other", 1.0 - p]], "note": MARK}])
}

fn write_log(dir: &Path, at: f64, lines: &[String]) {
    let f = dir.join(format!("decisions-{}.jsonl", &gmtime(at, true)[..8]));
    let mut old = std::fs::read_to_string(&f).unwrap_or_default();
    old.push_str(&lines.join("\n"));
    old.push('\n');
    std::fs::write(f, old).unwrap();
}

fn query(window: &str) -> Query {
    Query {
        window: window.to_owned(),
        client: None,
        purpose: None,
        limit: 100,
    }
}

// ── the log ─────────────────────────────────────────────────────────────────────────────────────

#[test]
fn the_log_is_aggregated_over_the_window() {
    let tmp = tempfile::tempdir().unwrap();
    let now = 1_800_000_000.0; // mid-day UTC
    let lines: Vec<String> = [
        rec(now - 100.0, "agent-a", 200, 20.0, choice(0.95, "billing")),
        rec(now - 50.0, "agent-a", 200, 30.0, choice(0.55, "ops")),
        rec(now - 10.0, "agent-b", 200, 40.0, choice(1.0, "billing")),
        rec(now - 5.0, "agent-b", 502, 3.0, json!([])),
        rec(now - 7_000.0, "old", 200, 9.0, choice(0.9, "billing")), // outside 1h
    ]
    .iter()
    .map(Value::to_string)
    .chain(["not json".to_owned(), "[]".to_owned()])
    .collect();
    write_log(tmp.path(), now, &lines);

    let v = read(tmp.path(), &query("1h"), now);
    assert_eq!(
        (v["total"].as_u64(), v["errors"].as_u64()),
        (Some(4), Some(1))
    );
    assert_eq!(v["skipped"], 2);
    assert_eq!(
        (&v["truncated"], &v["covered_from"]),
        (&json!(false), &Value::Null)
    );
    assert_eq!(v["latency"]["p50"], 30.0);
    assert_eq!(v["latency"]["max"], 40.0, "a failed call is not a latency");
    assert_eq!(v["engine"]["p50"], 29.0);
    assert_eq!(
        v["clients"],
        json!([{"name": "agent-a", "count": 2}, {"name": "agent-b", "count": 2}])
    );
    let series = v["series"].as_array().unwrap();
    assert_eq!(series.len(), 60);
    assert_eq!(
        series
            .iter()
            .map(|b| b["count"].as_u64().unwrap())
            .sum::<u64>(),
        4
    );
    assert!(
        series[0]["p50_ms"].is_null(),
        "an empty bucket has no latency, not 0"
    );
    assert_eq!(
        v["to"].as_i64().unwrap() - v["from"].as_i64().unwrap(),
        3600
    );
    let bins = v["confidence"]["by_type"]["choice"].as_array().unwrap();
    assert_eq!(
        (&bins[19], &bins[11]),
        (&json!(2), &json!(1)),
        "0.95 and 1.0 in the last bin, 0.55 in bin 11"
    );
    let q = &v["questions"][0];
    assert_eq!(
        (q["id"].as_str(), q["count"].as_u64(), q["low"].as_u64()),
        (Some("team"), Some(3), Some(1))
    );
    assert_eq!(q["picked"][0], json!({"name": "billing", "count": 2}));
    let rows = v["rows"].as_array().unwrap();
    assert_eq!(rows[0]["status"], 502, "newest first");
    assert_eq!(rows[2]["min_p_top"], 0.55);
    assert!(!v.to_string().contains(MARK), "unknown fields never pass");

    let one = Query {
        client: Some("agent-b".to_owned()),
        limit: 1,
        ..query("1h")
    };
    let v = read(tmp.path(), &one, now);
    assert_eq!(
        (v["total"].as_u64(), v["rows"].as_array().unwrap().len()),
        (Some(2), 1)
    );
    assert_eq!(
        v["clients"].as_array().unwrap().len(),
        2,
        "the filter lists stay whole"
    );
    assert_eq!(read(tmp.path(), &query("24h"), now)["total"], 5);
}

#[test]
fn the_log_spans_days_and_says_when_it_was_cut() {
    let tmp = tempfile::tempdir().unwrap();
    let now = 1_800_000_000.0;
    for back in 0..9 {
        let at = now - f64::from(back) * 86_400.0;
        let lines: Vec<String> = (0..50)
            .map(|i| rec(at - f64::from(50 - i), "a", 200, 10.0, choice(0.9, "x")).to_string())
            .collect();
        write_log(tmp.path(), at, &lines);
    }
    let v = read(tmp.path(), &query("7d"), now);
    assert_eq!(
        (v["total"].as_u64(), v["truncated"].as_bool()),
        (Some(350), Some(false))
    );
    assert_eq!(v["series"].as_array().unwrap().len(), 84);
    let cut = read_capped(tmp.path(), &query("7d"), now, 30_000);
    assert_eq!(cut["truncated"], true);
    let n = cut["total"].as_u64().unwrap();
    assert!(n > 40 && n < 120, "{n}");
    assert_eq!(
        cut["skipped"], 0,
        "the partial first line is not a bad record"
    );
    assert!(cut["covered_from"].as_f64().unwrap() > now - 3.0 * 86_400.0);
}

#[test]
fn an_absent_log_is_empty_and_links_are_not_followed() {
    let tmp = tempfile::tempdir().unwrap();
    let now = 1_800_000_000.0;
    let v = read(&tmp.path().join("none"), &query("24h"), now);
    assert_eq!(
        (v["total"].as_u64(), v["series"].as_array().unwrap().len()),
        (Some(0), 96)
    );
    assert!(v["latency"].is_null());
    let real = tmp.path().join("elsewhere");
    std::fs::write(&real, rec(now - 5.0, "a", 200, 5.0, json!([])).to_string()).unwrap();
    let dir = tmp.path().join("records");
    std::fs::create_dir(&dir).unwrap();
    symlink(
        &real,
        dir.join(format!("decisions-{}.jsonl", &gmtime(now, true)[..8])),
    )
    .unwrap();
    assert_eq!(read(&dir, &query("24h"), now)["total"], 0);
}

#[test]
fn malformed_records_are_dropped() {
    let now = 1_800_000_000.0;
    let good = rec(now, "a", 200, 5.0, choice(0.8, "x"));
    let parse = |v: &Value| parse_line(v.to_string().as_bytes(), now);
    assert!(parse(&good).is_some());
    for (k, bad) in [
        ("ts", json!(now + 3600.0)),
        ("ts", json!("now")),
        ("trace_id", json!("<b>")),
        ("client", json!("UPPER")),
        ("purpose", json!("a b")),
        ("status", json!(7)),
        ("duration_ms", json!(-1)),
    ] {
        let mut v = good.clone();
        v[k] = bad.clone();
        assert!(parse(&v).is_none(), "{k} = {bad}");
    }
    let mut v = good.clone();
    v["answers"] = json!([{"id": "line\nbreak", "type": "choice"}, {"id": "ok", "type": "wat", "p_top": 7,
        "picked": "p".repeat(81), "top": [["x"], ["y", 2], ["z", 0.5]]}, 5]);
    v["layout"] = json!("odd");
    let r = parse(&v).unwrap();
    assert_eq!((r.answers.len(), r.layout), (1, "other"));
    let a = &r.answers[0];
    assert_eq!(
        (a.type_, a.p_top, a.picked.clone(), a.top.clone()),
        ("other", None, None, vec![("z".to_owned(), 0.5)])
    );
    assert!(parse_line(&vec![b'['; 60_000], now).is_none());
    assert_eq!(
        (bin_of(0.0), bin_of(0.5), bin_of(1.0), bin_of(f64::NAN)),
        (0, 10, 19, 0)
    );
}

#[test]
fn evals_are_read_bounded_and_checked() {
    let tmp = tempfile::tempdir().unwrap();
    assert_eq!(read_evals(tmp.path()), json!({"evals": []}));
    std::fs::write(
        tmp.path().join("evals.json"),
        json!({"evals": [
            {"id": "cmd", "title": "Shell\u{7} commands", "date": "2026-12-15", "n": 10, "layout": "state_sees_own_question",
             "metrics": [{"name": "accuracy", "value": 0.9, "unit": "ratio"}, {"name": "bad", "value": "x"}], "note": "n", "extra": MARK},
            {"id": "NO", "title": "t", "metrics": []}, 7]})
        .to_string(),
    )
    .unwrap();
    let v = read_evals(tmp.path());
    assert_eq!(v["evals"].as_array().unwrap().len(), 1);
    assert_eq!(v["evals"][0]["title"], "Shell commands");
    assert_eq!(
        v["evals"][0]["metrics"],
        json!([{"name": "accuracy", "value": 0.9, "unit": "ratio"}])
    );
    assert!(!v.to_string().contains(MARK));
}

// ── the request ─────────────────────────────────────────────────────────────────────────────────

#[test]
fn a_decide_request_is_checked_before_anything_is_sent() {
    let q = |q: Value| json!({"state": "s", "questions": {"q": q}});
    for good in [
        q(json!({"type": "choice", "criteria": {"a": null, "b": "B"}})),
        q(json!({"type": "noul", "instructions": "Is it?"})),
        q(json!({"type": "noul", "criteria": {"true": "yes"}})),
        q(json!({"type": "score", "criteria": ["low", "high"], "instructions": null})),
        json!({"state": {"a": 1}, "questions": {"q": {"type": "noul", "instructions": "?"}}, "layout": null, "purpose": "triage"}),
    ] {
        check_request(&good).unwrap_or_else(|e| panic!("{good}: {e}"));
    }
    let many: Map<String, Value> = (0..65)
        .map(|i| {
            (
                format!("q{i}"),
                json!({"type": "noul", "instructions": "?"}),
            )
        })
        .collect();
    for bad in [
        Value::Null,
        json!({"questions": {"q": {"type": "noul", "instructions": "?"}}}),
        json!({"state": " ", "questions": {"q": {"type": "noul", "instructions": "?"}}}),
        json!({"state": 5, "questions": {"q": {"type": "noul", "instructions": "?"}}}),
        json!({"state": "s", "questions": {}}),
        json!({"state": "s", "questions": many}),
        json!({"state": "s", "questions": {"a\nb": {"type": "noul", "instructions": "?"}}}),
        q(json!({"type": "choice", "criteria": {"a": null}})),
        q(json!({"type": "choice", "criteria": ["a", "b"]})),
        q(json!({"type": "score", "criteria": ["a"]})),
        q(json!({"type": "noul"})),
        q(json!({"type": "noul", "instructions": " "})),
        q(json!({"type": "noul", "instructions": "?", "criteria": {"maybe": "x"}})),
        q(json!({"type": "chat", "instructions": "?"})),
        q(json!({"type": "noul", "instructions": "?", "model": "x"})),
        json!({"state": "s", "questions": {"q": {"type": "noul", "instructions": "?"}}, "layout": "x"}),
        json!({"state": "s", "questions": {"q": {"type": "noul", "instructions": "?"}}, "purpose": "A B"}),
        json!({"state": "s", "questions": {"q": {"type": "noul", "instructions": "?"}}, "model": "x"}),
    ] {
        assert!(check_request(&bad).is_err(), "{bad}");
    }
}

#[test]
fn the_audit_row_of_a_decision_holds_sizes_only() {
    const P: &str = "/api/v1/systems/decision/decide";
    let s = summarize_request(
        P,
        &json!({"state": "0123456789", "questions": {"q": {"instructions": MARK}}, "layout": "state_sees_no_questions",
            "purpose": "triage"}),
    );
    assert_eq!(
        s,
        json!({"state": "[10 chars]", "questions": "[1 questions]", "layout": "state_sees_no_questions",
            "purpose": "triage"})
    );
    // a refused request is audited too: whatever was sent in the wrong place must not be kept
    let s = summarize_request(
        P,
        &json!({"State": MARK, MARK: 1, "state": [MARK], "questions": MARK, "layout": MARK, "purpose": format!("a {MARK}")}),
    );
    assert!(!s.to_string().contains(MARK), "{s}");
    assert_eq!(s["unknown_fields"], 2);
    assert!(summarize_request(P, &json!([MARK])).is_string());
    // every other route keeps its rule
    let other = json!({"params": {"state": "x"}, "content": "abc"});
    assert_eq!(
        summarize_request("/api/v1/settings", &other),
        summarize_body(&other)
    );
}

// ── the adapter ─────────────────────────────────────────────────────────────────────────────────

fn adapter(runner: &Arc<FakeRunner>, url: &str, dir: &Path) -> Arc<DecisionAdapter> {
    let ctx = support::ctx(
        Arc::clone(runner),
        &[("decision", url)],
        &[
            ("decision_dir", dir),
            ("decision_records_dir", &dir.join("records")),
        ],
        &dir.join("state"),
    );
    let a = DecisionAdapter::new(ctx, &["127.0.0.1".to_owned()]);
    a.set_status_ttl(0.0);
    Arc::new(a)
}

fn launcher(status: &'static str) -> Arc<FakeRunner> {
    let r = FakeRunner::new();
    r.on_prefix(&[L, "status-json"], support::fixed(ok(status)));
    r
}

#[tokio::test]
async fn status_tells_stopped_loading_up_and_not_installed_apart() {
    let tmp = tempfile::tempdir().unwrap();
    let st = |s: &'static str| {
        let a = adapter(&launcher(s), CLOSED, tmp.path());
        async move { a.status().await.unwrap() }
    };
    let up = st(UP).await;
    assert_eq!(
        (up.health, up.summary.as_str()),
        (Health::Up, "serving on the ws card")
    );
    assert_eq!((up.problems.len(), up.endpoints.len()), (0, 1));
    let down = st(STOPPED).await;
    assert_eq!(
        (down.health, down.problems[0].code.as_str()),
        (Health::Off, "decision.stopped")
    );
    let loading = st(
        r#"{"engine":"running","gateway":"running","weights":true,"image":true,"healthy":false}"#,
    )
    .await;
    assert_eq!(
        (loading.health, loading.problems[0].code.as_str()),
        (Health::Degraded, "decision.loading")
    );
    let bare = st(r#"{"engine":"absent","weights":false,"image":false}"#).await;
    let codes: Vec<&str> = bare.problems.iter().map(|p| p.code.as_str()).collect();
    assert_eq!(codes, ["decision.no_weights", "decision.no_image"]);
    assert_eq!(bare.health, Health::Down, "cannot start: not merely off");
    let crashed =
        st(r#"{"engine":"exited","gateway":"running","weights":true,"image":true}"#).await;
    assert_eq!(
        (crashed.health, crashed.problems[0].code.as_str()),
        (Health::Down, "decision.exited")
    );
    let none = adapter(&FakeRunner::new(), CLOSED, tmp.path())
        .status()
        .await
        .unwrap();
    assert_eq!(
        (none.health, none.problems[0].code.as_str()),
        (Health::Down, "decision.not_installed")
    );
    let odd =
        parse_status(r#"{"engine":"<x>","card":"--help","cards":[{"id":"zz","free_mib":1}]}"#)
            .unwrap();
    assert_eq!(
        (odd.engine.as_str(), odd.card, odd.cards.len()),
        ("unknown", None, 0)
    );
}

#[tokio::test]
async fn actions_pass_only_checked_arguments() {
    let tmp = tempfile::tempdir().unwrap();
    let r = launcher(STOPPED);
    r.on_prefix(
        &[L, "up"],
        with(|_| rc(1, "RESULT: REFUSED the ws card has 900 MiB free", "")),
    );
    r.on_prefix(&[L, "log"], support::fixed(ok("a line")));
    let a = adapter(&r, CLOSED, tmp.path());
    let run = |id: &'static str, p: Value| {
        let a = Arc::clone(&a);
        async move { a.run_action(id, p.as_object().unwrap()).await.unwrap() }
    };
    assert!(!run("up", json!({"card": "ws; rm"})).await.ok);
    assert!(!run("log", json!({"lines": 5000})).await.ok);
    assert!(
        r.argvs().iter().all(|v| v[1] == "status-json"),
        "nothing ran for a refused argument"
    );
    assert!(run("log", json!({"lines": 12})).await.ok);
    assert_eq!(r.argvs().last().unwrap(), &[L, "log", "12"]);
    assert!(run("up", json!({"card": "maxq"})).await.ok);
    for _ in 0..200 {
        if a.last_start().unwrap().finished.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert!(
        r.argvs()
            .contains(&vec![L.to_owned(), "up".to_owned(), "maxq".to_owned()])
    );
    let last = run("last_start", json!({})).await;
    assert!(!last.ok && last.output.contains("REFUSED"));
    assert!(
        a.status()
            .await
            .unwrap()
            .problems
            .iter()
            .any(|p| p.code == "decision.last_start_failed")
    );
    assert!(matches!(
        a.run_action("rm", &Map::new()).await,
        Err(AdapterError::UnknownId(_))
    ));
    for s in a.actions().unwrap() {
        assert_eq!(
            s.danger == Danger::Safe,
            !["up", "down"].contains(&s.id.as_str()),
            "{}",
            s.id
        );
    }
}

#[tokio::test]
async fn metrics_come_from_the_gateway_and_are_never_made_up() {
    let text = "# TYPE decision_gw_requests_total counter\n\
        decision_gw_requests_total{client=\"a\",code=\"200\",purpose=\"p\"} 7\n\
        decision_gw_requests_total{client=\"a\",code=\"502\",purpose=\"p\"} 2\n\
        decision_gw_answers_total{type=\"choice\"} 5\ndecision_gw_answers_total{type=\"odd\"} 1\n\
        decision_gw_input_tokens_total 900\ndecision_gw_in_flight 1\ndecision_gw_engine_seconds_sum nan\n";
    let m: HashMap<String, f64> = parse_gateway_metrics(text)
        .into_iter()
        .map(|p| {
            (
                format!(
                    "{}{}",
                    p.key,
                    p.labels.values().cloned().collect::<String>()
                ),
                p.value,
            )
        })
        .collect();
    assert_eq!(
        (
            m["dec.requests_total"],
            m["dec.errors_total"],
            m["dec.in_flight"]
        ),
        (9.0, 2.0, 1.0)
    );
    assert_eq!(
        (m["dec.answers_totalchoice"], m["dec.answers_totalother"]),
        (5.0, 1.0)
    );

    let tmp = tempfile::tempdir().unwrap();
    let s = adapter(&launcher(UP), CLOSED, tmp.path())
        .metrics()
        .await
        .unwrap();
    let keys: Vec<&str> = s.points.iter().map(|p| p.key.as_str()).collect();
    assert_eq!(
        keys,
        ["dec.up", "dec.card_free_mib"],
        "an unreachable gateway adds no zeros"
    );
    let gone = adapter(&FakeRunner::new(), CLOSED, tmp.path())
        .metrics()
        .await
        .unwrap();
    assert!(!gone.available && gone.error.is_some());
}

#[tokio::test]
async fn files_are_read_only_and_stay_in_the_lane() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::write(tmp.path().join("docker-compose.yml"), "name: x\n").unwrap();
    std::fs::create_dir(tmp.path().join("gateway")).unwrap();
    symlink("/etc/hostname", tmp.path().join("gateway/gateway.py")).unwrap();
    let a = adapter(&launcher(UP), CLOSED, tmp.path());
    assert!(
        a.config_files()
            .unwrap()
            .iter()
            .all(|f| !f.editable && f.why_readonly.is_some())
    );
    assert_eq!(a.read_config("compose").await.unwrap().content, "name: x\n");
    assert!(a.read_config("gateway").await.is_err());
    assert!(a.read_config("../x").await.is_err());
    assert!(!a.post_apply("compose", true).await.unwrap().ok);
}

// ── the routes ──────────────────────────────────────────────────────────────────────────────────

struct App {
    _tmp: tempfile::TempDir,
    st: Arc<AppState>,
    viewer: String,
    admin: String,
}

fn app(url: &str) -> App {
    let tmp = tempfile::tempdir().unwrap();
    let lane = tmp.path().join("lane");
    std::fs::create_dir_all(lane.join("records")).unwrap();
    let now = now_ts();
    write_log(
        &lane.join("records"),
        now,
        &[rec(now - 1.0, "agent-a", 200, 20.0, choice(0.95, "x")).to_string()],
    );
    let mut adapters: HashMap<SystemId, Arc<dyn SystemAdapter>> = HashMap::new();
    adapters.insert(SystemId::Decision, adapter(&launcher(UP), url, &lane));
    for sid in SystemId::ALL {
        adapters
            .entry(sid)
            .or_insert_with(|| common::FakeAdapter::new(sid, None) as Arc<dyn SystemAdapter>);
    }
    let st = build_container(
        settings_for_test(json!({
            "state_dir": tmp.path().join("state").to_string_lossy(),
            "frontend_dir": tmp.path().join("front").to_string_lossy(),
            "repo_root": tmp.path().join("repo").to_string_lossy(),
            "background_tasks": false, "trust_loopback": false,
        })),
        Overrides {
            adapters,
            runner: Some(Arc::new(common::FakeRunner::default()) as Arc<dyn CommandRunner>),
            http: Some(Http::new().unwrap()),
            registry: None,
            environ: Some(Environ::from_pairs(&[])),
        },
    )
    .unwrap();
    let viewer = st.auth.mint(Role::Viewer, "").unwrap().1;
    let admin = st.auth.mint(Role::Admin, "").unwrap().1;
    App {
        _tmp: tmp,
        st,
        viewer,
        admin,
    }
}

impl App {
    async fn get(&self, p: &str) -> common::TestResp {
        common::TestReq::new(Arc::clone(&self.st), "GET", p)
            .client("192.0.2.10")
            .token(&self.viewer)
            .send()
            .await
    }
    async fn decide(&self, system: &str, key: &str, body: &Value) -> common::TestResp {
        common::TestReq::new(
            Arc::clone(&self.st),
            "POST",
            &format!("/api/v1/systems/{system}/decide"),
        )
        .client("192.0.2.10")
        .token(key)
        .json(body.clone())
        .send()
        .await
    }
}

#[tokio::test]
async fn the_log_routes_answer_viewers_and_only_for_this_system() {
    let a = app(CLOSED);
    let r = a
        .get("/api/v1/systems/decision/decision-log?window=1h&client=agent-a&purpose=&limit=5")
        .await;
    assert_eq!(
        (r.status, r.json()["total"].as_u64()),
        (200, Some(1)),
        "{}",
        r.text()
    );
    assert_eq!(
        a.get("/api/v1/systems/decision/decision-log").await.json()["window"],
        "24h"
    );
    assert_eq!(
        a.get("/api/v1/systems/decision/decision-evals")
            .await
            .json(),
        json!({"evals": []})
    );
    for bad in [
        "window=2h",
        "client=A%20B",
        "purpose=..%2Fx",
        "limit=0",
        "limit=501",
    ] {
        assert_eq!(
            a.get(&format!("/api/v1/systems/decision/decision-log?{bad}"))
                .await
                .status,
            422,
            "{bad}"
        );
    }
    for p in ["decision-log", "decision-evals"] {
        assert_eq!(
            a.get(&format!("/api/v1/systems/flare/{p}")).await.status,
            404
        );
    }
}

#[tokio::test]
async fn deciding_is_admin_only_proxied_and_not_kept() {
    let gw = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/v1/systemone"))
        .and(header("x-decision-client", "nemo-console"))
        .and(header("x-decision-purpose", "triage"))
        .and(body_partial_json(json!({"state": MARK, "read_kwargs": {"decision_attention_layout": "state_sees_no_questions"}})))
        .respond_with(
            ResponseTemplate::new(200)
                .insert_header("X-Trace-Id", "c".repeat(32).as_str())
                .insert_header("Server-Timing", "engine;dur=17.25")
                .set_body_json(json!({"model": "m", "answers": {"q": {"noul": 0.9}}, "usage": {"input_tokens": 5}})),
        )
        .mount(&gw)
        .await;
    let a = app(&gw.uri());
    let body = json!({"state": MARK, "questions": {"q": {"type": "noul", "instructions": MARK}},
        "layout": "state_sees_no_questions", "purpose": "triage"});
    assert_eq!(a.decide("decision", &a.viewer, &body).await.status, 403);
    assert_eq!(a.decide("flare", &a.admin, &body).await.status, 404);
    let r = a.decide("decision", &a.admin, &body).await;
    assert_eq!(r.status, 200, "{}", r.text());
    let v = r.json();
    assert_eq!(
        (v["answers"]["q"]["noul"].as_f64(), v["engine_ms"].as_f64()),
        (Some(0.9), Some(17.25))
    );
    assert_eq!(v["trace_id"], "c".repeat(32));
    assert_eq!(
        a.decide("decision", &a.admin, &json!({"state": "s"}))
            .await
            .json()["error"]["code"],
        "invalid_request"
    );
    let audit = common::TestReq::new(Arc::clone(&a.st), "GET", "/api/v1/audit?system=decision")
        .client("192.0.2.10")
        .token(&a.admin)
        .send()
        .await
        .text();
    assert!(
        audit.contains("/decide") && !audit.contains(MARK),
        "{audit}"
    );
}

#[tokio::test]
async fn a_failed_decision_says_which_kind() {
    let ask = json!({"state": "s", "questions": {"q": {"type": "noul", "instructions": "?"}}});
    let a = app(CLOSED);
    let r = a.decide("decision", &a.admin, &ask).await;
    assert_eq!(
        (
            r.status,
            r.json()["error"]["code"].as_str().unwrap().to_owned()
        ),
        (503, "not_running".to_owned())
    );
    for (code, want, kind) in [
        (502, 503, "not_running"),
        (422, 502, "decide_failed"),
        (200, 502, "decide_failed"),
    ] {
        let gw = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(code)
                    .set_body_json(json!({"error": {"message": "too many tokens"}})),
            )
            .mount(&gw)
            .await;
        let a = app(&gw.uri());
        let r = a.decide("decision", &a.admin, &ask).await;
        let e = r.json()["error"].clone();
        assert_eq!((r.status, e["code"].as_str().unwrap()), (want, kind), "{e}");
        if code == 422 {
            assert!(e["message"].as_str().unwrap().contains("too many tokens"));
        }
    }
}

#[test]
fn the_openapi_entries_match_the_code() {
    use nemo_console::adapters::decision_log::{DEFAULT_WINDOW, MAX_ROWS, WINDOWS};
    let doc: Value = serde_json::from_str(nemo_console::api::admin::OPENAPI_JSON).unwrap();
    let p =
        |r: &str, m: &str| doc["paths"][format!("/api/v1/systems/{{system_id}}/{r}")][m].clone();
    let log = p("decision-log", "get");
    let params = log["parameters"].as_array().unwrap();
    let names: Vec<&str> = params.iter().map(|x| x["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["system_id", "window", "client", "purpose", "limit"]);
    let windows: Vec<&str> = WINDOWS.iter().map(|(w, _, _)| *w).collect();
    assert_eq!(params[1]["schema"]["enum"], json!(windows));
    assert_eq!(params[1]["schema"]["default"], DEFAULT_WINDOW);
    assert_eq!(params[4]["schema"]["maximum"], MAX_ROWS);
    for (r, m) in [
        ("decision-log", "get"),
        ("decision-evals", "get"),
        ("decide", "post"),
    ] {
        assert!(
            p(r, m)["description"].as_str().unwrap().contains("9.18"),
            "{r}"
        );
    }
}

// ── Switchyard's decision judge (0.4.0) in the config checks ────────────────────────────────────

#[test]
fn switchyard_checks_know_decision_judges() {
    use nemo_console::adapters::switchyard::{key_env_names, semantic_check};
    use nemo_console::services::pytoml::loads;
    let toml = |endpoint: &str, judge: &str, dclient: &str| {
        format!(
            "[llm_clients.r]\nbase_url = \"http://litellm:4000/v1\"\napi_key_env = \"ROUTER_KEY\"\n\
             [decision_clients.d]\nformat = \"system_one\"\nendpoint = \"{endpoint}\"\napi_key_env = \"DECISION_API_KEY\"\n\
             [decision_targets.judge]\nid = \"m\"\ndecision_client = \"{dclient}\"\n\
             [targets.a]\nid = \"a\"\nllm_client = \"r\"\n\
             [routes.x]\nid = \"x\"\ntype = \"stage_router\"\ncapable_target = \"a\"\nefficient_target = \"a\"\n\
             [routes.x.classifier]\ntarget = \"{judge}\"\n"
        )
    };
    let errors = |t: String| -> Vec<String> {
        semantic_check(&loads(&t).unwrap())
            .into_iter()
            .map(|d| d.message)
            .collect()
    };
    let good = toml("http://decision:8000/v1/systemone", "judge", "d");
    assert_eq!(errors(good.clone()), Vec::<String>::new());
    assert_eq!(
        key_env_names(good.as_bytes()),
        ["DECISION_API_KEY", "ROUTER_KEY"]
    );
    let e = errors(toml(
        "https://decisions.example.com/v1/systemone",
        "judge",
        "d",
    ));
    assert!(
        e.len() == 1 && e[0].contains("decision_client 'd'") && !e[0].contains("base_url"),
        "{e:?}"
    );
    assert!(
        errors(toml("http://decision:8000/v1/systemone", "nope", "d"))[0]
            .contains("classifier.target")
    );
    assert!(
        errors(toml("http://decision:8000/v1/systemone", "judge", "zz"))[0]
            .contains("decision target 'judge'")
    );
    // a decision model cannot answer a turn
    let t = good.replace("capable_target = \"a\"", "capable_target = \"judge\"");
    assert!(errors(t)[0].contains("capable_target"));
    // only credential-like names reach the dry run's argv
    let odd = "[llm_clients.a]\napi_key_env = \"LD_PRELOAD\"\n[llm_clients.b]\napi_key_env = \"X=1 --privileged KEY\"\n\
               [llm_clients.c]\napi_key_env = 5\n";
    assert_eq!(key_env_names(odd.as_bytes()), Vec::<String>::new());
    assert_eq!(key_env_names(b"not toml ["), Vec::<String>::new());
}

#[tokio::test]
async fn a_start_never_waits_for_a_probe_and_never_stays_open() {
    let tmp = tempfile::tempdir().unwrap();
    let r = FakeRunner::new();
    let slow: support::Respond = Arc::new(|_| {
        Box::pin(async {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            Ok(ok(STOPPED))
        })
    });
    r.on_prefix(&[L, "status-json"], slow);
    r.on_prefix(&[L, "up"], with(|_| panic!("the launcher task dies")));
    let a = adapter(&r, CLOSED, tmp.path());
    let b = Arc::clone(&a);
    let probe = tokio::spawn(async move { b.status().await });
    tokio::time::sleep(std::time::Duration::from_millis(30)).await; // the probe holds the status lock now
    let params = Map::new();
    let up = a.run_action("up", &params);
    let res = tokio::time::timeout(std::time::Duration::from_secs(2), up).await;
    assert!(res.expect("waited for the probe").unwrap().ok);
    for _ in 0..200 {
        if a.last_start().unwrap().finished.is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let s = a.last_start().unwrap();
    assert_eq!(
        (s.ok, s.output.as_str()),
        (Some(false), "the start was interrupted")
    );
    probe.abort();
}

#[tokio::test]
async fn the_log_is_read_once_for_many_viewers_and_rows_are_bounded() {
    let tmp = tempfile::tempdir().unwrap();
    let rd = tmp.path().join("records");
    std::fs::create_dir(&rd).unwrap();
    let now = now_ts();
    let many: Vec<Value> = (0..64)
        .map(|i| json!({"id": format!("q{i}"), "type": "noul", "options": 2, "p_top": 0.9}))
        .collect();
    write_log(
        &rd,
        now,
        &[rec(now - 1.0, "a", 200, 5.0, json!(many)).to_string()],
    );
    let a = adapter(&launcher(UP), CLOSED, tmp.path());
    a.set_status_ttl(60.0);
    let v = a.decision_log(query("1h")).await.unwrap();
    assert_eq!(v["rows"][0]["answers"].as_array().unwrap().len(), 16);
    assert_eq!(v["questions"].as_array().unwrap().len(), 40);
    write_log(
        &rd,
        now,
        &[rec(now - 0.5, "a", 200, 5.0, json!([])).to_string()],
    );
    assert_eq!(
        a.decision_log(query("1h")).await.unwrap()["total"],
        1,
        "answered from the cache"
    );
    assert_eq!(
        a.decision_log(query("24h")).await.unwrap()["total"],
        2,
        "another question reads again"
    );
}

#[tokio::test]
async fn the_text_is_never_sent_off_the_machine() {
    let tmp = tempfile::tempdir().unwrap();
    let ask = check_request(
        &json!({"state": "s", "questions": {"q": {"type": "noul", "instructions": "?"}}}),
    )
    .unwrap();
    for url in [
        "http://decisions.example.com",
        "http://192.0.2.7:8037",
        "http://127.0.0.1@evil.example:80",
    ] {
        let e = adapter(&launcher(UP), url, tmp.path())
            .decide(ask.clone())
            .await
            .unwrap_err();
        assert!(e.to_string().contains("urls.decision"), "{url}: {e}");
    }
}
