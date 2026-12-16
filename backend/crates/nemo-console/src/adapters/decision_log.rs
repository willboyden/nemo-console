//! The decision log (addendum 9.18): reads the JSON lines the recording gateway writes for every decision and turns a
//! window of them into the numbers the Decision page draws. The gateway records metadata only; this reader still
//! trusts nothing in the files: every field is checked again, unknown fields are dropped, names are redacted, and the
//! bytes read per request are bounded ([`MAX_BYTES`], newest files first).

use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value, json};

use crate::adapters::runviz::{RunDir, finite};
use crate::services::common::redact;
use crate::services::plumbing::gmtime;
use crate::services::support::full;

/// `(window, seconds, bucket seconds)`.
pub const WINDOWS: [(&str, i64, i64); 3] = [
    ("1h", 3_600, 60),
    ("24h", 86_400, 900),
    ("7d", 604_800, 7_200),
];
pub const DEFAULT_WINDOW: &str = "24h";
/// An answer whose top probability is under this is "low confidence".
pub const LOW: f64 = 0.7;
pub const BINS: usize = 20;
pub const MAX_ROWS: usize = 500;
pub const MAX_QUESTIONS: usize = 40;
pub const MAX_PICKED: usize = 8;
pub const MAX_NAMES: usize = 64;
pub const MAX_ANSWERS: usize = 64;
/// Answers returned per row (the row's `questions` says how many were asked): bounds the size of an answer.
pub const ROW_ANSWERS: usize = 16;
/// Bytes read per request over all day files, newest first (about 50,000 decisions).
pub const MAX_BYTES: u64 = 24 * 1024 * 1024;
/// A longer line is not a decision record.
pub const MAX_LINE: usize = 64 * 1024;
const TYPES: [&str; 4] = ["choice", "noul", "score", "other"];
const LAYOUTS: [&str; 4] = [
    "default",
    "state_sees_own_question",
    "state_sees_no_questions",
    "other",
];

