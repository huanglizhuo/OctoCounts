use std::{
    collections::BTreeMap,
    fs,
    time::{Duration, Instant},
};

use super::*;
use crate::analyzer::engine;

const FILES: &[(&str, &str)] = &[
    (
        "a/App.vue",
        "<template>\n  <p/>\n</template>\n<script lang=\"ts\">\n// c\nlet a\n</script>\n<style>\n.a {}\n</style>\n",
    ),
    (
        "a/index.html",
        "<html>\n<script>\nlet b\n</script>\n<style>\np {}\n</style>\n</html>\n",
    ),
    (
        "a-b/page.svelte",
        "<script>\n  let c\n</script>\n<p/>\n<style>\n.b {}\n</style>\n",
    ),
    (
        "a.d/guide.md",
        "# T\n\n```rust\n// r\nfn a() {}\n```\n\n```html\n<script>\nx()\n</script>\n```\n",
    ),
    (
        "a/b/lib.rs",
        "/// ```\n/// let d = 1;\n/// ```\nfn d() {}\n",
    ),
    ("z.py", "# c\n\nprint(1)\n"),
    ("copy/z.py", "# c\n\nprint(1)\n"),
    ("NOTICE-x", "words\n"),
];

fn count(files: &[(&str, &str)]) -> (TempDir, PathBuf, Languages) {
    let temp = TempDir::new().unwrap();
    let root = temp.path().join("repo");
    fs::create_dir(&root).unwrap();
    for (path, content) in files {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }
    let deadline = Instant::now() + Duration::from_secs(60);
    let languages = engine::count(temp.path(), &root, &[], deadline).unwrap();
    (temp, root, languages)
}

/// Everything the report and the tree are built from, paths made relative.
fn shape(root: &Path, languages: &Languages) -> serde_json::Value {
    let files = |reports: &[FileReport]| {
        reports
            .iter()
            .map(|r| {
                let path = r.name.strip_prefix(root).unwrap().to_path_buf();
                (path, serde_json::to_value(r.stats).unwrap())
            })
            .collect::<Vec<_>>()
    };
    let shape: BTreeMap<_, _> = languages
        .iter()
        .map(|(name, language)| {
            let children: BTreeMap<_, _> = language
                .children
                .iter()
                .map(|(child, reports)| (child, files(reports)))
                .collect();
            let own = (language.blanks, language.code, language.comments);
            (name, (own, files(&language.reports), children))
        })
        .collect();
    serde_json::to_value(shape).unwrap()
}

#[test]
fn counts_taken_apart_and_put_together_are_the_same() {
    let (_temp, root, languages) = count(FILES);
    assert!(languages.values().any(|l| !l.children.is_empty()));
    let oids = FILES
        .iter()
        .map(|(path, content)| (root.join(path), blob_oid(content.as_bytes())))
        .collect();
    let data = build(&root, &languages, &oids, &[], &HashSet::new()).unwrap();
    let snapshot = Snapshot::decode(&data).unwrap();
    let entry = |(path, content): &(&str, &str)| {
        let (path, oid) = (PathBuf::from(path), blob_oid(content.as_bytes()));
        let entry = snapshot.get(&path, &oid).unwrap().clone();
        (path, oid, entry)
    };

    // All of it from the snapshot, and every other file counted.
    for step in [1, 2] {
        let counted: Vec<_> = match step {
            1 => Vec::new(),
            _ => FILES.iter().copied().step_by(step).collect(),
        };
        let known: Vec<_> = FILES
            .iter()
            .filter(|file| !counted.contains(file))
            .map(entry)
            .collect();
        let (_other, other_root, mut merged) = count(&counted);
        merge(&other_root, &mut merged, &known, &HashSet::new());
        assert_eq!(shape(&other_root, &merged), shape(&root, &languages));
    }
}

#[test]
fn damaged_data_is_no_snapshot() {
    let encoded = Snapshot::default().encode().unwrap();
    assert!(Snapshot::decode(&encoded).is_some());
    for data in [&b""[..], b"not zlib", &encoded[..encoded.len() / 2]] {
        assert!(Snapshot::decode(data).is_none());
    }
    let mut huge = ZlibEncoder::new(Vec::new(), Compression::fast());
    huge.write_all(&vec![b' '; MAX_BYTES as usize]).unwrap();
    huge.write_all(b"{}").unwrap();
    assert!(Snapshot::decode(&huge.finish().unwrap()).is_none());
}
