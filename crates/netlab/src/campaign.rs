//! Fault families, client variants, and seeded campaigns over them.

use crate::client::{Callers, ClientConfig, Continuity, Outcome};
use crate::server::ServerConfig;
use crate::sim::{Dice, Ms, percentile};
use crate::world::{Fault, Report, Scenario, World};
use inline_core::link::{LinkConfig, Liveness, Timeout};
use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::time::Duration;

/// Fault families.
pub const FAMILIES: &[&str] = &[
    "calm",
    "mobile",
    "zombie",
    "deploy",
    "stall",
    "lifecycle",
    "mixed",
];

const MIN: Ms = 60_000;

/// Builds the scenario for `family` and `seed`.
pub fn scenario(family: &'static str, seed: u64) -> Scenario {
    let mut dice = Dice::new(seed ^ 0x5eed);
    let duration_ms = 20 * MIN;
    let mut faults = Vec::new();
    let mut every = |mean: f64, dice: &mut Dice, make: &mut dyn FnMut(&mut Dice) -> Fault| {
        let mut at = dice.exp(mean) as Ms;
        while at < duration_ms {
            faults.push((at, make(dice)));
            at += dice.exp(mean) as Ms;
        }
    };
    let rtt_ms = match family {
        "calm" | "deploy" | "stall" => 40.0 + dice.unit() * 60.0,
        _ => 120.0 + dice.unit() * 200.0,
    };
    let offline = |dice: &mut Dice| Fault::Offline {
        for_ms: dice.lognormal(8_000.0, 1.2) as Ms,
    };
    let dead = |dice: &mut Dice| Fault::DeadNetwork {
        for_ms: dice.lognormal(20_000.0, 0.8) as Ms,
    };
    let route = |dice: &mut Dice| Fault::RouteChange {
        kills_socket: dice.chance(0.5),
    };
    let slow = |dice: &mut Dice| Fault::Slow {
        for_ms: dice.range(10_000, 60_000),
        rtt_ms: 1_500.0 + dice.unit() * 6_000.0,
    };
    let deploy = |dice: &mut Dice| Fault::Deploy {
        drain_ms: dice.range(5_000, 20_000),
        down_ms: dice.range(1_000, 8_000),
    };
    let stall = |dice: &mut Dice| Fault::Stall {
        for_ms: dice.lognormal(12_000.0, 0.8) as Ms,
    };
    let background = |dice: &mut Dice| Fault::Background {
        for_ms: dice.lognormal(60_000.0, 1.5) as Ms,
    };
    let sleep = |dice: &mut Dice| Fault::Sleep {
        for_ms: dice.lognormal(5.0 * MIN as f64, 1.0) as Ms,
    };
    match family {
        "calm" => every(10.0 * MIN as f64, &mut dice, &mut |_| Fault::Reset),
        "mobile" => {
            every(3.0 * MIN as f64, &mut dice, &mut { route });
            every(4.0 * MIN as f64, &mut dice, &mut { offline });
            every(5.0 * MIN as f64, &mut dice, &mut { slow });
            every(8.0 * MIN as f64, &mut dice, &mut |_| Fault::Reset);
        }
        "zombie" => {
            every(2.0 * MIN as f64, &mut dice, &mut |_| Fault::Zombie);
            every(6.0 * MIN as f64, &mut dice, &mut { dead });
        }
        "deploy" => {
            every(4.0 * MIN as f64, &mut dice, &mut { deploy });
            every(8.0 * MIN as f64, &mut dice, &mut { stall });
        }
        "stall" => every(3.0 * MIN as f64, &mut dice, &mut { stall }),
        "lifecycle" => {
            every(4.0 * MIN as f64, &mut dice, &mut { background });
            every(10.0 * MIN as f64, &mut dice, &mut { sleep });
        }
        "mixed" => {
            every(6.0 * MIN as f64, &mut dice, &mut { route });
            every(8.0 * MIN as f64, &mut dice, &mut { offline });
            every(8.0 * MIN as f64, &mut dice, &mut { slow });
            every(5.0 * MIN as f64, &mut dice, &mut |_| Fault::Zombie);
            every(12.0 * MIN as f64, &mut dice, &mut { dead });
            every(8.0 * MIN as f64, &mut dice, &mut { deploy });
            every(10.0 * MIN as f64, &mut dice, &mut { stall });
            every(8.0 * MIN as f64, &mut dice, &mut { background });
        }
        _ => panic!("unknown family {family}"),
    }
    faults.sort_by_key(|(at, _)| *at);
    // Every fault ends inside the active period, so the heal that follows is
    // real: the oracle then checks recovery, not an outage still in progress.
    for (at, fault) in &mut faults {
        let left = duration_ms.saturating_sub(*at).max(1);
        match fault {
            Fault::Offline { for_ms }
            | Fault::DeadNetwork { for_ms }
            | Fault::Slow { for_ms, .. }
            | Fault::Stall { for_ms }
            | Fault::Background { for_ms }
            | Fault::Sleep { for_ms } => *for_ms = (*for_ms).min(left),
            Fault::Deploy { drain_ms, down_ms } => {
                *drain_ms = (*drain_ms).min(left / 2).max(1);
                *down_ms = (*down_ms).min(left / 2).max(1);
            }
            Fault::Zombie | Fault::Reset | Fault::RouteChange { .. } => {}
        }
    }
    Scenario {
        family,
        seed,
        faults,
        duration_ms,
        rtt_ms,
        send_every_ms: 30_000.0,
        mutate_every_ms: 120_000.0,
        read_every_ms: 40_000.0,
        background_every_ms: 8_000.0,
    }
}

