use std::{
    collections::HashSet,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{ChildStdout, Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context};

use crate::models::{AnalysisOptions, AttributeStatus, RepositoryAttributes};

const MAX_ATTRIBUTE_BYTES: u64 = 8 * 1024 * 1024;
/// The longest field `check-attr` can legitimately print is a path (4 KiB) or a
/// value (Git drops attribute lines over 2 KiB). With six fields per path and
/// nothing retained, this bounds the whole response.
const MAX_FIELD_BYTES: u64 = 64 * 1024;

#[derive(Debug)]
pub struct AttributeFilterResult {
    pub attributes: RepositoryAttributes,
    pub excluded_paths: HashSet<PathBuf>,
}

/// Removes the excluded files. `unwritten` are files of the repository, by
/// relative path, that count as present without being on disk.
pub fn filter(
    root: &Path,
    options: &AnalysisOptions,
    unwritten: &[PathBuf],
) -> anyhow::Result<AttributeFilterResult> {
    let collected = collect_exclusions(root, options, &[], unwritten)?;
    let unwritten: HashSet<&PathBuf> = unwritten.iter().collect();
    for path in &collected.excluded_paths {
        if !unwritten.contains(path) {
            fs::remove_file(root.join(path))
                .context("failed to exclude a repository-declared file")?;
        }
    }
    Ok(collected)
}

/// Evaluates `.gitattributes` rules (`linguist-generated` and `linguist-vendored`)
/// without deleting any files from disk. Any directory whose name appears in
/// `skip_dirs` is ignored during the walk so the result matches a pre-filtered
/// extraction.
pub(crate) fn collect_exclusions(
    root: &Path,
    options: &AnalysisOptions,
    skip_dirs: &[String],
    unwritten: &[PathBuf],
) -> anyhow::Result<AttributeFilterResult> {
    if !options.respect_gitattributes {
        return Ok(AttributeFilterResult {
            attributes: RepositoryAttributes::default(),
            excluded_paths: HashSet::new(),
        });
    }
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut files = Vec::new();
    let mut dirs = vec![root.to_path_buf()];
    let mut attribute_bytes = 0;
    let mut has_attributes = false;
    while let Some(dir) = dirs.pop() {
        if Instant::now() >= deadline {
            return Err(anyhow!("repository attribute filtering timed out"));
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                let name = entry.file_name();
                if skip_dirs
                    .iter()
                    .any(|skip| name.to_str() == Some(skip.as_str()))
                {
                    continue;
                }
                dirs.push(entry.path());
            } else if entry.file_type()?.is_file() {
                if entry.file_name() == ".gitattributes" {
                    has_attributes = true;
                    attribute_bytes += entry.metadata()?.len();
                    if attribute_bytes > MAX_ATTRIBUTE_BYTES {
                        return Err(anyhow!("repository attribute declarations are too large"));
                    }
                }
                files.push(entry.path().strip_prefix(root)?.to_path_buf());
            }
        }
    }
    if !has_attributes {
        return Ok(AttributeFilterResult {
            attributes: RepositoryAttributes {
                status: AttributeStatus::NotFound,
                ..Default::default()
            },
            excluded_paths: HashSet::new(),
        });
    }
    files.extend_from_slice(unwritten);
    files.sort();
    files.dedup();

    // Keep Git metadata outside the archive: adding .git inside it would also
    // change the line counter's existing ignore-file discovery behavior.
    let git_dir = tempfile::TempDir::new()?;
    let mut init = git();
    init.args(["init", "--bare", "--quiet", "--template="])
        .arg(git_dir.path());
    run_git(init, Vec::new(), deadline, |mut stdout| {
        std::io::copy(&mut stdout, &mut std::io::sink())?;
        Ok(())
    })?;
    let exclude_generated =
        !options.include_generated || options.profile.excludes_non_source_dirs();
    let mut result = RepositoryAttributes {
        status: AttributeStatus::Applied,
        ..Default::default()
    };
    let mut excluded: HashSet<PathBuf> = HashSet::new();
    let mut input = Vec::new();
    for path in &files {
        input.extend_from_slice(path.as_os_str().as_encoded_bytes());
        input.push(0);
    }
    let mut command = git();
    command
        .arg("--git-dir")
        .arg(git_dir.path())
        .arg("--work-tree")
        .arg(root)
        .args([
            "check-attr",
            "-z",
            "--stdin",
            "linguist-generated",
            "linguist-vendored",
        ]);
    let declared = run_git(command, input, deadline, |stdout| {
        read_attributes(stdout, &files)
    })?;
    for (path, [generated, vendored]) in files.into_iter().zip(declared) {
        let generated = exclude_generated && generated;
        result.generated_files += usize::from(generated);
        result.vendored_files += usize::from(vendored);
        if generated || vendored {
            excluded.insert(path);
        }
    }
    result.excluded_files = excluded.len();
    Ok(AttributeFilterResult {
        attributes: result,
        excluded_paths: excluded,
    })
}

