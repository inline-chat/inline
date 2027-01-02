//! A model of the V3 host: per-socket sessions, acks on receipt, the durable
//! replay table, deadlines with 503/504, pushes per socket, drain and restart.

use crate::sim::{Dice, Ms};
use crate::wire::{Call, Down, KeyId, LinkId, Reply, Up};
use inline_core::sync::BucketKey;
use inline_core::testing::{BucketServer, EPOCH};
use inline_protocol::proto;
use std::collections::{BTreeMap, HashMap, HashSet};

/// Tunables. Defaults are the production server's.
#[derive(Clone, Debug)]
pub struct ServerConfig {
    /// Message IDs older than this are refused with bad_msg 16.
    pub msg_window_ms: Ms,
    /// A replay claim with no result answers "still running" this long, then 504.
    pub claim_unknown_ms: Ms,
    /// Completed replay rows are kept this long.
    pub replay_retention_ms: Ms,
    /// Requests not finished by this deadline get 503 (not started) or 504.
    pub deadline_ms: Ms,
    /// More requests in flight on one socket than this get 503.
    pub max_inflight: usize,
    /// Replay rows are keyed by a stable identity instead of the temporary
    /// key, so they survive a deploy (a proposed server change; today false).
    pub replay_survives_rekey: bool,
    /// Median service time of an RPC, in milliseconds.
    pub service_median_ms: f64,
    /// Close every socket with 1012 as soon as draining starts, instead of
    /// closing each one on its next frame (today) and the rest at shutdown.
    pub close_at_drain: bool,
    /// Temporary keys survive a restart (kept in shared storage), so clients
    /// reconnect without a key exchange (a proposed server change).
    pub keys_survive_restart: bool,
    /// The replay table exists (a negative control turns it off).
    pub replay: bool,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            msg_window_ms: 300_000,
            claim_unknown_ms: 60_000,
            replay_retention_ms: 600_000,
            deadline_ms: 30_000,
            max_inflight: 64,
            replay_survives_rekey: false,
            service_median_ms: 25.0,
            close_at_drain: false,
            keys_survive_restart: false,
            replay: true,
        }
    }
}

/// What the world must do for the server.
#[derive(Debug)]
pub enum ServerOut {
    /// Deliver to the client over this socket.
    Send(LinkId, Down),
    /// Close this socket with a code.
    Close(LinkId, u16),
    /// Run this job at this time.
    Later(Ms, Job),
}

/// Deferred server work.
#[derive(Debug)]
pub enum Job {
    /// An RPC finished executing.
    Finish {
        /// Socket it came on.
        link: LinkId,
        /// Its message ID.
        msg_id: i64,
        /// What ran.
        call: Call,
        /// Its replay row, for writes.
        claim: Option<ClaimKey>,
        /// Whether a 504 already went out (the result is only stored).
        timed_out: bool,
    },
    /// The deadline passed before execution started: 503.
    Reject {
        /// Socket.
        link: LinkId,
        /// Message ID.
        msg_id: i64,
        /// Replay row.
        claim: Option<ClaimKey>,
    },
    /// The deadline passed after execution started: 504 now, result later.
    Unknown {
        /// Socket.
        link: LinkId,
        /// Message ID.
        msg_id: i64,
    },
}

/// Key of a replay row.
pub type ClaimKey = (KeyId, i64, i64);

#[derive(Clone, Debug)]
enum Claim {
    Running { since: Ms },
    Done { reply: Reply, until: Ms },
}

#[derive(Clone, Debug, Default)]
struct Socket {
    key: Option<KeyId>,
    session: Option<i64>,
    inflight: usize,
}

/// Counters the oracle and the report read.
#[derive(Clone, Debug, Default)]
pub struct ServerStats {
    /// Key exchanges completed.
    pub key_exchanges: u64,
    /// Sockets that sent Hello.
    pub sessions: u64,
    /// Socket opens per second of virtual time (for herd peaks).
    pub opens_per_second: BTreeMap<Ms, u32>,
    /// Replay hits that returned a cached result.
    pub replay_hits: u64,
    /// Duplicates answered "still running".
    pub still_running: u64,
    /// 503s and 504s sent.
    pub rejected: u64,
    /// 504s sent.
    pub unknown: u64,
    /// Refused as too old.
    pub too_old: u64,
    /// RPCs executed.
    pub executed: u64,
}

/// The model server.
pub struct Server {
    /// Tunables.
    pub config: ServerConfig,
    dice: Dice,
    /// Accepting connections.
    pub up: bool,
    /// Draining before a shutdown.
    pub draining: bool,
    keys: HashSet<KeyId>,
    next_key: KeyId,
    sockets: HashMap<LinkId, Socket>,
    replay: HashMap<ClaimKey, Claim>,
    /// Update journals.
    pub buckets: BucketServer,
    sends: HashMap<i64, proto::Update>,
    /// Executions per `Mutate` op: anything above one is a duplicate.
    pub mutations: HashMap<u64, u32>,
    /// Stall windows: no execution starts or finishes inside them.
    pub stalls: Vec<(Ms, Ms)>,
    /// Counters.
    pub stats: ServerStats,
    out: Vec<ServerOut>,
}

