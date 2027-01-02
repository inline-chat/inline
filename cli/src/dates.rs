//! Relative time parsing for CLI date flags.
//!
//! Supports human-friendly expressions like "2h ago", "yesterday", "monday".

use chrono::{DateTime, Datelike, Duration, NaiveDate, TimeZone, Utc, Weekday};
use regex::Regex;
use std::sync::LazyLock;

const SECONDS_PER_DAY: i64 = 24 * 60 * 60;

/// Matches: "2h", "2h ago", "30m ago", "1d ago", "2w ago", "1mo ago"
static RELATIVE_AGO_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d+)(mo|w|d|h|m)(\s*ago)?$").expect("valid ago regex"));

/// Parse human-friendly time expressions into Unix timestamps.
///
/// These filter messages that already exist, so an expression that could point
/// either way means the past: "2h" is two hours ago and "monday" the latest one.
///
/// # Supported formats
/// - Relative: "2h", "2h ago", "1d ago", "2w ago", "1mo ago"
/// - Named: "yesterday", "today", "tomorrow"
/// - Weekdays: "monday", "last monday", "next friday", "this tuesday"
/// - Date: "2024-01-15" (YYYY-MM-DD)
/// - RFC3339: "2024-01-15T10:00:00Z"
///
/// # Arguments
/// * `input` - The time expression to parse
/// * `now` - Reference time (usually current time in UTC)
///
/// # Returns
/// Unix timestamp (seconds since epoch) or error message
pub fn parse_relative_time(input: &str, now: DateTime<Utc>) -> Result<i64, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("empty time expression".to_string());
    }

    if let Some(day) = parse_day(raw, now) {
        return Ok(day.timestamp());
    }

    // Relative: "2h", "2h ago"
    if let Some(caps) = RELATIVE_AGO_RE.captures(&raw.to_lowercase()) {
        let value: i64 = caps[1]
            .parse()
            .map_err(|_| format!("invalid number in {raw:?}"))?;
        if value < 1 {
            return Err(format!("invalid relative time {raw:?}"));
        }
        return time_ago(now, value, &caps[2]).ok_or_else(|| format!("{raw:?} is out of range"));
    }

    // RFC3339
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return Ok(dt.timestamp());
    }

    Err(format!("invalid time expression {raw:?}"))
}

/// Parse the end of a time range. A day counts to its last second, so
/// "yesterday" to "yesterday" is all of yesterday. Other times are exact.
pub fn parse_until_time(input: &str, now: DateTime<Utc>) -> Result<i64, String> {
    match parse_day(input.trim(), now) {
        Some(day) => Ok(day.timestamp() + SECONDS_PER_DAY - 1),
        None => parse_relative_time(input, now),
    }
}

/// The start of a day given by name, weekday or date.
fn parse_day(raw: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let lower = raw.to_lowercase();
    match lower.as_str() {
        "yesterday" => return Some(start_of_day(now - Duration::days(1))),
        "today" => return Some(start_of_day(now)),
        "tomorrow" => return Some(start_of_day(now + Duration::days(1))),
        _ => {}
    }
    parse_weekday(&lower, now).or_else(|| {
        let date = NaiveDate::parse_from_str(raw, "%Y-%m-%d").ok()?;
        Some(Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0)?))
    })
}

fn start_of_day(dt: DateTime<Utc>) -> DateTime<Utc> {
    dt.date_naive()
        .and_hms_opt(0, 0, 0)
        .map(|naive| Utc.from_utc_datetime(&naive))
        .unwrap_or(dt)
}

fn parse_weekday(input: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let mut s = input.trim();
    if s.is_empty() {
        return None;
    }

    #[derive(PartialEq)]
    enum Which {
        /// The latest one, today included.
        Latest,
        Last,
        This,
        Next,
    }
    let which = if let Some(rest) = s.strip_prefix("next ") {
        s = rest.trim();
        Which::Next
    } else if let Some(rest) = s.strip_prefix("this ") {
        s = rest.trim();
        Which::This
    } else if let Some(rest) = s.strip_prefix("last ") {
        s = rest.trim();
        Which::Last
    } else {
        Which::Latest
    };

    let target_weekday = match s {
        "sun" | "sunday" => Weekday::Sun,
        "mon" | "monday" => Weekday::Mon,
        "tue" | "tues" | "tuesday" => Weekday::Tue,
        "wed" | "weds" | "wednesday" => Weekday::Wed,
        "thu" | "thur" | "thurs" | "thursday" => Weekday::Thu,
        "fri" | "friday" => Weekday::Fri,
        "sat" | "saturday" => Weekday::Sat,
        _ => return None,
    };

    let base = start_of_day(now);
    let current_weekday = base.weekday();

    let mut delta = (target_weekday.num_days_from_sunday() as i64)
        - (current_weekday.num_days_from_sunday() as i64);
    match which {
        Which::Latest if delta > 0 => delta -= 7,
        Which::Last if delta >= 0 => delta -= 7,
        Which::This if delta < 0 => delta += 7,
        Which::Next if delta <= 0 => delta += 7,
        _ => {}
    }

    Some(base + Duration::days(delta))
}