/// A client or purpose label (= the gateway's `SLUG`).
pub static SLUG_RE: LazyLock<Regex> = LazyLock::new(|| full(r"[a-z0-9][a-z0-9._-]{0,39}"));
static TRACE_RE: LazyLock<Regex> = LazyLock::new(|| full(r"[0-9a-f]{32}"));
static MODEL_RE: LazyLock<Regex> = LazyLock::new(|| full(r"[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,79}"));

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Query {
    pub window: String,
    pub client: Option<String>,
    pub purpose: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Answer {
    pub id: String,
    pub type_: &'static str,
    pub options: u64,
    pub picked: Option<String>,
    pub value: Option<f64>,
    pub p_top: Option<f64>,
    pub margin: Option<f64>,
    pub entropy: Option<f64>,
    pub confidence: Option<f64>,
    pub top: Vec<(String, f64)>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Record {
    pub ts: f64,
    pub trace_id: String,
    pub client: String,
    pub purpose: String,
    pub status: u64,
    pub duration_ms: f64,
    pub engine_ms: f64,
    pub state_kind: &'static str,
    pub state_chars: u64,
    pub layout: &'static str,
    pub questions: u64,
    pub input_tokens: Option<u64>,
    pub model: Option<String>,
    pub answers: Vec<Answer>,
}

/// A question id or an option name: 1 to 80 characters, none of them a control character.
fn name(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?;
    let n = s.chars().take(81).count();
    ((1..=80).contains(&n) && !s.chars().any(char::is_control)).then(|| s.to_owned())
}

fn in_range(v: Option<&Value>, lo: f64, hi: f64) -> Option<f64> {
    finite(v).filter(|x| (lo..=hi).contains(x))
}

fn unit(v: Option<&Value>) -> Option<f64> {
    in_range(v, 0.0, 1.0)
}

fn count(v: Option<&Value>, max: u64) -> Option<u64> {
    v.and_then(Value::as_u64).filter(|n| *n <= max)
}

fn one_of(v: Option<&Value>, known: &[&'static str]) -> Option<&'static str> {
    let s = v?.as_str()?;
    known.iter().find(|k| **k == s).copied()
}

fn answer(v: &Value) -> Option<Answer> {
    let o = v.as_object()?;
    let top = o
        .get("top")
        .and_then(Value::as_array)
        .map(|a| {
            a.iter()
                .take(MAX_PICKED)
                .filter_map(|p| {
                    let p = p.as_array().filter(|p| p.len() == 2)?;
                    Some((name(p.first())?, unit(p.get(1))?))
                })
                .collect()
        })
        .unwrap_or_default();
    Some(Answer {
        id: name(o.get("id"))?,
        type_: one_of(o.get("type"), &TYPES).unwrap_or("other"),
        options: count(o.get("options"), 1_024).unwrap_or(0),
        picked: name(o.get("picked")),
        value: in_range(o.get("value"), 0.0, 1_024.0),
        p_top: unit(o.get("p_top")),
        margin: unit(o.get("margin")),
        entropy: unit(o.get("entropy")),
        confidence: unit(o.get("confidence")),
        top,
    })
}

/// One line of the log. `None` for anything that is not a well-formed record no newer than a minute from now.
#[must_use]
pub fn parse_line(line: &[u8], now: f64) -> Option<Record> {
    if line.len() > MAX_LINE {
        return None;
    }
    let v: Value = serde_json::from_slice(line).ok()?;
    let o = v.as_object()?;
    let label = |k: &str| {
        o.get(k)
            .and_then(Value::as_str)
            .filter(|s| SLUG_RE.is_match(s))
            .map(str::to_owned)
    };
    let duration_ms = in_range(o.get("duration_ms"), 0.0, 1e7)?;
    Some(Record {
        ts: in_range(o.get("ts"), 0.0, now + 60.0)?,
        trace_id: o
            .get("trace_id")
            .and_then(Value::as_str)
            .filter(|s| TRACE_RE.is_match(s))?
            .to_owned(),
        client: label("client")?,
        purpose: label("purpose")?,
        status: count(o.get("status"), 599).filter(|s| *s >= 100)?,
        duration_ms,
        engine_ms: in_range(o.get("engine_ms"), 0.0, 1e7)?.min(duration_ms),
        state_kind: one_of(o.get("state_kind"), &["text", "json"]).unwrap_or("text"),
        state_chars: count(o.get("state_chars"), 1 << 40).unwrap_or(0),
        layout: one_of(o.get("layout"), &LAYOUTS).unwrap_or("other"),
        questions: count(o.get("questions"), 100_000).unwrap_or(0),
        input_tokens: count(o.get("input_tokens"), 1 << 40),
        model: o
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| MODEL_RE.is_match(s))
            .map(str::to_owned),
        answers: o
            .get("answers")
            .and_then(Value::as_array)
            .map(|a| a.iter().take(MAX_ANSWERS).filter_map(answer).collect())
            .unwrap_or_default(),
    })
}

/// A name as it leaves the console: the gateway's callers choose it, so a secret in it is masked.
fn shown(s: &str) -> Value {
    Value::String(redact(s))
}

fn put(m: &mut Map<String, Value>, k: &str, v: Option<f64>) {
    if let Some(v) = v {
        m.insert(k.to_owned(), json!(v));
    }
}

fn row(r: &Record) -> Value {
    let answers: Vec<Value> = r
        .answers
        .iter()
        .take(ROW_ANSWERS)
        .map(|a| {
            let mut m = Map::new();
            m.insert("id".to_owned(), shown(&a.id));
            m.insert("type".to_owned(), json!(a.type_));
            m.insert("options".to_owned(), json!(a.options));
            if let Some(p) = &a.picked {
                m.insert("picked".to_owned(), shown(p));
            }
            put(&mut m, "value", a.value);
            put(&mut m, "p_top", a.p_top);
            put(&mut m, "margin", a.margin);
            put(&mut m, "entropy", a.entropy);
            put(&mut m, "confidence", a.confidence);
            m.insert(
                "top".to_owned(),
                a.top.iter().map(|(n, p)| json!([shown(n), p])).collect(),
            );
            Value::Object(m)
        })
        .collect();
    let mut m = Map::new();
    for (k, v) in [
        ("ts", json!(r.ts)),
        ("trace_id", json!(r.trace_id)),
        ("client", json!(r.client)),
        ("purpose", json!(r.purpose)),
        ("status", json!(r.status)),
        ("duration_ms", json!(r.duration_ms)),
        ("engine_ms", json!(r.engine_ms)),
        ("state_kind", json!(r.state_kind)),
        ("state_chars", json!(r.state_chars)),
        ("layout", json!(r.layout)),
        ("questions", json!(r.questions)),
    ] {
        m.insert(k.to_owned(), v);
    }
    if let Some(n) = r.input_tokens {
        m.insert("input_tokens".to_owned(), json!(n));
    }
    if let Some(s) = &r.model {
        m.insert("model".to_owned(), json!(s));
    }
    put(
        &mut m,
        "min_p_top",
        r.answers.iter().filter_map(|a| a.p_top).reduce(f64::min),
    );
    m.insert("answers".to_owned(), Value::Array(answers));
    Value::Object(m)
}

/// The nearest-rank quantile of sorted values.
fn quantile(sorted: &[f64], q: f64) -> Option<f64> {
    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss
    )]
    let i = ((sorted.len() as f64 * q).ceil() as usize).saturating_sub(1);
    sorted.get(i.min(sorted.len().saturating_sub(1))).copied()
}

fn quantiles(mut v: Vec<f64>) -> Value {
    if v.is_empty() {
        return Value::Null;
    }
    v.sort_by(f64::total_cmp);
    json!({"p50": quantile(&v, 0.5), "p95": quantile(&v, 0.95), "p99": quantile(&v, 0.99), "max": v.last()})
}

#[must_use]
pub fn bin_of(p: f64) -> usize {
    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss
    )]
    let i = (p.clamp(0.0, 1.0) * BINS as f64).floor() as usize;
    i.min(BINS - 1)
}

