//! The line counter: the `bokei` program (blood-tokei), run as a subprocess.
//!
//! `bokei --output json` prints tokei's JSON shape; the types below are the
//! part of it this service reads. The release is pinned by
//! `backend/install-bokei.sh`.

use std::{
    collections::{BTreeMap, HashSet},
    ffi::OsString,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{mpsc, LazyLock, OnceLock},
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context};
use serde::{de, Deserialize, Serialize};

/// Names the counter in analysis keys and in each report's `tokeiVersion`.
/// Bumping the release in `install-bokei.sh` means bumping this too, unless
/// the new one counts identically, as 0.2.0, which only adds `--pack`, does.
pub(crate) const ENGINE_VERSION: &str = "bokei-0.1.0";

/// How much of the counter's stderr is kept for the log.
const STDERR_LIMIT: u64 = 8 * 1024;

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub(super) struct Stats {
    pub blanks: usize,
    pub code: usize,
    pub comments: usize,
}

impl Stats {
    pub fn lines(&self) -> usize {
        self.blanks + self.code + self.comments
    }
}

#[derive(Clone, Deserialize)]
pub(super) struct FileReport {
    pub name: PathBuf,
    pub stats: Stats,
}

/// One language. The counts cover `reports` only; `children` are the blocks of
/// other languages embedded in those files.
#[derive(Clone, Default, Deserialize)]
pub(super) struct Language {
    pub blanks: usize,
    pub code: usize,
    pub comments: usize,
    pub reports: Vec<FileReport>,
    pub children: BTreeMap<String, Vec<FileReport>>,
}

/// Keyed by display name.
pub(super) type Languages = BTreeMap<String, Language>;

/// The top-level object, minus `Total`, which repeats every file report.
struct Output(Languages);

impl<'de> Deserialize<'de> for Output {
    fn deserialize<D: de::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> de::Visitor<'de> for Visitor {
            type Value = Output;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("the counter's language map")
            }

            fn visit_map<A: de::MapAccess<'de>>(self, mut map: A) -> Result<Output, A::Error> {
                let mut languages = Languages::new();
                let mut total = false;
                while let Some(name) = map.next_key::<String>()? {
                    if name == "Total" {
                        map.next_value::<de::IgnoredAny>()?;
                        total = true;
                    } else {
                        languages.insert(name, map.next_value()?);
                    }
                }
                // Every real run prints it, even over an empty directory.
                if !total {
                    return Err(de::Error::missing_field("Total"));
                }
                Ok(Output(languages))
            }
        }
        deserializer.deserialize_map(Visitor)
    }
}

fn program() -> OsString {
    std::env::var_os("BOKEI_BIN").unwrap_or_else(|| "bokei".into())
}

/// A `bokei` invocation that reads no settings. It loads `tokei.toml` and
/// `.tokeirc` from its working directory, `$HOME` and the config directory, so
/// it gets an empty environment, and `work_dir` must never be a directory the
/// repository under analysis can write into.
fn command(program: &OsString, work_dir: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .current_dir(work_dir)
        .stdin(Stdio::null());
    command
}

/// The releases that count as `ENGINE_VERSION`, and whether they take `--pack`.
const RELEASES: [(&str, bool); 2] = [("bokei 0.1.0 ", false), ("bokei 0.2.0 ", true)];

static PACKS: OnceLock<bool> = OnceLock::new();

/// Whether the installed counter takes `--pack`, as the first check found it.
pub(super) fn packs() -> bool {
    if let Some(packs) = PACKS.get() {
        return *packs;
    }
    // A failing check leaves it undecided, and counting fails on its own.
    check().is_ok() && PACKS.get() == Some(&true)
}

/// Fails unless the installed counter counts as `ENGINE_VERSION` names.
pub fn check() -> anyhow::Result<String> {
    let program = program();
    let output = command(&program, Path::new("/"))
        .arg("--version")
        .output()
        .with_context(|| format!("cannot run {program:?}; set BOKEI_BIN or install bokei"))?;
    let banner = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let release = RELEASES
        .iter()
        .find(|(prefix, _)| output.status.success() && banner.starts_with(prefix));
    let Some(&(_, packs)) = release else {
        return Err(anyhow!(
            "{program:?} is not {ENGINE_VERSION}: {} {banner:?}",
            output.status
        ));
    };
    PACKS.get_or_init(|| packs);
    Ok(banner)
}