/// `value` units before `now`, or nothing when that is out of range.
fn time_ago(now: DateTime<Utc>, value: i64, unit: &str) -> Option<i64> {
    let duration = match unit {
        // Approximate months as 30 days
        "mo" => Duration::try_days(value.checked_mul(30)?),
        "w" => Duration::try_weeks(value),
        "d" => Duration::try_days(value),
        "h" => Duration::try_hours(value),
        _ => Duration::try_minutes(value),
    }?;
    Some(now.checked_sub_signed(duration)?.timestamp())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn test_now() -> DateTime<Utc> {
        // Wednesday, January 28, 2026, 15:04:05 UTC
        Utc.with_ymd_and_hms(2026, 1, 28, 15, 4, 5)
            .single()
            .expect("valid datetime")
    }

    fn utc_ts(year: i32, month: u32, day: u32, hour: u32, minute: u32, second: u32) -> i64 {
        Utc.with_ymd_and_hms(year, month, day, hour, minute, second)
            .single()
            .expect("valid datetime")
            .timestamp()
    }

    #[test]
    fn test_named_expressions() {
        let now = test_now();

        // yesterday = 2026-01-27 00:00:00 UTC
        let yesterday = parse_relative_time("yesterday", now).expect("yesterday");
        assert_eq!(yesterday, utc_ts(2026, 1, 27, 0, 0, 0));

        // today = 2026-01-28 00:00:00 UTC
        let today = parse_relative_time("today", now).expect("today");
        assert_eq!(today, utc_ts(2026, 1, 28, 0, 0, 0));

        // tomorrow = 2026-01-29 00:00:00 UTC
        let tomorrow = parse_relative_time("tomorrow", now).expect("tomorrow");
        assert_eq!(tomorrow, utc_ts(2026, 1, 29, 0, 0, 0));
    }

    #[test]
    fn test_relative_past() {
        let now = test_now();

        let two_hours_ago = parse_relative_time("2h ago", now).expect("2h ago");
        assert_eq!(two_hours_ago, (now - Duration::hours(2)).timestamp());

        let one_day_ago = parse_relative_time("1d ago", now).expect("1d ago");
        assert_eq!(one_day_ago, (now - Duration::days(1)).timestamp());

        let two_weeks_ago = parse_relative_time("2w ago", now).expect("2w ago");
        assert_eq!(two_weeks_ago, (now - Duration::weeks(2)).timestamp());
    }

    #[test]
    fn a_bare_duration_is_in_the_past() {
        let now = test_now();
        for (bare, ago) in [("30m", "30m ago"), ("2h", "2h ago"), ("1mo", "1mo ago")] {
            assert_eq!(
                parse_relative_time(bare, now).unwrap(),
                parse_relative_time(ago, now).unwrap()
            );
        }
        assert_eq!(
            parse_relative_time("2h", now).unwrap(),
            (now - Duration::hours(2)).timestamp()
        );
        assert!(parse_relative_time("9000000000000000000w", now).is_err());
    }

    #[test]
    fn test_weekday() {
        let now = test_now(); // Wednesday

        for (input, year, month, day) in [
            ("monday", 2026, 1, 26),
            ("friday", 2026, 1, 23),
            ("wednesday", 2026, 1, 28),
            ("last wednesday", 2026, 1, 21),
            ("last monday", 2026, 1, 26),
            ("this wednesday", 2026, 1, 28),
            ("next wednesday", 2026, 2, 4),
            ("next friday", 2026, 1, 30),
        ] {
            assert_eq!(
                parse_relative_time(input, now).expect(input),
                utc_ts(year, month, day, 0, 0, 0),
                "{input}"
            );
        }
    }

    #[test]
    fn test_date_formats() {
        let now = test_now();

        // YYYY-MM-DD
        let date = parse_relative_time("2026-01-27", now).expect("date");
        assert_eq!(date, utc_ts(2026, 1, 27, 0, 0, 0));

        // RFC3339
        let rfc = parse_relative_time("2026-01-27T10:00:00Z", now).expect("rfc3339");
        assert_eq!(rfc, utc_ts(2026, 1, 27, 10, 0, 0));
    }

    #[test]
    fn a_range_includes_the_whole_of_its_last_day() {
        let now = test_now(); // Wednesday
        for (input, month, day) in [
            ("yesterday", 1, 27),
            ("today", 1, 28),
            ("tomorrow", 1, 29),
            ("Monday", 1, 26),
            ("last friday", 1, 23),
            (" 2026-01-20 ", 1, 20),
        ] {
            assert_eq!(
                parse_until_time(input, now).expect(input),
                utc_ts(2026, month, day, 23, 59, 59),
                "{input}"
            );
        }
        for exact in ["2h", "1d ago", "2026-01-27T10:00:00Z"] {
            assert_eq!(
                parse_until_time(exact, now),
                parse_relative_time(exact, now),
                "{exact}"
            );
        }
        assert!(parse_until_time("not-a-date", now).is_err());
        assert!(parse_until_time("", now).is_err());
    }

    #[test]
    fn test_invalid_input() {
        let now = test_now();
        assert!(parse_relative_time("not-a-date", now).is_err());
        assert!(parse_relative_time("", now).is_err());
        assert!(parse_relative_time("0h ago", now).is_err());
    }

    #[test]
    fn test_case_insensitive() {
        let now = test_now();
        assert!(parse_relative_time("YESTERDAY", now).is_ok());
        assert!(parse_relative_time("Yesterday", now).is_ok());
        assert!(parse_relative_time("2H AGO", now).is_ok());
    }
}
