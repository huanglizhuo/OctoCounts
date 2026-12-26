use std::{
    collections::{BTreeMap, HashMap},
    path::{Component, Path},
};

use super::engine::Languages;
use crate::models::{DirectoryLanguageStat, DirectoryNode, DirectoryTree, LanguageStats};

pub const TREE_MAX_DEPTH: usize = 4;
pub const TREE_MAX_CHILDREN: usize = 20;
pub const TREE_MAX_NODES: usize = 300;
const TOP_LANGUAGES_PER_DIR: usize = 3;

#[derive(Default)]
struct DirAccumulator {
    total: LanguageStats,
    languages: HashMap<String, DirectoryLanguageStat>,
    direct_files: LanguageStats,
    direct_languages: HashMap<String, DirectoryLanguageStat>,
    children: BTreeMap<String, DirAccumulator>,
}

impl DirAccumulator {
    fn add_file(
        &mut self,
        segments: &[String],
        depth: usize,
        max_depth: usize,
        language_name: &str,
        stats: &LanguageStats,
    ) {
        add_stats(&mut self.total, stats);
        add_language(&mut self.languages, language_name, stats);

        if segments.is_empty() || depth >= max_depth {
            add_stats(&mut self.direct_files, stats);
            add_language(&mut self.direct_languages, language_name, stats);
            return;
        }

        let child = self.children.entry(segments[0].clone()).or_default();
        child.add_file(&segments[1..], depth + 1, max_depth, language_name, stats);
    }

    fn into_node(
        self,
        path: String,
        name: String,
        max_children: usize,
        truncated: &mut bool,
    ) -> DirectoryNode {
        let has_subdirs = !self.children.is_empty();
        let mut child_nodes: Vec<DirectoryNode> = self
            .children
            .into_iter()
            .map(|(segment, child)| {
                let child_path = if path.is_empty() {
                    segment.clone()
                } else {
                    format!("{path}/{segment}")
                };
                child.into_node(child_path, segment, max_children, truncated)
            })
            .collect();

        // When a directory has both subdirectories and direct files, emit a
        // synthetic "(files)" bucket so treemap child areas sum cleanly to the
        // parent's total without double-counting or leaving gaps.
        if has_subdirs && self.direct_files.files > 0 {
            let direct_langs = top_languages(&self.direct_languages);
            let primary = direct_langs.first().map(|lang| lang.name.clone());
            child_nodes.push(DirectoryNode {
                path: path.clone(),
                name: "(files)".to_string(),
                stats: self.direct_files,
                primary_language: primary,
                languages: direct_langs,
                is_other: true,
                children: Vec::new(),
            });
        }

        child_nodes.sort_by(|a, b| {
            b.stats
                .code
                .cmp(&a.stats.code)
                .then_with(|| b.stats.lines.cmp(&a.stats.lines))
                .then_with(|| a.name.cmp(&b.name))
        });

        if child_nodes.len() > max_children {
            *truncated = true;
            let keep = max_children.saturating_sub(1);
            let overflow = child_nodes.split_off(keep);
            if let Some(other) = merge_other_nodes(&path, overflow) {
                child_nodes.push(other);
            }
        }

        let langs = top_languages(&self.languages);
        let primary_language = langs.first().map(|lang| lang.name.clone());

        DirectoryNode {
            path,
            name,
            stats: self.total,
            primary_language,
            languages: langs,
            is_other: false,
            children: child_nodes,
        }
    }
}