fn git() -> Command {
    let mut command = Command::new("git");
    command
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .args(["-c", "core.attributesFile=/dev/null"]);
    command
}

/// Parses `check-attr -z` output as it arrives: two `path, attribute, value`
/// triples per path, in input order. Returns `[generated, vendored]` per path.
fn read_attributes(output: impl Read, files: &[PathBuf]) -> anyhow::Result<Vec<[bool; 2]>> {
    let mut output = BufReader::new(output);
    let mut field = Vec::new();
    let mut declared = Vec::with_capacity(files.len());
    for path in files {
        let mut set = [false; 2];
        for (set, name) in set
            .iter_mut()
            .zip(["linguist-generated", "linguist-vendored"])
        {
            if read_field(&mut output, &mut field)? != path.as_os_str().as_encoded_bytes()
                || read_field(&mut output, &mut field)? != name.as_bytes()
            {
                return Err(anyhow!("invalid Git attribute path"));
            }
            *set = matches!(read_field(&mut output, &mut field)?, b"set" | b"true");
        }
        declared.push(set);
    }
    if !output.fill_buf()?.is_empty() {
        return Err(anyhow!("invalid Git attribute response"));
    }
    Ok(declared)
}

fn read_field<'a>(output: &mut impl BufRead, field: &'a mut Vec<u8>) -> anyhow::Result<&'a [u8]> {
    field.clear();
    Read::take(output, MAX_FIELD_BYTES).read_until(0, field)?;
    field
        .strip_suffix(&[0])
        .ok_or_else(|| anyhow!("invalid Git attribute response"))
}