/// A named client and server pairing.
#[derive(Clone, Debug)]
pub struct Variant {
    /// Client.
    pub client: ClientConfig,
    /// Server.
    pub server: ServerConfig,
}

/// The variants: today's client, single-policy changes, and the candidate.
pub fn variants() -> Vec<Variant> {
    let server = ServerConfig::default();
    let named = |name: &str, client: ClientConfig| Variant {
        client: ClientConfig {
            name: name.into(),
            ..client
        },
        server: server.clone(),
    };
    let adaptive = LinkConfig {
        liveness: Liveness::Progress {
            timeout: Timeout::Adaptive {
                min: Duration::from_secs(4),
                max: Duration::from_secs(12),
                multiplier: 3,
            },
            idle_interval: Duration::from_secs(15),
        },
        ..LinkConfig::telegram_like()
    };
    let mut drain = named("next+drain", ClientConfig::next());
    drain.server.close_at_drain = true;
    let mut keys = named("next+keys", ClientConfig::next());
    keys.server.keys_survive_restart = true;
    let mut server_fixes = named("next+server", ClientConfig::next());
    server_fixes.server.close_at_drain = true;
    server_fixes.server.keys_survive_restart = true;
    let progress = |timeout_s: u64, idle_s: u64| LinkConfig {
        liveness: Liveness::Progress {
            timeout: Timeout::Fixed(Duration::from_secs(timeout_s)),
            idle_interval: Duration::from_secs(idle_s),
        },
        ..LinkConfig::telegram_like()
    };
    vec![
        // Today's Apple client.
        named("legacy", ClientConfig::legacy()),
        // One change at a time on top of it.
        named(
            "legacy+wait",
            ClientConfig {
                callers: Callers::Wait,
                request_timeout: None,
                ..ClientConfig::legacy()
            },
        ),
        named(
            "legacy+durable",
            ClientConfig {
                continuity: Continuity::Durable,
                callers: Callers::Wait,
                request_timeout: None,
                settle_unknown: true,
                ..ClientConfig::legacy()
            },
        ),
        named(
            "link-only",
            ClientConfig {
                link: LinkConfig::telegram_like(),
                milestones: true,
                ..ClientConfig::legacy()
            },
        ),
        // The candidate and its rejected neighbours.
        named("next", ClientConfig::next()),
        named(
            "next-idle30",
            ClientConfig {
                link: progress(12, 30),
                ..ClientConfig::next()
            },
        ),
        named(
            "next-t8",
            ClientConfig {
                link: progress(8, 15),
                ..ClientConfig::next()
            },
        ),
        named(
            "next-adaptive",
            ClientConfig {
                link: adaptive,
                ..ClientConfig::next()
            },
        ),
        named(
            "next-nomile",
            ClientConfig {
                milestones: false,
                ..ClientConfig::next()
            },
        ),
        // Server changes under the candidate.
        drain,
        keys,
        server_fixes,
    ]
}

