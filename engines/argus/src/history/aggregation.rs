use super::{CONTIGUOUS_LIMIT, SAMPLE_INTERVAL, Sample, SystemReadings, iso_time};
use crate::protocol;
use serde_json::{Value, json};
use std::{collections::BTreeMap, iter};

const BUCKET_COUNT: usize = 160;
const GAP_LIMIT: usize = 400;
const EVENT_LIMIT: usize = 35;
const EVENT_DURATION: i64 = 30_000;

struct Metric {
    key: &'static str,
    unit: &'static str,
    value: fn(&SystemReadings) -> Option<f64>,
}

static METRICS: [Metric; 8] = [
    Metric {
        key: "cpu",
        unit: "percent",
        value: |system| system.cpu,
    },
    Metric {
        key: "memory",
        unit: "percent",
        value: |system| system.memory,
    },
    Metric {
        key: "memUsed",
        unit: "bytes",
        value: |system| system.mem_used.map(|bytes| bytes as f64),
    },
    Metric {
        key: "diskRead",
        unit: "bytesPerSecond",
        value: |system| system.disk_read.map(|bytes| bytes as f64),
    },
    Metric {
        key: "diskWrite",
        unit: "bytesPerSecond",
        value: |system| system.disk_write.map(|bytes| bytes as f64),
    },
    Metric {
        key: "netReceive",
        unit: "bytesPerSecond",
        value: |system| system.net_receive.map(|bytes| bytes as f64),
    },
    Metric {
        key: "netSend",
        unit: "bytesPerSecond",
        value: |system| system.net_send.map(|bytes| bytes as f64),
    },
    Metric {
        key: "gpu",
        unit: "percent",
        value: |system| system.gpu,
    },
];

pub(super) fn system_values(system: &SystemReadings) -> BTreeMap<&'static str, Option<f64>> {
    METRICS
        .iter()
        .map(|metric| (metric.key, (metric.value)(system)))
        .collect()
}

fn metric_summary(samples: &[Sample], metric: &Metric) -> Option<Value> {
    let has_value = |sample: &&Sample| (metric.value)(&sample.system).is_some();
    let first = samples.iter().find(has_value)?.at;
    let last = samples.iter().rev().find(has_value)?.at;
    Some(
        json!({ "key": metric.key, "unit": metric.unit, "first": iso_time(first), "last": iso_time(last) }),
    )
}

#[derive(Clone, Copy, Default)]
struct Bucket {
    at: i64,
    total: f64,
    peak: f64,
    count: u32,
}

fn buckets_and_gaps(
    samples: &[Sample],
    begin: i64,
    end: i64,
    spacing: i64,
    metric: &Metric,
) -> (Vec<Bucket>, Vec<(i64, i64)>) {
    let mut buckets = [Bucket::default(); BUCKET_COUNT];
    let mut gaps = Vec::new();
    let mut previous: Option<i64> = None;
    for sample in samples {
        let Some(value) = (metric.value)(&sample.system) else {
            continue;
        };
        // 超过 15 秒视为丢失至少一个 10 秒周期，允许调度抖动。
        let since = previous.map_or(begin, |at| at + SAMPLE_INTERVAL);
        if sample.at - previous.unwrap_or(begin) > CONTIGUOUS_LIMIT {
            gaps.push((since, sample.at));
        }
        previous = Some(sample.at);
        let index = ((sample.at - begin) / spacing) as usize;
        let bucket = &mut buckets[index.min(BUCKET_COUNT - 1)];
        bucket.at = sample.at;
        bucket.total += value;
        bucket.peak = bucket.peak.max(value);
        bucket.count += 1;
    }
    if let Some(last) = previous.filter(|last| end - last > CONTIGUOUS_LIMIT) {
        gaps.push((last + SAMPLE_INTERVAL, end));
    }
    let buckets: Vec<_> = buckets
        .into_iter()
        .filter(|bucket| bucket.count > 0)
        .collect();
    // 极多断档时，每段可绘制线之间至少保留最长的真实断档，避免叙述错误或超长响应。
    if gaps.len() > GAP_LIMIT {
        let mut remaining = gaps.into_iter().peekable();
        gaps = iter::once(begin)
            .chain(buckets.iter().map(|bucket| bucket.at))
            .zip(
                buckets
                    .iter()
                    .map(|bucket| bucket.at)
                    .chain(iter::once(end)),
            )
            .filter_map(|(left, right)| {
                iter::from_fn(|| remaining.next_if(|gap| gap.1 <= right))
                    .filter(|gap| gap.0 >= left)
                    .max_by_key(|gap| gap.1 - gap.0)
            })
            .collect();
    }
    (buckets, gaps)
}

