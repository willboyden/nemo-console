//! Relay 0.11 (Switchyard plugin 0.3) and Relay 1.0 (plugin 0.4) write the same request differently: 1.0 adds scopes
//! inside the gateway's LLM call, a decision model can be the judge, and trajectories repeat the call. The counts must
//! be the same for both. Synthetic captures only.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;
mod relay_support;
mod relay_traces_support;
mod switchyard_support;

use nemo_console::adapters::base::SystemAdapter;
use nemo_console::adapters::relay::{summarize_plugins_toml, validate_routes_semantics};
use nemo_console::domain::models::Severity;
use relay_support::{Router, fx, make_adapter};
use relay_traces_support::{Lab, app, config, llm_pair, mark, ok, scope, uid};
use serde_json::{Value, json};

const ROUTE: &str = "route-a";
const INNER: &str = "libsy.client_call";

/// How the judge of a request answered.
#[derive(Clone, Copy, PartialEq)]
enum Judge {
    Small,
    Large,
    Down,
}

/// One routed request below the turn `base`: the gateway's LLM span `base + 1` with its routing marks, and, for 1.0,
/// the scopes inside it.
fn request(base: u64, t: f64, v1: bool, judge: Judge) -> Vec<String> {
    let (turn, call) = (Some(base), Some(base + 1));
    let model = if judge == Judge::Large {
        "local-large"
    } else {
        "local-small"
    };
    let usage = json!({"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120});
    let answer = json!({"model": model, "choices": [{"finish_reason": "stop", "index": 0, "message": {"content": "hi"}}],
                        "usage": usage});
    let [start, end] = llm_pair(
        base + 1,
        turn,
        t + 0.1,
        t + 2.0,
        json!({"user-agent": "opencode/2.0.0", "x-session-id": "ses_a"}),
        json!({"model": ROUTE, "messages": [{"role": "user", "content": "hi"}]}),
        answer.clone(),
    );
    let mut out = vec![
        scope("start", "agent", "gateway-turn", base, None, t, json!({})),
        start,
        mark(
            "switchyard.routing.requested",
            base + 2,
            call,
            t + 0.11,
            json!({"algorithm": "stage_router"}),
        ),
    ];
    let outcome = if judge == Judge::Down { "error" } else { "ok" };
    let judged =
        json!({"call_index": 1, "call_role": "routing", "latency_ms": 40.0, "outcome": outcome});
    let evidence = match (v1, judge) {
        (_, Judge::Down) => json!({"reason_code": "timeout", "source": "fail_open"}),
        // an LLM judge scores the small model, a decision model the large one
        (false, Judge::Small) => json!({"score": 0.9, "threshold": 0.5}),
        (false, Judge::Large) => json!({"score": 0.1, "threshold": 0.5}),
        (true, Judge::Small) => {
            json!({"capable_score": 0.1, "capable_threshold": 0.46, "verdict": "efficient"})
        }
        (true, Judge::Large) => json!({"capable_score": 0.9, "capable_threshold": 0.46}),
    };
    out.push(mark(
        if v1 {
            "switchyard.routing.decision_call"
        } else {
            "switchyard.routing.llm_call"
        },
        base + 3,
        call,
        t + 0.2,
        judged,
    ));
    out.push(mark(
        "switchyard.routing.decision",
        base + 4,
        call,
        t + 0.21,
        json!({"algorithm": "stage_router", "evidence": evidence, "fallback_used": false, "selected_model": model,
               "served_model": model}),
    ));
    if v1 {
        let state = |good: bool| if good { "OK" } else { "ERROR" };
        let decided = json!({"metadata": {"otel.status_code": state(judge != Judge::Down), "selected_model": "judge"}});
        // the first attempt fails and is retried: the request as a whole is fine
        let attempt =
            |n: u32| json!({"metadata": {"attempt": n, "otel.status_code": state(n == 2)}});
        let inner = json!({"otel.status_code": "OK", "selected_model": model, "switchyard.call_phase": "completion"});
        for (phase, dt) in [("start", 0.0), ("end", 0.05)] {
            out.push(scope(
                phase,
                "custom",
                "libsy.decision_client_call",
                base + 5,
                call,
                t + 0.12 + dt,
                decided.clone(),
            ));
            for n in [1, 2] {
                out.push(scope(
                    phase,
                    "custom",
                    "libsy.upstream_attempt",
                    base + 6 + u64::from(n),
                    Some(base + 6),
                    t + 0.3 + f64::from(n) / 10.0 + dt,
                    attempt(n),
                ));
            }
        }
        for (phase, at, data) in [
            ("start", t + 0.3, json!({"model": model})),
            ("end", t + 1.9, answer),
        ] {
            out.push(scope(
                phase,
                "llm",
                INNER,
                base + 6,
                call,
                at,
                json!({"data": data, "metadata": inner}),
            ));
        }
    }
    out.push(end);
    out.push(scope(
        "end",
        "agent",
        "gateway-turn",
        base,
        None,
        t + 2.1,
        json!({}),
    ));
    out
}

fn capture(v1: bool) -> Vec<String> {
    let mut out = request(1000, 0.0, v1, Judge::Small);
    out.extend(request(2000, 10.0, v1, Judge::Large));
    out.extend(request(3000, 20.0, v1, Judge::Down));
    out
}

fn lab_of(lines: &[String]) -> Lab {
    let lab = Lab::empty(config());
    lab.write("relay-events.jsonl", lines);
    lab.refresh();
    lab
}

#[tokio::test]
async fn a_routed_call_is_counted_once_in_both_shapes() {
    for v1 in [false, true] {
        let lab = lab_of(&capture(v1));
        let st = app(&lab);

        let a = ok(&st, "/analytics?window=all").await;
        let t = &a["totals"];
        assert_eq!(
            (
                &t["traces"],
                &t["llm_calls"],
                &t["input_tokens"],
                &t["output_tokens"],
                &t["errors"]
            ),
            (&json!(3), &json!(3), &json!(300), &json!(60), &json!(0)),
            "v1={v1}: {t}"
        );
        // one model row, and it has a name
        let models = a["by_model"].as_array().unwrap();
        assert_eq!(models.len(), 1, "v1={v1}: {models:?}");
        assert_eq!(models[0]["model"], ROUTE);
        assert_eq!(a["by_client"][0]["llm_calls"], 3);
        assert_eq!(a["scatter"].as_array().unwrap().len(), 3);

        let traces = ok(&st, "/traces?window=all").await;
        for tr in traces["items"].as_array().unwrap() {
            assert_eq!(
                (&tr["llm_calls"], &tr["total_tokens"]),
                (&json!(1), &json!(120))
            );
            assert_eq!(tr["models"], json!([ROUTE]));
            // a judge that was down or an attempt that was retried did not fail the request
            assert_eq!((&tr["status"], &tr["error"]), (&json!("ok"), &Value::Null));
        }
        assert_eq!(
            traces["facets"]["model"],
            json!([{"value": ROUTE, "count": 3}])
        );

        let s = ok(&st, "/sessions?window=all").await;
        assert_eq!(s["items"].as_array().unwrap().len(), 1);
        assert_eq!(
            (&s["items"][0]["llm_calls"], &s["items"][0]["input_tokens"]),
            (&json!(3), &json!(300))
        );
        let one = ok(&st, "/sessions/ses_a").await;
        assert_eq!(one["calls"].as_array().unwrap().len(), 3, "v1={v1}");
    }
}

#[tokio::test]
async fn judge_calls_and_decisions_are_read_in_both_shapes() {
    for (v1, small, large) in [
        (false, "above_threshold", "below_threshold"),
        (true, "efficient", "capable"),
    ] {
        let lab = lab_of(&capture(v1));
        let st = app(&lab);
        let r = ok(&st, "/analytics?window=all").await["routing"].clone();
        assert_eq!(
            (
                &r["requests"],
                &r["judge"]["calls"],
                &r["judge"]["errors"],
                &r["judge"]["p50_ms"]
            ),
            (&json!(3), &json!(3), &json!(1), &json!(40.0)),
            "v1={v1}: {r}"
        );
        let count = |decision: &str, served: &str| {
            r["decisions"]
                .as_array()
                .unwrap()
                .iter()
                .find(|d| d["decision"] == decision && d["served_model"] == served)
                .map(|d| d["count"].clone())
        };
        for (d, m) in [
            (small, "local-small"),
            (large, "local-large"),
            ("fail_open", "local-small"),
        ] {
            assert_eq!(
                count(d, m),
                Some(json!(1)),
                "v1={v1} {d}: {}",
                r["decisions"]
            );
        }
        // the evidence itself is for the analytics only
        let detail = ok(&st, &format!("/traces/{}", uid(1000))).await;
        assert!(!detail["marks"].to_string().contains("capable_score"));
    }
}

#[tokio::test]
async fn the_inner_spans_stay_visible_and_have_a_model() {
    let lab = lab_of(&request(1000, 0.0, true, Judge::Small));
    let detail = ok(&app(&lab), &format!("/traces/{}", uid(1000))).await;
    let spans = detail["spans"].as_array().unwrap();
    assert_eq!(spans.len(), 6);
    let inner = spans.iter().find(|s| s["name"] == INNER).unwrap();
    assert_eq!(
        (
            &inner["llm"]["model"],
            &inner["llm"]["total_tokens"],
            &inner["parent_id"]
        ),
        (&json!("local-small"), &json!(120), &json!(uid(1001)))
    );
    assert_eq!(detail["trace"]["spans"], 6);
}

#[tokio::test]
async fn a_client_call_with_no_gateway_call_above_it_counts_and_fails_for_itself() {
    let md = json!({"otel.status_code": "ERROR", "selected_model": "local-small"});
    let usage = json!({"usage": {"input_tokens": 7, "output_tokens": 3}});
    let lab = lab_of(&[
        scope("start", "agent", "app", 1, None, 0.0, json!({})),
        scope(
            "start",
            "llm",
            INNER,
            2,
            Some(1),
            0.1,
            json!({"metadata": md}),
        ),
        scope(
            "end",
            "llm",
            INNER,
            2,
            Some(1),
            0.9,
            json!({"metadata": md, "data": usage}),
        ),
        scope("end", "agent", "app", 1, None, 1.0, json!({})),
    ]);
    let tr = ok(&app(&lab), "/traces?window=all").await["items"][0].clone();
    assert_eq!(
        (
            &tr["llm_calls"],
            &tr["total_tokens"],
            &tr["status"],
            &tr["models"]
        ),
        (
            &json!(1),
            &json!(10),
            &json!("error"),
            &json!(["local-small"])
        )
    );
}

/// A trajectory of two requests. 1.0 writes the pair of the inner call between the two steps of the gateway call; the
/// second request has no user step (a tool turn), so its gateway call is named only after the inner one.
fn trajectory(v1: bool, orphan: bool) -> Value {
    let step = |source: &str, name: &str, id: u64, parent: u64, tokens: bool| {
        let mut s = json!({"source": source, "message": "m", "timestamp": relay_traces_support::at(1.0),
            "extra": {"ancestry": {"function_id": uid(id), "function_name": name, "parent_id": uid(parent)}}});
        if tokens {
            s["metrics"] =
                json!({"prompt_tokens": 100, "completion_tokens": 20, "cached_tokens": 5});
        }
        s
    };
    let outer = "openai.chat_completions";
    let mut steps = vec![step("user", outer, 11, 1, false)];
    if v1 {
        steps.push(step("user", INNER, 12, 11, false));
        steps.push(step("agent", INNER, 12, 11, true));
    }
    steps.push(step("agent", outer, 11, 1, true));
    if v1 {
        steps.push(step("user", INNER, 22, 21, false));
        steps.push(step("agent", INNER, 22, 21, true));
    }
    steps.push(step("agent", outer, 21, 1, true));
    if orphan {
        steps.push(step("agent", INNER, 32, 1, true));
    }
    let calls = steps.iter().filter(|s| !s["metrics"].is_null()).count();
    for (i, s) in steps.iter_mut().enumerate() {
        s["step_id"] = json!(i + 1);
    }
    json!({
        "schema_version": "ATIF-v1.7", "session_id": uid(1), "trajectory_id": uid(1),
        "agent": {"name": "example-agent", "version": "1.0.0"},
        "final_metrics": {"total_prompt_tokens": 100 * calls, "total_completion_tokens": 20 * calls,
                          "total_cached_tokens": 5 * calls, "total_steps": steps.len()},
        "steps": steps,
    })
}

#[tokio::test]
async fn trajectories_leave_the_repeated_steps_out() {
    for (v1, orphan, steps, calls) in [
        (false, false, 3, 2),
        (true, false, 3, 2),
        (true, true, 4, 3),
    ] {
        let lab = Lab::empty(config());
        let dir = lab.hermes.join("agent-a").join("atif");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join(format!("{}.json", uid(1))),
            trajectory(v1, orphan).to_string(),
        )
        .unwrap();
        lab.refresh();
        let st = app(&lab);
        let d = ok(&st, &format!("/trajectories/{}", uid(1))).await;
        let t = &d["trajectory"];
        assert_eq!(
            (
                &t["steps"],
                &t["prompt_tokens"],
                &t["completion_tokens"],
                &t["cached_tokens"]
            ),
            (
                &json!(steps),
                &json!(100 * calls),
                &json!(20 * calls),
                &json!(5 * calls)
            ),
            "v1={v1} orphan={orphan}"
        );
        let listed = d["steps"].as_array().unwrap();
        assert_eq!(listed.len(), steps);
        // a step keeps the number it has in the file, so its content is found
        let last = listed.last().unwrap()["step_id"].as_i64().unwrap();
        ok(
            &st,
            &format!("/trajectories/{}/steps/{last}/content", uid(1)),
        )
        .await;
    }
}

// ── a policy that approves one artifact (Relay 1.0) ───────────────────────────────────────────────

fn with_policy(extra: &str) -> String {
    format!("{}\n{extra}", fx("plugins.toml"))
}

const PIN: &str = "[plugins.policy.overrides.\"nvidia.switchyard\"]\n\
     artifact_sha256 = \"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\"\n";

async fn relay_problems(plugins: &str) -> (Vec<String>, String) {
    let r = Router::new().await;
    let m = make_adapter(&r, None, Some(plugins), None, |_| {});
    let st = m.a.status().await.unwrap();
    let weak = st
        .problems
        .iter()
        .filter(|p| p.code == "relay.plugin.attestation_weak")
        .map(|p| p.message.clone())
        .collect();
    let states: Vec<&str> = st.components.iter().map(|c| c.state.as_str()).collect();
    (weak, format!("{:?} {states:?}", st.health))
}

#[tokio::test]
async fn a_pinned_artifact_is_no_weaker_policy() {
    let (plain, plain_state) = relay_problems(&fx("plugins.toml")).await;
    let (pinned, pinned_state) = relay_problems(&with_policy(PIN)).await;
    assert_eq!((plain, plain_state), (pinned, pinned_state));
    let s = summarize_plugins_toml(&with_policy(PIN));
    let base = summarize_plugins_toml(&fx("plugins.toml"));
    assert!(s.parsed && s.weaker.is_empty());
    assert_eq!(
        (
            s.attestation.clone(),
            s.trusted_keys,
            s.dynamic_manifests,
            s.exporters_enabled()
        ),
        (
            base.attestation.clone(),
            base.trusted_keys,
            base.dynamic_manifests,
            base.exporters_enabled()
        )
    );

    // the file is shown as it is (a digest is no secret), parses, and stays read-only
    let r = Router::new().await;
    let m = make_adapter(&r, None, Some(&with_policy(PIN)), None, |_| {});
    let f = m.a.read_config("plugins").await.unwrap();
    assert!(
        !f.spec.editable
            && f.content
                .contains("artifact_sha256 = \"sha256:0123456789abcdef")
    );
    let v =
        m.a.validate_config("plugins", &with_policy(PIN))
            .await
            .unwrap();
    assert!(v.ok, "{:?}", v.diagnostics);
    assert!(!m.a.post_apply("plugins", true).await.unwrap().ok);
}

#[tokio::test]
async fn an_exception_that_drops_the_signature_is_reported() {
    for (extra, place) in [
        (
            format!("{PIN}attestation = \"integrity_only\"\n"),
            "plugins.policy.overrides.nvidia.switchyard",
        ),
        (
            "[[plugins.policy.rules]]\nmatch_kind = \"rust_dynamic\"\nattestation = \"integrity_only\"\n".to_owned(),
            "plugins.policy.rules[0]",
        ),
    ] {
        let (weak, _) = relay_problems(&with_policy(&extra)).await;
        assert!(
            matches!(&weak[..], [m] if m.contains(place) && m.contains("'integrity_only'")),
            "{weak:?}"
        );
    }
    let same = format!("{PIN}attestation = \"signature_required\"\n");
    assert!(relay_problems(&with_policy(&same)).await.0.is_empty());
}

// ── the routes file of plugin 0.4 ─────────────────────────────────────────────────────────────────

const ROUTES: &str = r#"
schema_version = 1
[llm_clients.router]
format = "anthropic_messages"
base_url = "http://127.0.0.1:4000"
api_key_env = "ROUTER_KEY"
[decision_clients.d]
format = "system_one"
endpoint = "http://127.0.0.1:8037/v1/systemone?client=relay"
api_key_env = "DECISION_API_KEY"
timeout_ms = 3000
[decision_targets.judge]
id = "decision-model"
decision_client = "d"
[targets.small]
id = "local-small"
llm_client = "router"
[targets.large]
id = "local-large"
llm_client = "router"
[routes.staged]
id = "staged"
type = "stage_router"
capable_target = "large"
efficient_target = "small"
picker = "efficient_first"
confidence_threshold = 0.5
[routes.staged.classifier]
target = "judge"
recent_turn_window = 0
[routes.staged.classifier.decision]
cutoff = 0.46
apply_cutoff_to = "capable"
instructions = "How will it go?"
choices = [{ id = "capable", description = "badly" }, { id = "efficient", description = "well" }]
[routes.classified]
id = "classified"
type = "llm_classifier"
mode = "capability"
classifier_target = "judge"
recent_turn_window = 0
strong_target = "large"
weak_target = "small"
classify_trigger = "new_session"
message_hash_fallback = true
[routes.classified.decision]
cutoff = 0.46
"#;

fn diags(text: &str) -> Vec<(Severity, String)> {
    validate_routes_semantics(text)
        .unwrap()
        .into_iter()
        .map(|d| (d.severity, d.message))
        .collect()
}

#[test]
fn the_validator_knows_decision_judges_and_classifier_routes() {
    assert_eq!(diags(ROUTES), []);
    // an LLM judge on a classifier route, as plugin 0.3 has it
    let llm = ROUTES
        .replace(
            "classifier_target = \"judge\"\nrecent_turn_window = 0",
            "classifier_target = \"small\"\nbase_threshold = 0.7\nthreshold_step = 0.15",
        )
        .replace("[routes.classified.decision]\ncutoff = 0.46\n", "");
    assert_eq!(diags(&llm), []);
    // the 0.3 file of the fixtures is still clean
    assert_eq!(diags(&fx("routes.toml")), []);

    for (from, to, says) in [
        (
            "http://127.0.0.1:8037",
            "https://decisions.example.com",
            "endpoint points off-box",
        ),
        (
            "format = \"system_one\"",
            "format = \"openai_chat\"",
            "format must be one of",
        ),
        (
            "api_key_env = \"DECISION_API_KEY\"\n",
            "",
            "api_key_env must be an environment variable NAME",
        ),
        ("timeout_ms = 3000", "timeout_ms = 0", "timeout_ms must be"),
        (
            "decision_client = \"d\"",
            "decision_client = \"x\"",
            "not defined under [decision_clients]",
        ),
        (
            "[routes.staged.classifier]\ntarget = \"judge\"",
            "[routes.staged.classifier]\ntarget = \"nope\"",
            "target 'nope' is not defined",
        ),
        (
            "classifier_target = \"judge\"",
            "classifier_target = \"nope\"",
            "classifier_target 'nope' is not defined",
        ),
        // a decision model cannot answer a turn
        (
            "weak_target = \"small\"",
            "weak_target = \"judge\"",
            "weak_target 'judge' is not defined under [targets]",
        ),
        (
            "target = \"judge\"\nrecent_turn_window = 0",
            "target = \"judge\"\nbase_threshold = 0.5",
            "base_threshold is a setting of an LLM judge",
        ),
        (
            "[routes.staged.classifier]\ntarget = \"judge\"",
            "[routes.staged.classifier]\ntarget = \"small\"",
            "the judge is not one of the [decision_targets.*]",
        ),
        (
            "cutoff = 0.46\napply",
            "cutoff = 1.5\napply",
            "cutoff must be a number between 0 and 1",
        ),
        (
            "apply_cutoff_to = \"capable\"",
            "apply_cutoff_to = \"best\"",
            "apply_cutoff_to 'best' is not the id",
        ),
        (
            "{ id = \"efficient\",",
            "{ id = \"capable\",",
            "at least two",
        ),
        (
            "classify_trigger = \"new_session\"",
            "classify_trigger = \"sometimes\"",
            "classify_trigger must be one of",
        ),
        (
            "classify_trigger = \"new_session\"\n",
            "",
            "message_hash_fallback needs",
        ),
        (
            "recent_turn_window = 0\n[routes.staged",
            "recent_turn_window = -1\n[routes.staged",
            "recent_turn_window must be",
        ),
    ] {
        assert!(ROUTES.contains(from), "{from}");
        let d = diags(&ROUTES.replacen(from, to, 1));
        assert!(
            d.iter()
                .any(|(s, m)| *s == Severity::Error && m.contains(says)),
            "{from} -> {to}: {d:?}"
        );
    }
    let odd = diags(&ROUTES.replacen("cutoff = 0.46\napply", "cutof = 0.46\napply", 1));
    assert!(
        matches!(&odd[..], [(Severity::Warn, m)] if m.contains("unknown field 'cutof'")),
        "{odd:?}"
    );
}
