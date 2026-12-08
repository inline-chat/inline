//! Reconnect herd after a deploy: many clients running the real [`Link`]
//! policy lose their sockets at once; how hard do they hit the next server?

use crate::sim::{Dice, Ms, Queue};
use inline_core::link::{self, Attempt, Close, Link, LinkConfig};
use inline_session::{Instant, SeededRng};

/// What the server saw.
#[derive(Debug, Default)]
pub struct Herd {
    /// Connection attempts that reached the server, per 100 ms.
    pub arrivals: Vec<u32>,
    /// Attempts refused while the server was down.
    pub refused: u64,
    /// When the last client was back, in ms after the close.
    pub all_back_ms: Ms,
    /// When half were back.
    pub half_back_ms: Ms,
}

enum Ev {
    Input(usize, link::Input),
}

/// `clients` sockets close with `code` at time zero; the server accepts again
/// after `down_ms`. Opening takes `rtt_ms` round trips' worth of time.
pub fn run(
    config: &LinkConfig,
    clients: usize,
    code: u16,
    down_ms: Ms,
    rtt_ms: Ms,
    seed: u64,
) -> Herd {
    let mut dice = Dice::new(seed);
    let mut links: Vec<Link> = Vec::with_capacity(clients);
    let mut queue: Queue<Ev> = Queue::default();
    let mut back = vec![false; clients];
    let mut herd = Herd::default();
    let start: Ms = 3_600_000;
    for index in 0..clients {
        let mut link = Link::new(
            config.clone(),
            Instant::ZERO,
            Box::new(SeededRng::new(dice.u64())),
        );
        // Each client has been connected for a while.
        link.handle_input(Instant::ZERO, link::Input::Want(true));
        let attempt = link.current_attempt().expect("opening");
        link.handle_input(Instant::from_millis(10), link::Input::Opened(attempt));
        link.handle_input(Instant::from_millis(20), link::Input::Data(attempt));
        while !matches!(link.poll_output(), link::Output::Timeout(_)) {}
        // Spread the close by the time it takes to reach each client.
        let at = start + dice.range(0, rtt_ms / 2);
        queue.push(
            at,
            Ev::Input(index, link::Input::Closed(attempt, Close::Server(code))),
        );
        links.push(link);
    }
    let mut deadlines: Vec<Option<Ms>> = vec![None; clients];
    let mut timers: Queue<usize> = Queue::default();
    let mut returned = 0usize;
    let mut now: Ms;
    loop {
        let next_ev = queue.peek_time();
        let next_timer = timers.peek_time();
        let (at, from_timer) = match (next_ev, next_timer) {
            (Some(a), Some(b)) if b < a => (b, true),
            (Some(a), _) => (a, false),
            (None, Some(b)) => (b, true),
            (None, None) => break,
        };
        now = at;
        let (index, input) = if from_timer {
            let (_, index) = timers.pop().expect("peeked");
            if deadlines[index] != Some(at) {
                continue;
            }
            (index, link::Input::Timeout)
        } else {
            let (_, Ev::Input(index, input)) = queue.pop().expect("peeked");
            (index, input)
        };
        let link = &mut links[index];
        link.handle_input(Instant::from_millis(now), input);
        loop {
            match link.poll_output() {
                link::Output::Open(attempt) => {
                    let reach = now + rtt_ms;
                    if reach < start + down_ms {
                        herd.refused += 1;
                        queue.push(
                            reach + rtt_ms / 2,
                            Ev::Input(index, link::Input::Closed(attempt, Close::Error)),
                        );
                    } else {
                        let slot = ((reach - start) / 100) as usize;
                        if herd.arrivals.len() <= slot {
                            herd.arrivals.resize(slot + 1, 0);
                        }
                        herd.arrivals[slot] += 1;
                        let opened = reach + rtt_ms * 3 / 2;
                        queue.push(opened, Ev::Input(index, link::Input::Opened(attempt)));
                        queue.push(opened + 1, Ev::Input(index, link::Input::Data(attempt)));
                    }
                }
                link::Output::Timeout(deadline) => {
                    let deadline = deadline.map(Instant::as_millis);
                    deadlines[index] = deadline;
                    if let Some(at) = deadline {
                        timers.push(at, index);
                    }
                    break;
                }
                _ => {}
            }
        }
        if !back[index] && link.open_attempt().is_some() {
            back[index] = true;
            returned += 1;
            if returned * 2 >= clients && herd.half_back_ms == 0 {
                herd.half_back_ms = now - start;
            }
            if returned == clients {
                herd.all_back_ms = now - start;
                break;
            }
        }
        let _ = Attempt(0);
    }
    herd
}