/// Counts `root`, skipping `ignored_dirs`. The child is killed at `deadline`:
/// the async job timeout cannot stop the blocking thread waiting here.
pub(super) fn count(
    work_dir: &Path,
    root: &Path,
    ignored_dirs: &[String],
    deadline: Instant,
) -> anyhow::Result<Languages> {
    let mut command = command(&program(), work_dir);
    command.args(["--output", "json"]);
    for dir in ignored_dirs {
        // `=` so that a name starting with `-` is not read as an option. No
        // file name holds a NUL, and no argument can.
        if !dir.contains('\0') {
            command.arg(format!("--exclude={dir}"));
        }
    }
    command.arg(root);
    parse(&run(command, deadline)?)
}

/// Counts exactly the files the pack index lists, under the names it gives.
pub(super) fn count_pack(
    work_dir: &Path,
    index: &Path,
    deadline: Instant,
) -> anyhow::Result<Languages> {
    let mut command = command(&program(), work_dir);
    command.args(["--output", "json", "--pack"]).arg(index);
    parse(&run(command, deadline)?)
}

fn parse(json: &[u8]) -> anyhow::Result<Languages> {
    serde_json::from_slice::<Output>(json)
        .map(|output| output.0)
        .context("the line counter returned unreadable output")
}

fn run(mut command: Command, deadline: Instant) -> anyhow::Result<Vec<u8>> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("failed to start the line counter")?;
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let (send_out, receive_out) = mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = send_out.send(stdout.read_to_end(&mut bytes).map(|_| bytes));
    });
    let errors = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.by_ref().take(STDERR_LIMIT).read_to_end(&mut bytes);
        // Drain the rest, or a chatty child blocks on a full pipe.
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        String::from_utf8_lossy(&bytes).into_owned()
    });

    // Stdout reaching its end is the child finishing.
    let remaining = deadline.saturating_duration_since(Instant::now());
    let output = receive_out.recv_timeout(remaining.max(Duration::from_millis(1)));
    if output.is_err() {
        let _ = child.kill();
    }
    let status = child
        .wait()
        .context("failed to wait for the line counter")?;
    let errors = errors.join().unwrap_or_default();

    let Ok(output) = output else {
        tracing::error!(stderr = %errors, "line counter timed out and was killed");
        return Err(anyhow!("line counting timed out"));
    };
    if !status.success() {
        tracing::error!(%status, stderr = %errors, "line counter failed");
        return Err(anyhow!("the line counter failed ({status})"));
    }
    // Unreadable files are reported here while the run still succeeds.
    if !errors.is_empty() {
        tracing::warn!(stderr = %errors, "line counter reported problems");
    }
    output.context("failed to read the line counter's output")
}

/// The counter's own language table, for its file-name matching.
struct Names {
    files: HashSet<String>,
    suffixes: Vec<String>,
    extensions: HashSet<String>,
}

static NAMES: LazyLock<Names> = LazyLock::new(|| {
    #[derive(Deserialize)]
    struct Table {
        languages: BTreeMap<String, Entry>,
    }
    #[derive(Deserialize)]
    struct Entry {
        #[serde(default)]
        filenames: Vec<String>,
        #[serde(default)]
        path_suffixes: Vec<String>,
        #[serde(default)]
        extensions: Vec<String>,
    }
    // `data/languages.json` from the release `ENGINE_VERSION` names.
    let table: Table = serde_json::from_str(include_str!("../../assets/bokei-languages.json"))
        .expect("the vendored language table parses");
    let mut names = Names {
        files: HashSet::new(),
        suffixes: Vec::new(),
        extensions: HashSet::new(),
    };
    for entry in table.languages.into_values() {
        names.files.extend(entry.filenames);
        names.suffixes.extend(entry.path_suffixes);
        names.extensions.extend(entry.extensions);
    }
    names
});