#[derive(Clone, Copy)]
struct Event {
    first: i64,
    last: i64,
    peak: f64,
    peak_at: i64,
    metric: &'static Metric,
}

fn events(samples: &[Sample]) -> Vec<Value> {
    let mut events = Vec::new();
    for (metric, threshold) in [(&METRICS[0], 85.0), (&METRICS[1], 90.0)] {
        let mut current: Option<Event> = None;
        for sample in samples {
            let high = (metric.value)(&sample.system).filter(|&value| value >= threshold);
            if current
                .is_some_and(|event| high.is_none() || sample.at - event.last > CONTIGUOUS_LIMIT)
            {
                events.extend(
                    current
                        .take()
                        .filter(|event| event.last - event.first >= EVENT_DURATION),
                );
            }
            if let Some(value) = high {
                let event = current.get_or_insert(Event {
                    first: sample.at,
                    last: sample.at,
                    peak: value,
                    peak_at: sample.at,
                    metric,
                });
                event.last = sample.at;
                if value > event.peak {
                    event.peak = value;
                    event.peak_at = sample.at;
                }
            }
        }
        events.extend(current.filter(|event| event.last - event.first >= EVENT_DURATION));
    }
    events.sort_unstable_by_key(|event| std::cmp::Reverse(event.first));
    events
        .into_iter()
        .take(EVENT_LIMIT)
        .map(|event| {
            json!({
                "kind": "highUsage", "resource": event.metric.key, "unit": event.metric.unit,
                "from": iso_time(event.first), "to": iso_time(event.last),
                "peak": event.peak, "peakAt": iso_time(event.peak_at),
            })
        })
        .collect()
}

