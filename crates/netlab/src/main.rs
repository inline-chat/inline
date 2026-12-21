//! `netlab [--seeds N] [--from S] [--families a,b] [--variants x,y] [--threads T]`
//!
//! Prints one Markdown table per fault family.

use inline_netlab::campaign::{self, FAMILIES};
use std::time::Instant;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let flag = |name: &str| {
        args.iter()
            .position(|arg| arg == name)
            .and_then(|index| args.get(index + 1))
            .cloned()
    };
    let seeds: u64 = flag("--seeds").map_or(50, |value| value.parse().expect("--seeds"));
    let from: u64 = flag("--from").map_or(1, |value| value.parse().expect("--from"));
    let threads: usize = flag("--threads").map_or(4, |value| value.parse().expect("--threads"));
    let families: Vec<&'static str> = match flag("--families") {
        Some(list) => FAMILIES
            .iter()
            .copied()
            .filter(|family| list.split(',').any(|name| name == *family))
            .collect(),
        None => FAMILIES.to_vec(),
    };
    let variants: Vec<_> = match flag("--variants") {
        Some(list) => campaign::variants()
            .into_iter()
            .chain(campaign::controls())
            .filter(|variant| list.split(',').any(|name| name == variant.client.name))
            .collect(),
        None => campaign::variants(),
    };
    if let Some(clients) = flag("--herd") {
        let clients: usize = clients.parse().expect("--herd");
        for (name, config) in [("link", inline_core::link::LinkConfig::default())] {
            for (code, down) in [(1001u16, 0u64), (1001, 5_000), (1012, 0)] {
                let herd = inline_netlab::herd::run(&config, clients, code, down, 80, 7);
                let peak_100ms = herd.arrivals.iter().copied().max().unwrap_or(0);
                let peak_s = herd
                    .arrivals
                    .chunks(10)
                    .map(|c| c.iter().sum::<u32>())
                    .max()
                    .unwrap_or(0);
                println!(
                    "{name:14} close {code} down {down:>5} ms: peak {peak_100ms:>5}/100ms {peak_s:>6}/s, refused {:>6}, half back {:>6} ms, all back {:>6} ms",
                    herd.refused, herd.half_back_ms, herd.all_back_ms
                );
            }
        }
        return;
    }
    if let Some(spec) = flag("--trace") {
        // family:variant:seed[:lines]
        let parts: Vec<&str> = spec.split(':').collect();
        let family = FAMILIES
            .iter()
            .copied()
            .find(|f| *f == parts[0])
            .expect("family");
        let variant = campaign::variants()
            .into_iter()
            .chain(campaign::controls())
            .find(|v| v.client.name == parts[1])
            .expect("variant");
        let seed: u64 = parts[2].parse().expect("seed");
        let lines: usize = parts.get(3).map_or(200, |n| n.parse().expect("lines"));
        let scenario = if args.iter().any(|arg| arg == "--short") {
            campaign::scenario_in(family, seed, 180_000, 6.0)
        } else {
            campaign::scenario(family, seed)
        };
        println!("faults: {:?}", scenario.faults);
        let world = inline_netlab::world::World::new(scenario, variant.client, variant.server);
        let (report, trace, state) = world.run_traced();
        let filter = flag("--grep");
        let shown: Vec<&String> = trace
            .iter()
            .filter(|line| filter.as_ref().is_none_or(|f| line.contains(f.as_str())))
            .collect();
        for line in shown.iter().skip(shown.len().saturating_sub(lines)) {
            println!("{line}");
        }
        println!("\nstate: {state}");
        println!(
            "report: converged {} {:?} outcomes {:?} hung {}",
            report.converged, report.divergence, report.outcomes, report.hung
        );
        return;
    }
    if let Some(directory) = flag("--record") {
        // One short, eventful run of every family on every variant.
        std::fs::create_dir_all(&directory).expect("a directory");
        for family in &families {
            for variant in &variants {
                for seed in from..from + seeds {
                    let scenario = campaign::scenario_in(family, seed, 180_000, 6.0);
                    let mut client = variant.client.clone();
                    client.record = true;
                    let world =
                        inline_netlab::world::World::new(scenario, client, variant.server.clone());
                    let (report, recordings) = world.run_recorded();
                    assert!(report.converged, "{family} {seed}: {:?}", report.divergence);
                    for (life, recording) in recordings.iter().enumerate() {
                        let name = format!("{}-{family}-{seed}-{life}.json", variant.client.name);
                        let path = std::path::Path::new(&directory).join(name);
                        std::fs::write(path, recording).expect("a written recording");
                    }
                }
            }
        }
        return;
    }
    println!(
        "netlab: {seeds} seeds from {from}, {} variants, {} families\n",
        variants.len(),
        families.len()
    );
    for family in families {
        let started = Instant::now();
        let rows = campaign::run(family, from..from + seeds, &variants, threads);
        print!("{}", campaign::table(family, &rows));
        for (name, summary) in &rows {
            if let Some((seed, why)) = &summary.divergence {
                println!("- {name}: first divergence seed {seed}: {why}");
            }
            println!("- {name}: not ok {:?}", summary.failures());
            if !summary.teardowns.is_empty() {
                println!("- {name}: teardowns {:?}", summary.teardowns);
            }
        }
        let events: u64 = rows.iter().map(|(_, s)| s.events).sum();
        let sim_h: f64 = rows.iter().map(|(_, s)| s.sim_ms as f64).sum::<f64>() / 3_600_000.0;
        println!(
            "\n_{family}: {events} events, {sim_h:.0} simulated hours in {:.1} s wall_",
            started.elapsed().as_secs_f64()
        );
    }
}