impl Server {
    /// A fresh server.
    pub fn new(config: ServerConfig, dice: Dice) -> Self {
        Self {
            config,
            dice,
            up: true,
            draining: false,
            keys: HashSet::new(),
            next_key: 1,
            sockets: HashMap::new(),
            replay: HashMap::new(),
            buckets: BucketServer::default(),
            sends: HashMap::new(),
            mutations: HashMap::new(),
            stalls: Vec::new(),
            stats: ServerStats::default(),
            out: Vec::new(),
        }
    }

    /// Takes everything the server wants done.
    pub fn drain_out(&mut self) -> Vec<ServerOut> {
        std::mem::take(&mut self.out)
    }

    /// Server date in Unix seconds.
    pub fn date(now: Ms) -> i64 {
        EPOCH + (now / 1_000) as i64
    }

    /// A socket finished its transport handshake.
    pub fn accept(&mut self, now: Ms, link: LinkId) {
        self.sockets.insert(link, Socket::default());
        *self.stats.opens_per_second.entry(now / 1_000).or_default() += 1;
    }

    /// A socket is gone (the server noticed).
    pub fn disconnect(&mut self, link: LinkId) {
        self.sockets.remove(&link);
    }

    /// Whether the server still holds this socket.
    pub fn holds(&self, link: LinkId) -> bool {
        self.sockets.contains_key(&link)
    }

    /// One record from a socket.
    pub fn receive(&mut self, now: Ms, link: LinkId, up: Up) {
        if !self.sockets.contains_key(&link) {
            return;
        }
        if self.draining {
            self.close(link, 1001);
            return;
        }
        match up {
            Up::KeyExchange { step } => {
                let key = (step >= 2).then(|| {
                    let key = self.next_key;
                    self.next_key += 1;
                    self.keys.insert(key);
                    self.stats.key_exchanges += 1;
                    key
                });
                self.send(link, Down::KeyExchange { key });
            }
            Up::Hello { key, session } => {
                if !self.keys.contains(&key) {
                    self.close(link, 4401);
                    return;
                }
                let socket = self.sockets.get_mut(&link).expect("checked");
                socket.key = Some(key);
                socket.session = Some(session);
                self.stats.sessions += 1;
                self.send(link, Down::NewSession);
            }
            Up::Ping { id } => self.send(link, Down::Pong { id }),
            Up::Rpc { msg_id, call } => self.rpc(now, link, msg_id, call),
        }
    }

    fn rpc(&mut self, now: Ms, link: LinkId, msg_id: i64, call: Call) {
        let socket = self.sockets.get(&link).cloned().unwrap_or_default();
        let (Some(key), Some(session)) = (socket.key, socket.session) else {
            self.close(link, 1002);
            return;
        };
        let sent_at = (msg_id >> 22) as Ms;
        if now.saturating_sub(sent_at) > self.config.msg_window_ms {
            self.stats.too_old += 1;
            self.send(link, Down::BadMsg { msg_id, code: 16 });
            return;
        }
        self.send(link, Down::Ack { msg_id });
        let claim = (!call.is_read_only() && self.config.replay).then(|| {
            let identity = if self.config.replay_survives_rekey {
                0
            } else {
                key
            };
            (identity, session, msg_id)
        });
        if let Some(claim) = claim {
            match self.replay.get(&claim).cloned() {
                Some(Claim::Done { reply, until }) if until > now => {
                    self.stats.replay_hits += 1;
                    self.send(link, Down::Result { msg_id, reply });
                    return;
                }
                Some(Claim::Running { since }) => {
                    if now.saturating_sub(since) < self.config.claim_unknown_ms {
                        self.stats.still_running += 1;
                        self.send(link, Down::StillRunning { msg_id });
                    } else {
                        self.stats.unknown += 1;
                        self.send(
                            link,
                            Down::Result {
                                msg_id,
                                reply: Reply::Error(504),
                            },
                        );
                    }
                    return;
                }
                _ => {
                    self.replay.insert(claim, Claim::Running { since: now });
                }
            }
        }
        if socket.inflight >= self.config.max_inflight {
            self.finish_reject(now, link, msg_id, claim);
            return;
        }
        self.sockets.get_mut(&link).expect("checked").inflight += 1;
        let queued = now + self.dice.range(0, 3);
        let start = self.after_stalls(queued);
        let deadline = now + self.config.deadline_ms;
        if start > deadline {
            self.out.push(ServerOut::Later(
                deadline,
                Job::Reject {
                    link,
                    msg_id,
                    claim,
                },
            ));
            return;
        }
        let service = self.dice.lognormal(self.service_median(&call), 0.6) as Ms;
        let finish = self.after_stalls(start + service.max(1));
        let timed_out = finish > deadline;
        if timed_out {
            self.out
                .push(ServerOut::Later(deadline, Job::Unknown { link, msg_id }));
        }
        self.out.push(ServerOut::Later(
            finish,
            Job::Finish {
                link,
                msg_id,
                call,
                claim,
                timed_out,
            },
        ));
    }