/// Deliberately broken pairings: the oracle must catch each one.
pub fn controls() -> Vec<Variant> {
    let mut no_replay = Variant {
        client: ClientConfig {
            name: "control-no-replay".into(),
            ..ClientConfig::next()
        },
        server: ServerConfig::default(),
    };
    no_replay.server.replay = false;
    let no_catch_up = Variant {
        client: ClientConfig {
            name: "control-no-catch-up".into(),
            skip_catch_up: true,
            ..ClientConfig::next()
        },
        server: ServerConfig::default(),
    };
    vec![no_replay, no_catch_up]
}

/// Aggregated results for one family and variant.
#[derive(Clone, Debug, Default)]
pub struct Summary {
    /// Runs.
    pub runs: u64,
    /// Runs whose store matched the server.
    pub converged: u64,
    /// First divergence seen.
    pub divergence: Option<(u64, String)>,
    /// Outcomes by kind.
    pub outcomes: BTreeMap<(&'static str, Outcome), u64>,
    /// Latencies by kind.
    pub latency: BTreeMap<&'static str, Vec<f64>>,
    /// Delivery latencies.
    pub delivery: Vec<f64>,
    /// Undelivered writes.
    pub undelivered: u64,
    /// Duplicate executions.
    pub duplicates: u64,
    /// Hung intents.
    pub hung: u64,
    /// Healthy sockets torn down.
    pub false_teardowns: u64,
    /// Zombie detection times.
    pub zombie_detect: Vec<f64>,
    /// Opens.
    pub opens: u64,
    /// Pings.
    pub pings: u64,
    /// Key exchanges.
    pub key_exchanges: u64,
    /// Same-ID resends.
    pub resent: u64,
    /// Replay hits.
    pub replay_hits: u64,
    /// Teardowns by reason.
    pub teardowns: BTreeMap<String, u64>,
    /// Virtual time.
    pub sim_ms: u64,
    /// Events.
    pub events: u64,
}

impl Summary {
    fn add(&mut self, seed: u64, report: Report) {
        self.runs += 1;
        if report.converged {
            self.converged += 1;
        } else if self.divergence.is_none() {
            self.divergence = Some((seed, report.divergence.unwrap_or_default()));
        }
        for (key, count) in report.outcomes {
            *self.outcomes.entry(key).or_default() += count;
        }
        for (kind, values) in report.latency {
            self.latency.entry(kind).or_default().extend(values);
        }
        self.delivery.extend(report.delivery);
        self.undelivered += report.undelivered;
        self.duplicates += report.duplicate_executions;
        self.hung += report.hung;
        self.false_teardowns += report.false_teardowns;
        self.zombie_detect.extend(report.zombie_detect);
        self.opens += report.opens;
        self.pings += report.pings;
        self.key_exchanges += report.key_exchanges;
        self.resent += report.resent_same_id;
        self.replay_hits += report.replay_hits;
        for (why, count) in report.teardowns {
            *self.teardowns.entry(why).or_default() += count;
        }
        self.sim_ms += report.sim_ms;
        self.events += report.events;
    }

    fn count(&self, kind: &str, outcome: Option<Outcome>) -> u64 {
        self.outcomes
            .iter()
            .filter(|((k, o), _)| *k == kind && outcome.is_none_or(|want| *o == want))
            .map(|(_, count)| *count)
            .sum()
    }