/// Whether the counter gives this file name a language: file names first, then
/// suffixes, then the extension, all against the lowercased name. Only for
/// names with an extension; the others are told apart by their shebang line.
pub(super) fn knows_file_name(path: &Path) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    let name = name.to_string_lossy().to_lowercase();
    NAMES.files.contains(&name)
        || NAMES.suffixes.iter().any(|suffix| name.ends_with(suffix))
        || Path::new(&name)
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| NAMES.extensions.contains(extension))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_matches_the_pinned_release() {
        let pinned = include_str!("../../install-bokei.sh")
            .lines()
            .find_map(|line| line.strip_prefix("BOKEI_VERSION="))
            .expect("install-bokei.sh pins a release");
        for release in [ENGINE_VERSION.replace('-', " "), format!("bokei {pinned}")] {
            assert!(
                RELEASES
                    .iter()
                    .any(|(prefix, _)| *prefix == format!("{release} ")),
                "{release} is not one of the releases that count as {ENGINE_VERSION}",
            );
        }
        check().expect("tests run the pinned bokei; see BOKEI_BIN");
    }

    /// The vendored table against the binary, over every name it lists.
    #[test]
    fn language_table_matches_the_binary() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path().join("repo");
        let names: Vec<String> = NAMES
            .files
            .iter()
            .cloned()
            .chain(NAMES.suffixes.iter().map(|suffix| format!("a{suffix}")))
            .chain(NAMES.extensions.iter().map(|ext| format!("a.{ext}")))
            .chain(
                [
                    "X.RS",
                    "MAKEFILE",
                    "a.unknown",
                    "a.png",
                    "trailing.",
                    "a.lock",
                ]
                .map(String::from),
            )
            .collect();
        // One directory per name, so case variants and ignore-file names
        // cannot overwrite or affect each other.
        for (index, name) in names.iter().enumerate() {
            let parent = root.join(index.to_string());
            std::fs::create_dir_all(&parent).unwrap();
            std::fs::write(parent.join(name), "x\n").unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(60);
        // `--hidden` is not used by the service, so list only visible names.
        let counted: HashSet<PathBuf> = count(dir.path(), &root, &[], deadline)
            .unwrap()
            .into_values()
            .flat_map(|language| language.reports)
            .map(|report| report.name)
            .collect();
        for (index, name) in names.iter().enumerate() {
            if name.starts_with('.') {
                continue;
            }
            let path = root.join(index.to_string()).join(name);
            assert_eq!(knows_file_name(&path), counted.contains(&path), "{name}");
        }
    }

    #[test]
    fn repository_settings_files_change_nothing() {
        let dir = tempfile::TempDir::new().unwrap();
        let root = dir.path().join("repo");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("a.py"), "x = 1\n").unwrap();
        std::fs::write(root.join(".b.rs"), "fn b() {}\n").unwrap();
        for name in ["tokei.toml", ".tokeirc"] {
            std::fs::write(root.join(name), "types = [\"Rust\"]\nhidden = true\n").unwrap();
        }
        let deadline = Instant::now() + Duration::from_secs(60);
        let languages = count(dir.path(), &root, &[], deadline).unwrap();
        assert_eq!(languages["Python"].code, 1);
        assert!(!languages.contains_key("Rust"), "hidden file counted");
    }

    #[cfg(unix)]
    #[test]
    fn failures_are_errors_and_overruns_are_killed() {
        let sh = |script: &str| {
            let mut command = Command::new("sh");
            command.args(["-c", script]);
            command
        };
        let soon = || Instant::now() + Duration::from_secs(30);
        assert!(run(sh("exit 101"), soon()).is_err());
        assert!(run(sh("kill -9 $$"), soon()).is_err());
        assert!(run(Command::new("/no/such/bokei"), soon()).is_err());
        assert!(parse(&run(sh("echo oops"), soon()).unwrap()).is_err());
        assert!(parse(b"").is_err());
        assert!(parse(b"{}").is_err());
        assert!(parse(br#"{"Total":{}}"#).unwrap().is_empty());
        // More stderr than is kept must not stall the child.
        assert!(run(sh("head -c 300000 /dev/zero >&2"), soon()).is_ok());

        let started = Instant::now();
        let error = run(sh("exec sleep 30"), started + Duration::from_millis(100));
        assert!(error.unwrap_err().to_string().contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