/// `[{name, count}]`, the most frequent first (ties by name), at most `max`.
fn ranked(counts: HashMap<String, u64>, max: usize) -> Vec<Value> {
    let mut v: Vec<(String, u64)> = counts.into_iter().collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    v.into_iter()
        .take(max)
        .map(|(n, c)| json!({"name": shown(&n), "count": c}))
        .collect()
}

#[derive(Default)]
struct Bucket {
    count: u64,
    errors: u64,
    answers: u64,
    low: u64,
    ms: Vec<f64>,
}

#[derive(Default)]
struct Asked {
    count: u64,
    sum: f64,
    with_p: u64,
    low: u64,
    picked: HashMap<String, u64>,
}

/// More distinct values than this are merged into "other" while counting (memory stays bounded).
const DISTINCT: usize = 2_000;

fn bump(m: &mut HashMap<String, u64>, k: &str) {
    if m.len() < DISTINCT || m.contains_key(k) {
        *m.entry(k.to_owned()).or_default() += 1;
    } else {
        *m.entry("other".to_owned()).or_default() += 1;
    }
}

/// Read and aggregate the window. Blocking: run it on the run-visualisation pool. A missing directory is an empty log.
#[must_use]
pub fn read(dir: &Path, q: &Query, now: f64) -> Value {
    read_capped(dir, q, now, MAX_BYTES)
}