    /// Share of intents of `kind` that ended Ok, in percent.
    pub fn ok_rate(&self, kind: &str) -> f64 {
        let total = self.count(kind, None);
        if total == 0 {
            return 100.0;
        }
        100.0 * self.count(kind, Some(Outcome::Ok)) as f64 / total as f64
    }

    /// Latency percentile for `kind`, in seconds.
    pub fn latency_s(&self, kind: &str, p: f64) -> f64 {
        let mut values = self.latency.get(kind).cloned().unwrap_or_default();
        percentile(&mut values, p) / 1_000.0
    }
}

/// Runs `seeds` seeds of `family` for every variant, `threads` at a time.
pub fn run(
    family: &'static str,
    seeds: std::ops::Range<u64>,
    variants: &[Variant],
    threads: usize,
) -> Vec<(String, Summary)> {
    variants
        .iter()
        .map(|variant| {
            let seeds: Vec<u64> = seeds.clone().collect();
            let chunks: Vec<Vec<u64>> = seeds
                .chunks(seeds.len().div_ceil(threads.max(1)).max(1))
                .map(<[u64]>::to_vec)
                .collect();
            let reports: Vec<(u64, Report)> = std::thread::scope(|scope| {
                let handles: Vec<_> = chunks
                    .into_iter()
                    .map(|chunk| {
                        let variant = variant.clone();
                        scope.spawn(move || {
                            chunk
                                .into_iter()
                                .map(|seed| {
                                    let world = World::new(
                                        scenario(family, seed),
                                        variant.client.clone(),
                                        variant.server.clone(),
                                    );
                                    (seed, world.run())
                                })
                                .collect::<Vec<_>>()
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .flat_map(|handle| handle.join().expect("run panicked"))
                    .collect()
            });
            let mut summary = Summary::default();
            for (seed, report) in reports {
                summary.add(seed, report);
            }
            (variant.client.name.clone(), summary)
        })
        .collect()
}

/// A Markdown table for one family.
pub fn table(family: &str, rows: &[(String, Summary)]) -> String {
    let mut out = String::new();
    let _ = writeln!(out, "\n### {family}\n");
    let _ = writeln!(
        out,
        "| variant | conv | send ok | send p50/p99 s | mutate ok | unknown | dup | read ok | read p99 s | push p50/p99 s | lost push | hung | false td | zombie p50/p95 s | opens/h | pings/h | kx |"
    );
    let _ = writeln!(
        out,
        "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|"
    );
    for (name, s) in rows {
        let hours = (s.sim_ms as f64 / 3_600_000.0).max(1e-9);
        let mut delivery = s.delivery.clone();
        let mut zombie = s.zombie_detect.clone();
        let _ = writeln!(
            out,
            "| {name} | {}/{} | {:.1}% | {:.1}/{:.1} | {:.1}% | {} | {} | {:.1}% | {:.1} | {:.2}/{:.1} | {} | {} | {} | {:.1}/{:.1} | {:.1} | {:.0} | {} |",
            s.converged,
            s.runs,
            s.ok_rate("send"),
            s.latency_s("send", 50.0),
            s.latency_s("send", 99.0),
            s.ok_rate("mutate"),
            s.count("mutate", Some(Outcome::Unknown)),
            s.duplicates,
            s.ok_rate("read"),
            s.latency_s("read", 99.0),
            percentile(&mut delivery, 50.0) / 1_000.0,
            percentile(&mut delivery, 99.0) / 1_000.0,
            s.undelivered,
            s.hung,
            s.false_teardowns,
            percentile(&mut zombie, 50.0) / 1_000.0,
            percentile(&mut zombie, 95.0) / 1_000.0,
            s.opens as f64 / hours,
            s.pings as f64 / hours,
            s.key_exchanges,
        );
    }
    out
}