    fn service_median(&self, call: &Call) -> f64 {
        match call {
            Call::Updates(_) => self.config.service_median_ms * 2.0,
            _ => self.config.service_median_ms,
        }
    }

    /// The first moment at or after `at` outside every stall.
    fn after_stalls(&self, mut at: Ms) -> Ms {
        loop {
            let Some(&(_, end)) = self
                .stalls
                .iter()
                .find(|(start, end)| *start <= at && at < *end)
            else {
                return at;
            };
            at = end;
        }
    }

    /// Runs a deferred job.
    pub fn job(&mut self, now: Ms, job: Job) {
        match job {
            Job::Reject {
                link,
                msg_id,
                claim,
            } => {
                self.release(link);
                self.finish_reject(now, link, msg_id, claim);
            }
            Job::Unknown { link, msg_id } => {
                self.stats.unknown += 1;
                self.send(
                    link,
                    Down::Result {
                        msg_id,
                        reply: Reply::Error(504),
                    },
                );
            }
            Job::Finish {
                link,
                msg_id,
                call,
                claim,
                timed_out,
            } => {
                self.release(link);
                self.stats.executed += 1;
                let reply = self.execute(now, link, call);
                if let Some(claim) = claim {
                    self.replay.insert(
                        claim,
                        Claim::Done {
                            reply: reply.clone(),
                            until: now + self.config.replay_retention_ms,
                        },
                    );
                }
                if !timed_out {
                    self.send(link, Down::Result { msg_id, reply });
                }
            }
        }
    }

    fn release(&mut self, link: LinkId) {
        if let Some(socket) = self.sockets.get_mut(&link) {
            socket.inflight = socket.inflight.saturating_sub(1);
        }
    }

    fn finish_reject(&mut self, now: Ms, link: LinkId, msg_id: i64, claim: Option<ClaimKey>) {
        self.stats.rejected += 1;
        let reply = Reply::Error(503);
        if let Some(claim) = claim {
            self.replay.insert(
                claim,
                Claim::Done {
                    reply: reply.clone(),
                    until: now + self.config.replay_retention_ms,
                },
            );
        }
        self.send(link, Down::Result { msg_id, reply });
    }

    fn execute(&mut self, now: Ms, link: LinkId, call: Call) -> Reply {
        let date = Self::date(now);
        match call {
            Call::UpdatesState(input) => {
                let (hints, result) = self.buckets.updates_state(&input, date);
                for hint in hints {
                    self.send(link, Down::Push(Box::new(hint)));
                }
                Reply::UpdatesState(result)
            }
            Call::Updates(input) => Reply::Updates(self.buckets.updates(&input)),
            Call::Send { random_id, bucket } => {
                if let Some(existing) = self.sends.get(&random_id) {
                    return Reply::Sent(Box::new(existing.clone()));
                }
                let update = self.buckets.write(bucket, date);
                self.sends.insert(random_id, update.clone());
                self.push_except(link, &update);
                Reply::Sent(Box::new(update))
            }
            Call::Mutate { op } => {
                *self.mutations.entry(op).or_default() += 1;
                Reply::Done
            }
            Call::Read { .. } => Reply::Done,
        }
    }

    /// Another user writes to `bucket`; every open socket gets the push.
    pub fn background_write(&mut self, now: Ms, bucket: BucketKey) -> proto::Update {
        let update = self.buckets.write(bucket, Self::date(now));
        self.push_except(0, &update);
        update
    }

    fn push_except(&mut self, except: LinkId, update: &proto::Update) {
        let links: Vec<LinkId> = self
            .sockets
            .iter()
            .filter(|(link, socket)| **link != except && socket.session.is_some())
            .map(|(link, _)| *link)
            .collect();
        for link in links {
            self.send(link, Down::Push(Box::new(update.clone())));
        }
    }

    /// Starts draining: every later frame gets 1001.
    pub fn begin_drain(&mut self) {
        self.draining = true;
        if self.config.close_at_drain {
            let links: Vec<LinkId> = self.sockets.keys().copied().collect();
            for link in links {
                self.close(link, 1012);
            }
        }
    }

    /// Shuts down: every socket closes with 1001 and the server stops.
    pub fn shutdown(&mut self) {
        let links: Vec<LinkId> = self.sockets.keys().copied().collect();
        for link in links {
            self.close(link, 1001);
        }
        self.up = false;
    }

    /// Starts again. Temporary keys lived in memory and are gone; replay rows
    /// and journals were in the database and stay.
    pub fn restart(&mut self) {
        self.up = true;
        self.draining = false;
        if !self.config.keys_survive_restart {
            self.keys.clear();
        }
        self.sockets.clear();
    }

    fn send(&mut self, link: LinkId, down: Down) {
        self.out.push(ServerOut::Send(link, down));
    }

    fn close(&mut self, link: LinkId, code: u16) {
        self.sockets.remove(&link);
        self.out.push(ServerOut::Close(link, code));
    }
}
