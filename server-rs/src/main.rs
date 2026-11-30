mod config;
mod http;
mod stats;

use config::AppConfig;
use http::{SharedState, serve};
use stats::StatsEngine;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn main() {
    let mut root = std::env::var("U_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("/var/www/u"));
    let mut listen = std::env::var("U_LISTEN").unwrap_or_else(|_| "127.0.0.1:19206".to_string());
    let mut once = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--root" => {
                if let Some(v) = args.next() {
                    root = PathBuf::from(v);
                }
            }
            "--listen" => {
                if let Some(v) = args.next() {
                    listen = v;
                }
            }
            "--once" => once = true,
            _ => {}
        }
    }

    let cfg = match AppConfig::load(&root) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[ERR] {e}");
            std::process::exit(1);
        }
    };

    let engine = StatsEngine::new(cfg.clone());
    if once {
        return;
    }

    let state = Arc::new(SharedState {
        cfg,
        stats: Mutex::new(engine),
    });

    eprintln!("[u-backend] listening on {listen}, root={}", root.display());
    if let Err(e) = serve(&listen, state) {
        eprintln!("[ERR] server failed: {e}");
        std::process::exit(1);
    }
}