pub(super) fn history_value(
    samples: &[Sample],
    begin: i64,
    end: i64,
    requested: Option<&str>,
    mut processes: Vec<Value>,
) -> Value {
    let metrics: Vec<_> = METRICS
        .iter()
        .filter_map(|metric| Some((metric, metric_summary(samples, metric)?)))
        .collect();
    let metric = metrics
        .iter()
        .find(|(metric, _)| Some(metric.key) == requested)
        .or_else(|| metrics.first())
        .map(|(metric, _)| *metric);
    let count = BUCKET_COUNT as i64;
    let spacing = ((end - begin).max(1) + count - 1) / count;
    let (buckets, gaps) = metric
        .map(|metric| buckets_and_gaps(samples, begin, end, spacing, metric))
        .unwrap_or_default();
    let at: Vec<_> = buckets.iter().map(|bucket| iso_time(bucket.at)).collect();
    let gaps: Vec<_> = gaps
        .into_iter()
        .map(|(from, to)| json!({"from":iso_time(from),"to":iso_time(to)}))
        .collect();
    let series: BTreeMap<_, _> = metric.into_iter().map(|metric| (metric.key, json!({
        "mean": buckets.iter().map(|bucket| bucket.total / f64::from(bucket.count)).collect::<Vec<_>>(),
        "max": buckets.iter().map(|bucket| bucket.peak).collect::<Vec<_>>(),
    }))).collect();
    let mut result = json!({
        "type":"result","status":"ready","source":"windows","from":iso_time(begin),"to":iso_time(end),
        "metric":metric.map(|metric| metric.key),
        "metrics":{"metrics":metrics.into_iter().map(|(_, summary)| summary).collect::<Vec<_>>()},
        "series":{"bucketSeconds":spacing as f64 / 1000.0,"at":at,"series":series,"gaps":gaps},
        "events":{"events":events(samples)},
    });
    // 尽可能保留排序靠前的进程，同时给曲线、断档和事件留足空间。
    let mut bytes = serde_json::to_vec(&result).map_or(protocol::MAX_LINE, |line| line.len()) + 128;
    processes.retain(|row| {
        if bytes >= protocol::MAX_LINE {
            return false;
        }
        bytes += serde_json::to_vec(row).map_or(protocol::MAX_LINE, |line| line.len() + 1);
        bytes < protocol::MAX_LINE
    });
    result["processes"] = json!({"listed":processes.len(),"processes":processes});
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cpu(at: i64, value: f64) -> Sample {
        Sample {
            at,
            system: SystemReadings {
                cpu: Some(value),
                ..SystemReadings::default()
            },
        }
    }

    #[test]
    fn empty_history_and_available_units_match_the_wire_contract() {
        let empty = history_value(&[], 0, 3_600_000, None, vec![]);
        assert_eq!(empty["status"], "ready");
        assert_eq!(empty["metrics"]["metrics"], json!([]));
        assert_eq!(empty["series"]["at"], json!([]));
        assert_eq!(empty["series"]["gaps"], json!([]));
        assert!(empty["metric"].is_null());

        let sample = Sample {
            at: 1_000,
            system: SystemReadings {
                cpu: Some(42.0),
                mem_used: Some(7_000_000),
                net_send: Some(99),
                ..SystemReadings::default()
            },
        };
        let value = history_value(&[sample], 0, 10_000, Some("netSend"), vec![]);
        assert_eq!(value["metric"], "netSend");
        assert_eq!(value["metrics"]["metrics"][1]["unit"], "bytes");
        assert_eq!(value["metrics"]["metrics"][2]["unit"], "bytesPerSecond");
        assert_eq!(value["series"]["series"]["netSend"]["mean"], json!([99.0]));
        assert!(value["series"]["series"].get("cpu").is_none());
    }

    #[test]
    fn hour_aggregates_mean_and_peak_and_reports_leading_internal_and_trailing_gaps() {
        let samples = [cpu(100_000, 20.0), cpu(110_000, 40.0), cpu(140_000, 80.0)];
        let (buckets, gaps) = buckets_and_gaps(&samples, 0, 3_600_000, 22_500, &METRICS[0]);
        assert_eq!(
            gaps,
            [(0, 100_000), (120_000, 140_000), (150_000, 3_600_000)]
        );
        assert_eq!(buckets.len(), 2);
        assert_eq!(buckets[0].at, 110_000);
        assert_eq!(buckets[0].total / f64::from(buckets[0].count), 30.0);
        assert_eq!(buckets[0].peak, 40.0);
        assert_eq!(buckets[1].at, 140_000);
        assert_eq!(buckets[1].peak, 80.0);
    }

    #[test]
    fn high_use_observations_require_sustained_above_threshold_values_and_preserve_peak_time() {
        let records = [
            cpu(0, 85.0),
            cpu(10_000, 98.0),
            cpu(20_000, 92.0),
            cpu(30_000, 90.0),
            cpu(40_000, 84.0),
            cpu(50_000, 95.0),
            cpu(60_000, 99.0),
            cpu(95_000, 93.0),
            cpu(105_000, 89.0),
            cpu(115_000, 90.0),
        ];
        let events = events(&records);
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0],
            json!({
                "kind":"highUsage","resource":"cpu","unit":"percent","from":iso_time(0),
                "to":iso_time(30_000),"peak":98.0,"peakAt":iso_time(10_000)
            })
        );
    }

    #[test]
    fn month_output_preserves_chart_breaks_and_real_timestamps_under_dense_gap_and_byte_limits() {
        let end = super::super::RETENTION;
        let spacing = end / BUCKET_COUNT as i64;
        let samples: Vec<_> = (1..end / 40_000)
            .map(|index| cpu(index * 40_000 + index % 5, 20.0 + index as f64 % 80.0))
            .collect();
        let (buckets, gaps) = buckets_and_gaps(&samples, 0, end, spacing, &METRICS[0]);
        assert_eq!(buckets.len(), BUCKET_COUNT);
        assert!(gaps.len() <= BUCKET_COUNT + 1);
        for bucket in &buckets {
            assert!(
                samples
                    .binary_search_by_key(&bucket.at, |sample| sample.at)
                    .is_ok()
            );
        }
        for pair in buckets.windows(2) {
            assert!(
                gaps.iter()
                    .any(|gap| gap.0 >= pair[0].at && gap.1 <= pair[1].at)
            );
        }
        for &(_, end) in &gaps {
            assert!(
                end == super::super::RETENTION
                    || samples
                        .binary_search_by_key(&end, |sample| sample.at)
                        .is_ok()
            );
        }

        let rows = (0..60)
            .map(|pid| json!({"name":"🧪".repeat(256),"pid":pid}))
            .collect();
        let response = history_value(&samples, 0, end, Some("cpu"), rows);
        assert!(protocol::fits(&response));
        assert_eq!(
            response["series"]["at"].as_array().unwrap().len(),
            BUCKET_COUNT
        );
        let listed = response["processes"]["listed"].as_u64().unwrap();
        assert!(listed > 0 && listed < 60);
        assert_eq!(response["processes"]["processes"][0]["pid"], 0);
    }
}
