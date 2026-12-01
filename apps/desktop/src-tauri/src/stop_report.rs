//! What the server stops on its way out. On shutdown `tide-server` stops the dev servers Tide
//! started and prints one `[tide-stop] {json}` line per change on stderr (`state`: `stopping`,
//! then `stopped` or `survived`). The shell keeps the entries of the current server process,
//! merged by `id`, and pushes the whole list to the splash, which lists them while it closes.

use serde_json::Value;

pub const PREFIX: &str = "[tide-stop] ";

/// The entry carried by a `[tide-stop]` line: a JSON object with a string `id`. Anything
/// else (another line, bad JSON, an array, no id) is `None` and dropped.
pub fn parse_line(line: &str) -> Option<Value> {
    let raw = line.strip_prefix(PREFIX)?;
    let value: Value = serde_json::from_str(raw.trim()).ok()?;
    value.as_object()?.get("id")?.as_str()?;
    Some(value)
}

/// A later line for the same `id` replaces the earlier one in place, so the list keeps the
/// order in which entries first appeared.
pub fn merge(list: &mut Vec<Value>, entry: Value) {
    let id = entry.get("id").cloned();
    match list.iter_mut().find(|e| e.get("id") == id.as_ref()) {
        Some(slot) => *slot = entry,
        None => list.push(entry),
    }
}

/// The script that hands the list to the splash. The argument is serialized JSON, never raw
/// server text; on any other page (`__tideStopping` undefined) it does nothing.
pub fn push_script(list: &[Value]) -> String {
    let json = serde_json::to_string(list).unwrap_or_else(|_| "[]".into());
    format!("window.__tideStopping && window.__tideStopping({json})")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_only_tide_stop_objects_with_an_id() {
        let line = r#"[tide-stop] {"id":"run:p1:api","name":"API","ports":[8000],"pid":12,"state":"stopping"}"#;
        assert_eq!(parse_line(line).unwrap()["name"], "API");
        assert_eq!(parse_line(&format!("{line}\r")).unwrap()["state"], "stopping");
        assert!(parse_line(r#"[tide-boot] {"id":"x"}"#).is_none());
        assert!(parse_line("[tide-stop] not json").is_none());
        assert!(parse_line(r#"[tide-stop] ["id"]"#).is_none());
        assert!(parse_line(r#"[tide-stop] "text""#).is_none());
        assert!(parse_line(r#"[tide-stop] {"name":"no id"}"#).is_none());
        assert!(parse_line(r#"[tide-stop] {"id":7}"#).is_none());
        assert!(parse_line(r#"[tide-stop]{"id":"a"}"#).is_none());
    }

    #[test]
    fn merges_by_id_keeping_first_appearance_order() {
        let mut list = Vec::new();
        merge(&mut list, json!({"id": "a", "state": "stopping"}));
        merge(&mut list, json!({"id": "b", "state": "stopping"}));
        merge(&mut list, json!({"id": "a", "state": "stopped"}));
        merge(&mut list, json!({"id": "b", "state": "survived"}));
        assert_eq!(list, vec![json!({"id": "a", "state": "stopped"}), json!({"id": "b", "state": "survived"})]);
    }

    #[test]
    fn push_script_serializes_the_list() {
        let list = vec![json!({"id": "a", "name": "x\"); alert(1); (\""})];
        let script = push_script(&list);
        assert!(script.starts_with("window.__tideStopping && window.__tideStopping([{"));
        assert!(script.contains(r#"x\"); alert(1); (\""#));
        assert_eq!(push_script(&[]), "window.__tideStopping && window.__tideStopping([])");
    }
}