/// [`read`] with its byte budget named (tests).
#[must_use]
pub fn read_capped(dir: &Path, q: &Query, now: f64, max_bytes: u64) -> Value {
    let (_, secs, bucket) = WINDOWS
        .iter()
        .find(|(w, _, _)| *w == q.window)
        .copied()
        .unwrap_or(WINDOWS[1]);
    #[allow(clippy::cast_possible_truncation)]
    let to = (now.floor() as i64).div_euclid(bucket) * bucket + bucket;
    let from = to - secs;
    let n = usize::try_from(secs / bucket).unwrap_or(1);
    let mut buckets: Vec<Bucket> = (0..n).map(|_| Bucket::default()).collect();
    let (mut total, mut errors, mut skipped) = (0u64, 0u64, 0u64);
    let (mut clients, mut purposes) = (HashMap::new(), HashMap::new());
    let (mut ms, mut engine): (Vec<f64>, Vec<f64>) = (Vec::new(), Vec::new());
    let mut hist: HashMap<&'static str, [u64; BINS]> = HashMap::new();
    let mut asked: HashMap<(String, String, &'static str), Asked> = HashMap::new();
    let mut rows: Vec<Record> = Vec::new();
    let mut oldest: Option<f64> = None;
    let mut truncated = false;
    let mut left = max_bytes;

    let run = RunDir::open(dir);
    // newest day first; one extra day because a file is named by the UTC day it was written in
    for back in 0..=(secs / 86_400 + 1) {
        #[allow(clippy::cast_precision_loss)]
        let day = now - (back * 86_400) as f64;
        #[allow(clippy::cast_precision_loss)]
        if day + 86_400.0 < from as f64 {
            break;
        }
        let Some(run) = &run else { break };
        let file = format!("decisions-{}.jsonl", &gmtime(day, true)[..8]);
        if left == 0 {
            // only a file whose day reaches into the window was really missed
            #[allow(clippy::cast_possible_truncation)]
            let day_ends = ((day.floor() as i64).div_euclid(86_400) + 1) * 86_400;
            truncated |= day_ends > from && run.file(&file).is_ok();
            continue;
        }
        let Some((bytes, cut)) = run.read_tail(&file, left) else {
            continue;
        };
        left = left.saturating_sub(bytes.len() as u64);
        truncated |= cut;
        let mut lines: Vec<&[u8]> = bytes.split(|b| *b == b'\n').collect();
        if cut && !lines.is_empty() {
            lines.remove(0); // the first line is partial
        }
        for line in lines.into_iter().rev().filter(|l| !l.is_empty()) {
            let Some(r) = parse_line(line, now) else {
                skipped += 1;
                continue;
            };
            oldest = Some(oldest.map_or(r.ts, |o: f64| o.min(r.ts)));
            #[allow(clippy::cast_possible_truncation)]
            let off = r.ts.floor() as i64 - from;
            let Some(b) = usize::try_from(off.div_euclid(bucket))
                .ok()
                .and_then(|i| buckets.get_mut(i))
            else {
                continue;
            };
            bump(&mut clients, &r.client);
            bump(&mut purposes, &r.purpose);
            if q.client.as_ref().is_some_and(|c| *c != r.client)
                || q.purpose.as_ref().is_some_and(|p| *p != r.purpose)
            {
                continue;
            }
            total += 1;
            b.count += 1;
            if r.status >= 400 {
                errors += 1;
                b.errors += 1;
            } else {
                b.ms.push(r.duration_ms);
                ms.push(r.duration_ms);
                engine.push(r.engine_ms);
            }
            for a in &r.answers {
                b.answers += 1;
                let key = (a.id.clone(), r.purpose.clone(), a.type_);
                let e = if asked.len() < DISTINCT || asked.contains_key(&key) {
                    asked.entry(key).or_default()
                } else {
                    asked
                        .entry(("other".to_owned(), "other".to_owned(), "other"))
                        .or_default()
                };
                e.count += 1;
                if let Some(p) = a.p_top {
                    e.with_p += 1;
                    e.sum += p;
                    hist.entry(a.type_).or_insert([0; BINS])[bin_of(p)] += 1;
                    if p < LOW {
                        e.low += 1;
                        b.low += 1;
                    }
                }
                if let Some(p) = &a.picked
                    && (e.picked.len() < 256 || e.picked.contains_key(p))
                {
                    *e.picked.entry(p.clone()).or_default() += 1;
                }
            }
            rows.push(r);
            // lines are nearly in time order; keep a margin so the newest `limit` survive, then cut
            if rows.len() >= q.limit.min(MAX_ROWS) * 2 + 64 {
                newest(&mut rows, q.limit.min(MAX_ROWS));
            }
        }
    }
    newest(&mut rows, q.limit.min(MAX_ROWS));

    let series: Vec<Value> = buckets
        .into_iter()
        .zip((from..).step_by(usize::try_from(bucket).unwrap_or(60)))
        .map(|(mut b, ts)| {
            b.ms.sort_by(f64::total_cmp);
            json!({"ts": ts, "count": b.count, "errors": b.errors, "p50_ms": quantile(&b.ms, 0.5),
                "p95_ms": quantile(&b.ms, 0.95), "answers": b.answers, "low": b.low})
        })
        .collect();
    let mut asked: Vec<_> = asked.into_iter().collect();
    asked.sort_by(|a, b| b.1.count.cmp(&a.1.count).then_with(|| a.0.cmp(&b.0)));
    let questions: Vec<Value> = asked
        .into_iter()
        .take(MAX_QUESTIONS)
        .map(|((id, purpose, type_), e)| {
            #[allow(clippy::cast_precision_loss)]
            let mean = (e.with_p > 0).then(|| e.sum / e.with_p as f64);
            json!({"id": shown(&id), "purpose": purpose, "type": type_, "count": e.count, "mean_p_top": mean,
                "low": e.low, "picked": ranked(e.picked, MAX_PICKED)})
        })
        .collect();
    let bins = |t: &str| json!(hist.get(t).copied().unwrap_or([0; BINS]));
    json!({
        "window": q.window, "from": from, "to": to, "bucket_s": bucket,
        "total": total, "errors": errors, "truncated": truncated, "skipped": skipped,
        "covered_from": if truncated { oldest } else { None },
        "clients": ranked(clients, MAX_NAMES), "purposes": ranked(purposes, MAX_NAMES),
        "latency": quantiles(ms), "engine": quantiles(engine), "series": series,
        "confidence": {"bins": BINS, "by_type": {"choice": bins("choice"), "noul": bins("noul"), "score": bins("score")}},
        "questions": questions,
        "rows": rows.iter().map(row).collect::<Vec<_>>(),
    })
}

fn newest(rows: &mut Vec<Record>, n: usize) {
    rows.sort_by(|a, b| b.ts.total_cmp(&a.ts));
    rows.truncate(n);
}

// ── the operator's own measurements ─────────────────────────────────────────────────────────────

pub const EVALS_FILE: &str = "evals.json";
pub const MAX_EVALS: usize = 40;
const UNITS: [&str; 3] = ["ratio", "ms", "1"];

fn text(v: Option<&Value>, max: usize) -> Option<String> {
    let s = v?.as_str()?.trim();
    let clean: String = s
        .chars()
        .filter(|c| !c.is_control())
        .take(max)
        .collect::<String>();
    (!clean.is_empty()).then(|| redact(&clean))
}

/// `results/evals.json` of the lane: `{evals: [{id, title, date, n, layout, metrics: [{name, value, unit}], note}]}`.
/// Absent or malformed = no measurements.
#[must_use]
pub fn read_evals(dir: &Path) -> Value {
    let list = RunDir::open(dir)
        .and_then(|d| d.json_object(EVALS_FILE))
        .and_then(|o| o.get("evals").and_then(Value::as_array).cloned())
        .unwrap_or_default();
    let evals: Vec<Value> =
        list.iter()
            .filter_map(|e| {
                let o = e.as_object()?;
                let metrics: Vec<Value> = o
                .get("metrics")?
                .as_array()?
                .iter()
                .take(12)
                .filter_map(|m| {
                    let m = m.as_object()?;
                    Some(json!({"name": text(m.get("name"), 80)?, "value": finite(m.get("value"))?,
                        "unit": one_of(m.get("unit"), &UNITS).unwrap_or("1")}))
                })
                .collect();
                Some(json!({
                    "id": o.get("id").and_then(Value::as_str).filter(|s| SLUG_RE.is_match(s))?,
                    "title": text(o.get("title"), 120)?, "date": text(o.get("date"), 20),
                    "n": count(o.get("n"), 1 << 40), "layout": one_of(o.get("layout"), &LAYOUTS),
                    "metrics": metrics, "note": text(o.get("note"), 600),
                }))
            })
            .take(MAX_EVALS)
            .collect();
    json!({"evals": evals})
}
