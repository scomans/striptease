//! Nexus rate limits.
//!
//! Nexus allows a number of requests per day; once they are used up, a smaller hourly
//! allowance applies. Every answer reports both in `X-RL-*` headers. We remember the
//! latest values and refuse to send a request when both allowances are down to the
//! reserve, so a background job (update check) never locks the user out of a manual
//! request. A `429` blocks requests until the reported reset. In addition, at most
//! [`MAX_PARALLEL`] requests run at the same time.

use std::sync::{Condvar, Mutex};

use serde::Serialize;

use crate::{NexusError, Result, now};

/// Requests kept back for actions the user starts by hand.
pub const RESERVE: i64 = 20;
/// Concurrent API requests.
pub const MAX_PARALLEL: usize = 4;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RateSnapshot {
    pub daily_limit: Option<i64>,
    pub daily_remaining: Option<i64>,
    /// As Nexus sends it (a date string).
    pub daily_reset: Option<String>,
    pub hourly_limit: Option<i64>,
    pub hourly_remaining: Option<i64>,
    pub hourly_reset: Option<String>,
    /// Requests sent since the app started.
    pub requests: u64,
    /// Blocked by a `429` until this time (seconds since 1970).
    pub blocked_until: Option<i64>,
}

impl RateSnapshot {
    /// Requests left before the reserve (both allowances count; unknown = plenty).
    pub fn available(&self) -> i64 {
        let d = self.daily_remaining.unwrap_or(i64::MAX / 2);
        let h = self.hourly_remaining.unwrap_or(i64::MAX / 2);
        d.max(h) - RESERVE
    }
}

#[derive(Default)]
struct State {
    snap: RateSnapshot,
    running: usize,
}

/// Shared by all clients of one key.
#[derive(Default)]
pub struct RateLimiter {
    state: Mutex<State>,
    free: Condvar,
}

/// Held while a request runs.
pub struct Permit<'a> {
    limiter: &'a RateLimiter,
}

impl Drop for Permit<'_> {
    fn drop(&mut self) {
        if let Ok(mut s) = self.limiter.state.lock() {
            s.running = s.running.saturating_sub(1);
        }
        self.limiter.free.notify_one();
    }
}

impl RateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self) -> RateSnapshot {
        self.state
            .lock()
            .map(|s| s.snap.clone())
            .unwrap_or_default()
    }

    /// Waits for a free slot. `manual` requests may use the reserve.
    pub fn acquire(&self, manual: bool) -> Result<Permit<'_>> {
        let mut s = self
            .state
            .lock()
            .map_err(|_| NexusError::Invalid("rate limiter poisoned".into()))?;
        if let Some(until) = s.snap.blocked_until {
            if now() < until {
                return Err(NexusError::RateLimited(reset_text(&s.snap)));
            }
            s.snap.blocked_until = None;
        }
        let floor = if manual { 0 } else { RESERVE };
        let d = s.snap.daily_remaining.unwrap_or(i64::MAX);
        let h = s.snap.hourly_remaining.unwrap_or(i64::MAX);
        if d <= floor && h <= floor {
            return Err(NexusError::RateLimited(reset_text(&s.snap)));
        }
        while s.running >= MAX_PARALLEL {
            s = self
                .free
                .wait(s)
                .map_err(|_| NexusError::Invalid("rate limiter poisoned".into()))?;
        }
        s.running += 1;
        s.snap.requests += 1;
        Ok(Permit { limiter: self })
    }

    /// Takes the limits from an answer's headers (`name` lowercase).
    pub fn update(&self, header: impl Fn(&str) -> Option<String>) {
        let Ok(mut s) = self.state.lock() else {
            return;
        };
        let num = |n: &str| header(n).and_then(|v| v.trim().parse::<i64>().ok());
        if let Some(v) = num("x-rl-daily-limit") {
            s.snap.daily_limit = Some(v);
        }
        if let Some(v) = num("x-rl-daily-remaining") {
            s.snap.daily_remaining = Some(v);
        }
        if let Some(v) = header("x-rl-daily-reset") {
            s.snap.daily_reset = Some(v);
        }
        if let Some(v) = num("x-rl-hourly-limit") {
            s.snap.hourly_limit = Some(v);
        }
        if let Some(v) = num("x-rl-hourly-remaining") {
            s.snap.hourly_remaining = Some(v);
        }
        if let Some(v) = header("x-rl-hourly-reset") {
            s.snap.hourly_reset = Some(v);
        }
    }

    /// After a `429`: no requests for the next `secs` seconds (Retry-After, else an hour
    /// at most).
    pub fn block(&self, secs: i64) {
        if let Ok(mut s) = self.state.lock() {
            s.snap.blocked_until = Some(now() + secs.clamp(1, 3600));
            s.snap.hourly_remaining = Some(0);
        }
    }
}

fn reset_text(s: &RateSnapshot) -> String {
    s.hourly_reset
        .clone()
        .or_else(|| s.daily_reset.clone())
        .unwrap_or_else(|| "the next hour".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(daily: i64, hourly: i64) -> impl Fn(&str) -> Option<String> {
        move |n| match n {
            "x-rl-daily-limit" => Some("20000".into()),
            "x-rl-daily-remaining" => Some(daily.to_string()),
            "x-rl-hourly-limit" => Some("500".into()),
            "x-rl-hourly-remaining" => Some(hourly.to_string()),
            "x-rl-hourly-reset" => Some("2026-12-06T13:00:00+00:00".into()),
            _ => None,
        }
    }

    #[test]
    fn keeps_a_reserve_for_manual_requests() {
        let r = RateLimiter::new();
        assert!(r.acquire(false).is_ok());
        r.update(headers(0, RESERVE));
        assert!(matches!(r.acquire(false), Err(NexusError::RateLimited(_))));
        assert!(r.acquire(true).is_ok());
        r.update(headers(0, 0));
        assert!(r.acquire(true).is_err());
        // The daily allowance alone keeps requests going.
        r.update(headers(5000, 0));
        assert!(r.acquire(false).is_ok());
        assert_eq!(r.snapshot().available(), 5000 - RESERVE);
    }

    #[test]
    fn blocks_after_429() {
        let r = RateLimiter::new();
        r.block(60);
        let e = r.acquire(true).err().unwrap();
        assert!(e.to_string().contains("rate limit"));
    }
}