/// Feeds `input` to the child while `read` consumes its stdout, so neither pipe
/// can fill up and stall the other. The child is killed at `deadline`.
fn run_git<T: Send>(
    mut command: Command,
    input: Vec<u8>,
    deadline: Instant,
    read: impl FnOnce(ChildStdout) -> anyhow::Result<T> + Send,
) -> anyhow::Result<T> {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("Git is required for repository declaration filtering")?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    std::thread::scope(|scope| {
        let write = scope.spawn(move || stdin.write_all(&input));
        let (send, receive) = mpsc::channel();
        scope.spawn(move || send.send(read(stdout)));
        let err = scope.spawn(move || {
            let mut bytes = Vec::new();
            stderr
                .take(64 * 1024)
                .read_to_end(&mut bytes)
                .map(|_| bytes)
        });
        // The end of stdout is Git finishing, so there is nothing to poll.
        let output = receive.recv_timeout(deadline.saturating_duration_since(Instant::now()));
        if !matches!(output, Ok(Ok(_))) {
            let _ = child.kill();
        }
        let status = child.wait().context("failed to wait for Git")?;
        let errors = err
            .join()
            .map_err(|_| anyhow!("attribute error reader failed"))??;
        let written = write
            .join()
            .map_err(|_| anyhow!("attribute input writer failed"))?;
        let output = output.map_err(|_| anyhow!("repository attribute filtering timed out"))??;
        if !status.success() || !errors.is_empty() {
            return Err(anyhow!("Git could not apply repository declarations"));
        }
        written.context("failed to send paths to Git")?;
        Ok(output)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> tempfile::TempDir {
        let root = tempfile::TempDir::new().unwrap();
        fs::create_dir(root.path().join("nested")).unwrap();
        // Exercise Git's macro, quoting, override and attribute-state semantics.
        fs::write(root.path().join(".gitattributes"), "[attr]both linguist-generated linguist-vendored\n*.rs linguist-generated\nthird.rs both\n\"space name.rs\" linguist-vendored=true\n").unwrap();
        fs::write(root.path().join("nested/.gitattributes"), "keep.rs -linguist-generated\nreset.rs !linguist-generated\nfalse.rs linguist-generated=false\n").unwrap();
        for name in [
            "generated.rs",
            "third.rs",
            "space name.rs",
            "nested/keep.rs",
            "nested/reset.rs",
            "nested/false.rs",
        ] {
            fs::write(root.path().join(name), "fn main() {}\n").unwrap();
        }
        root
    }

    #[test]
    fn declarations_apply_nested_overrides_and_deduplicate_exclusions() {
        let root = fixture();
        let options = AnalysisOptions {
            respect_gitattributes: true,
            ..Default::default()
        };
        let result = filter(root.path(), &options, &[]).unwrap().attributes;
        assert_eq!(result.status, AttributeStatus::Applied);
        assert_eq!(
            (
                result.generated_files,
                result.vendored_files,
                result.excluded_files
            ),
            (3, 2, 3)
        );
        for name in ["nested/keep.rs", "nested/reset.rs", "nested/false.rs"] {
            assert!(root.path().join(name).exists());
        }
        assert!(!root.path().join("generated.rs").exists());
        assert!(!root.path().join(".git").exists());
    }

    #[test]
    fn include_generated_keeps_generated_files_but_not_vendored_files() {
        let root = fixture();
        let options = AnalysisOptions {
            respect_gitattributes: true,
            include_generated: true,
            ..Default::default()
        };
        let result = filter(root.path(), &options, &[]).unwrap().attributes;
        assert_eq!(
            (
                result.generated_files,
                result.vendored_files,
                result.excluded_files
            ),
            (0, 2, 2)
        );
        assert!(root.path().join("generated.rs").exists());
    }

    #[test]
    fn off_and_missing_declarations_are_distinct() {
        let root = tempfile::TempDir::new().unwrap();
        assert_eq!(
            filter(root.path(), &AnalysisOptions::default(), &[])
                .unwrap()
                .attributes
                .status,
            AttributeStatus::Off
        );
        assert_eq!(
            filter(
                root.path(),
                &AnalysisOptions {
                    respect_gitattributes: true,
                    ..Default::default()
                },
                &[]
            )
            .unwrap()
            .attributes
            .status,
            AttributeStatus::NotFound
        );
    }

    #[test]
    fn oversized_declarations_fail_before_any_source_is_removed() {
        let root = fixture();
        let attributes = fs::File::create(root.path().join(".gitattributes")).unwrap();
        attributes.set_len(MAX_ATTRIBUTE_BYTES + 1).unwrap();
        let options = AnalysisOptions {
            respect_gitattributes: true,
            ..Default::default()
        };
        assert!(filter(root.path(), &options, &[])
            .unwrap_err()
            .to_string()
            .contains("too large"));
        assert!(root.path().join("generated.rs").exists());
    }

    #[test]
    fn one_process_handles_more_paths_than_a_pipe_holds() {
        let root = tempfile::TempDir::new().unwrap();
        fs::write(
            root.path().join(".gitattributes"),
            "*.rs linguist-generated\n*.c linguist-vendored\n",
        )
        .unwrap();
        // About 130 KiB of paths in and 700 KiB of answers out.
        for index in 0..3_000 {
            let extension = ["rs", "c", "py"][index % 3];
            let name = format!("a_rather_long_file_name_{index:05}.{extension}");
            fs::write(root.path().join(name), "").unwrap();
        }
        let options = AnalysisOptions {
            respect_gitattributes: true,
            ..Default::default()
        };
        let result = collect_exclusions(root.path(), &options, &[], &[]).unwrap();
        assert_eq!(
            (
                result.attributes.generated_files,
                result.attributes.vendored_files,
                result.excluded_paths.len()
            ),
            (1_000, 1_000, 2_000)
        );
    }

    #[cfg(unix)]
    #[test]
    fn overruns_and_runaway_output_are_killed() {
        let run = |script: &str, limit: Duration| {
            let mut command = Command::new("sh");
            command.args(["-c", script]);
            let started = Instant::now();
            // More input than a pipe holds, to a child that never reads it.
            let result = run_git(command, vec![b'x'; 1 << 20], started + limit, |stdout| {
                read_attributes(stdout, &[PathBuf::from("a")])
            });
            assert!(started.elapsed() < Duration::from_secs(10), "{script}");
            result.unwrap_err().to_string()
        };
        let long = Duration::from_secs(30);
        assert!(run("exec sleep 30", Duration::from_millis(100)).contains("timed out"));
        assert!(run("exec cat /dev/zero", long).contains("invalid Git attribute"));
        assert!(run("yes | tr -d '\\n'", long).contains("invalid Git attribute"));
    }

    #[test]
    fn a_response_must_answer_exactly_the_paths_asked() {
        let files = [PathBuf::from("a")];
        let good = b"a\0linguist-generated\0set\0a\0linguist-vendored\0unset\0".to_vec();
        assert_eq!(read_attributes(&good[..], &files).unwrap(), [[true, false]]);
        for bad in [
            &good[..good.len() - 1],
            &[&good[..], b"a\0"].concat(),
            b"b\0linguist-generated\0set\0",
        ] {
            assert!(read_attributes(bad, &files).is_err());
        }
    }
}