pub fn build_directory_tree(
    report_id: &str,
    repo_name: &str,
    extract_root: &Path,
    languages: &Languages,
    ignored_languages: &[String],
) -> DirectoryTree {
    build_directory_tree_with_limits(
        report_id,
        repo_name,
        extract_root,
        languages,
        ignored_languages,
        TREE_MAX_DEPTH,
        TREE_MAX_CHILDREN,
        TREE_MAX_NODES,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn build_directory_tree_with_limits(
    report_id: &str,
    repo_name: &str,
    extract_root: &Path,
    languages: &Languages,
    ignored_languages: &[String],
    max_depth: usize,
    max_children: usize,
    max_nodes: usize,
) -> DirectoryTree {
    let mut root_acc = DirAccumulator::default();
    let mut truncated = false;

    for (language_name, language) in languages {
        if ignored_languages
            .iter()
            .any(|ignored| ignored == &language_name.to_lowercase())
        {
            continue;
        }
        for report in &language.reports {
            let rel = report
                .name
                .strip_prefix(extract_root)
                .unwrap_or(report.name.as_path());
            let mut segments: Vec<String> = rel
                .parent()
                .map(|parent| {
                    parent
                        .components()
                        .filter_map(|component| match component {
                            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
                            _ => None,
                        })
                        .collect()
                })
                .unwrap_or_default();
            if segments.len() > max_depth {
                truncated = true;
                segments.truncate(max_depth);
            }
            let stats = LanguageStats {
                files: 1,
                lines: report.stats.lines(),
                code: report.stats.code,
                comments: report.stats.comments,
                blanks: report.stats.blanks,
            };
            root_acc.add_file(&segments, 0, max_depth, language_name, &stats);
        }
    }

    let mut root = root_acc.into_node(
        String::new(),
        repo_name.to_string(),
        max_children,
        &mut truncated,
    );

    if count_nodes(&root) > max_nodes {
        truncated = true;
        prune_to_budget(&mut root, max_nodes);
    }

    let total_dirs = count_nodes(&root);
    DirectoryTree {
        report_id: report_id.to_string(),
        max_depth,
        max_children_per_dir: max_children,
        total_dirs,
        truncated,
        root,
    }
}

fn add_stats(target: &mut LanguageStats, delta: &LanguageStats) {
    target.files += delta.files;
    target.lines += delta.lines;
    target.code += delta.code;
    target.comments += delta.comments;
    target.blanks += delta.blanks;
}

fn add_language(
    map: &mut HashMap<String, DirectoryLanguageStat>,
    language_name: &str,
    delta: &LanguageStats,
) {
    let entry = map
        .entry(language_name.to_string())
        .or_insert_with(|| DirectoryLanguageStat {
            name: language_name.to_string(),
            code: 0,
            lines: 0,
            files: 0,
        });
    entry.code += delta.code;
    entry.lines += delta.lines;
    entry.files += delta.files;
}

fn top_languages(map: &HashMap<String, DirectoryLanguageStat>) -> Vec<DirectoryLanguageStat> {
    let mut langs: Vec<DirectoryLanguageStat> = map.values().cloned().collect();
    langs.sort_by(|a, b| {
        b.code
            .cmp(&a.code)
            .then_with(|| b.lines.cmp(&a.lines))
            .then_with(|| a.name.cmp(&b.name))
    });
    langs.truncate(TOP_LANGUAGES_PER_DIR);
    langs
}

fn merge_other_nodes(parent_path: &str, nodes: Vec<DirectoryNode>) -> Option<DirectoryNode> {
    if nodes.is_empty() {
        return None;
    }
    let mut stats = LanguageStats::default();
    let mut langs: HashMap<String, DirectoryLanguageStat> = HashMap::new();
    for node in nodes {
        add_stats(&mut stats, &node.stats);
        for lang in node.languages {
            let entry = langs
                .entry(lang.name.clone())
                .or_insert_with(|| DirectoryLanguageStat {
                    name: lang.name,
                    code: 0,
                    lines: 0,
                    files: 0,
                });
            entry.code += lang.code;
            entry.lines += lang.lines;
            entry.files += lang.files;
        }
    }
    let top = top_languages(&langs);
    let primary_language = top.first().map(|lang| lang.name.clone());
    let path = if parent_path.is_empty() {
        "(other)".to_string()
    } else {
        format!("{parent_path}/(other)")
    };
    Some(DirectoryNode {
        path,
        name: "(other)".to_string(),
        stats,
        primary_language,
        languages: top,
        is_other: true,
        children: Vec::new(),
    })
}

fn count_nodes(node: &DirectoryNode) -> usize {
    1 + node.children.iter().map(count_nodes).sum::<usize>()
}

/// Drops children from the deepest levels first until the total node count fits
/// within `budget`. Parent totals stay exact because they were aggregated from
/// all descendant files before pruning.
fn prune_to_budget(root: &mut DirectoryNode, budget: usize) {
    let mut target_depth = max_node_depth(root);
    while count_nodes(root) > budget && target_depth > 1 {
        clear_children_at_depth(root, 0, target_depth - 1);
        target_depth -= 1;
    }
}

fn max_node_depth(node: &DirectoryNode) -> usize {
    if node.children.is_empty() {
        return 0;
    }
    1 + node.children.iter().map(max_node_depth).max().unwrap_or(0)
}

fn clear_children_at_depth(node: &mut DirectoryNode, current_depth: usize, clear_at: usize) {
    if current_depth == clear_at {
        node.children.clear();
        return;
    }
    for child in &mut node.children {
        clear_children_at_depth(child, current_depth + 1, clear_at);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scan_temp_dir(files: &[(&str, &str)]) -> (tempfile::TempDir, Languages) {
        let dir = tempfile::TempDir::new().unwrap();
        for (rel, content) in files {
            let full = dir.path().join(rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(full, content).unwrap();
        }
        let work = tempfile::TempDir::new().unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        let languages =
            super::super::engine::count(work.path(), dir.path(), &[], deadline).unwrap();
        (dir, languages)
    }

    #[test]
    fn builds_hierarchical_tree_with_direct_files_bucket() {
        let (dir, languages) = scan_temp_dir(&[
            ("main.rs", "fn main() {\n    println!(\"hi\");\n}\n"),
            (
                "src/lib.rs",
                "pub fn a() -> i32 { 1 }\npub fn b() -> i32 { 2 }\n",
            ),
            (
                "src/ui/app.ts",
                "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n",
            ),
        ]);

        let tree = build_directory_tree("rep-1", "demo", dir.path(), &languages, &[]);
        assert_eq!(tree.report_id, "rep-1");
        assert_eq!(tree.root.name, "demo");
        assert_eq!(tree.root.stats.files, 3);
        assert_eq!(tree.root.stats.code, 8);
        assert!(!tree.truncated);

        // Root has `src` plus synthetic `(files)` for `main.rs`, summing to root code.
        assert_eq!(tree.root.children.len(), 2);
        let child_code_sum: usize = tree.root.children.iter().map(|c| c.stats.code).sum();
        assert_eq!(child_code_sum, tree.root.stats.code);

        let src = tree.root.children.iter().find(|c| c.name == "src").unwrap();
        assert_eq!(src.path, "src");
        assert_eq!(src.stats.code, 5);
        assert_eq!(src.primary_language.as_deref(), Some("TypeScript"));
        assert_eq!(src.children.len(), 2); // `ui` and `(files)`
    }

    #[test]
    fn rolls_up_overflow_siblings_into_other_node() {
        let files: Vec<(String, &'static str)> = (0..6)
            .map(|i| (format!("pkg_{i}/index.rs"), "pub fn f() -> i32 { 1 }\n"))
            .collect();
        let pairs: Vec<(&str, &str)> = files.iter().map(|(p, c)| (p.as_str(), *c)).collect();
        let (dir, languages) = scan_temp_dir(&pairs);

        let tree = build_directory_tree_with_limits(
            "rep-2",
            "mono",
            dir.path(),
            &languages,
            &[],
            4,
            3,
            300,
        );
        assert!(tree.truncated);
        assert_eq!(tree.root.children.len(), 3);
        let other = tree.root.children.last().unwrap();
        assert!(other.is_other);
        assert_eq!(other.name, "(other)");
        assert_eq!(other.stats.files, 4);
        assert_eq!(other.stats.code, 4);
    }

    #[test]
    fn respects_ignored_languages() {
        let (dir, languages) = scan_temp_dir(&[
            ("src/lib.rs", "pub fn a() {}\n"),
            ("README.md", "# Title\n\nhello\n"),
        ]);

        let tree = build_directory_tree(
            "rep-3",
            "demo",
            dir.path(),
            &languages,
            &["markdown".to_string()],
        );
        assert_eq!(tree.root.stats.files, 1);
        assert_eq!(tree.root.primary_language.as_deref(), Some("Rust"));
    }
}
