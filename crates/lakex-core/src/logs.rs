use std::fs;

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct LogMatch {
    pub line: String,
    pub hit: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppLogView {
    pub matches: Vec<LogMatch>,
    pub file: String,
    pub truncated: bool,
    pub generated_at: String,
}

pub fn read_app_log(
    data_root: &std::path::Path,
    keyword: Option<&str>,
    max_lines: Option<usize>,
    context: Option<usize>,
) -> AppLogView {
    let file = data_root.join("logs").join("lakex-local-notes.log");
    let generated_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let Ok(content) = fs::read_to_string(&file) else {
        return AppLogView { matches: Vec::new(), file: file.to_string_lossy().to_string(), truncated: false, generated_at };
    };
    let lines: Vec<&str> = content.lines().collect();
    let limit = max_lines.unwrap_or(500).min(5000);
    let needle = keyword.unwrap_or("").trim().to_lowercase();
    let context = context.unwrap_or(0).min(20);
    let mut matches = Vec::new();
    if needle.is_empty() {
        let start = lines.len().saturating_sub(limit);
        for line in &lines[start..] {
            matches.push(LogMatch { line: (*line).to_string(), hit: false });
        }
    } else {
        for (index, line) in lines.iter().enumerate() {
            if !line.to_lowercase().contains(&needle) { continue; }
            let start = index.saturating_sub(context);
            let end = (index + context + 1).min(lines.len());
            for (offset, current) in lines[start..end].iter().enumerate() {
                matches.push(LogMatch { line: (*current).to_string(), hit: start + offset == index });
            }
            if matches.len() >= limit { break; }
        }
    }
    let truncated = matches.len() > limit;
    matches.truncate(limit);
    AppLogView { matches, file: file.to_string_lossy().to_string(), truncated, generated_at }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_keyword_with_context() {
        let temp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(temp.path().join("logs")).unwrap();
        std::fs::write(temp.path().join("logs/lakex-local-notes.log"), "one\ntwo boom\nthree\n").unwrap();
        let view = read_app_log(temp.path(), Some("boom"), Some(10), Some(1));
        assert!(view.matches.iter().any(|m| m.hit && m.line.contains("boom")));
        assert!(view.matches.iter().any(|m| m.line == "one"));
    }
}
