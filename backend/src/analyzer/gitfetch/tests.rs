//! No network: real `git` packs, and a local server answering through
//! `git upload-pack`.

use std::{
    io::{Cursor, Write},
    process::{Command, Stdio},
};

use axum::{
    body::{Body, Bytes},
    http::StatusCode,
    routing::post,
    Router,
};
use futures::{stream, StreamExt};

use super::*;
use crate::analyzer::{pack::Pack, snapshot::Snapshot};
use crate::{
    analyzer::{
        analysis_key, analyze_blocking_with_tree, effective_ignored_dirs, engine, AnalysisInput,
        AnalysisOutput, MAX_ARCHIVE_BYTES,
    },
    bandwidth::tests::{budget, charged},
    models::{AnalysisOptions, RepoRef, RepositoryProvider},
};

fn git(dir: &Path, args: &[&str], input: &[u8]) -> Vec<u8> {
    let mut child = Command::new("git")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_PROTOCOL", "version=2")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "git {args:?}");
    output.stdout
}

/// Two nearly equal, poorly compressible files, so that packing makes deltas.
fn source(extra: &str) -> String {
    let mut out: String = (0..600_u32)
        .map(|n| {
            format!(
                "pub fn f{n}() -> u32 {{ {} }}\n",
                n.wrapping_mul(2_654_435_761)
            )
        })
        .collect();
    out.push_str(extra);
    out
}

fn repository(extra: &[(&str, &str)]) -> (TempDir, String) {
    let dir = TempDir::new().unwrap();
    let (large, changed) = (source(""), source("// changed\n"));
    let mut files = vec![
        ("src/main.rs", "fn main() {\n    // hi\n}\n"),
        ("copy/main.rs", "fn main() {\n    // hi\n}\n"),
        ("src/large.rs", large.as_str()),
        ("src/changed.rs", changed.as_str()),
        ("src/lib.py", "# c\nprint(1)\n"),
        ("docs/guide.md", "# Guide\n"),
        ("docs/example.py", "print(2)\n"),
        ("tests/test_a.py", "print(3)\n"),
        ("vendor/dep.js", "var a;\n"),
        ("assets/logo.png", "\0\u{1}png"),
        ("scripts/run", "#!/usr/bin/env bash\necho hi\n"),
        (".github/scripts/ci.py", "print(4)\n"),
        (".gitattributes", "src/lib.py linguist-vendored\n"),
    ];
    files.extend_from_slice(extra);
    for (path, content) in files {
        let path = dir.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }
    std::os::unix::fs::symlink("src/main.rs", dir.path().join("link.rs")).unwrap();
    for args in [
        &["init", "-q"][..],
        &["config", "uploadpack.allowFilter", "true"],
        &["add", "--all", "--force"],
        &["commit", "-qm", "fixture"],
    ] {
        git(dir.path(), args, b"");
    }
    let sha = String::from_utf8(git(dir.path(), &["rev-parse", "HEAD"], b"")).unwrap();
    (dir, sha.trim().to_string())
}

/// What goes wrong with the first shard's request.
#[derive(Clone, Copy, PartialEq)]
enum Fault {
    None,
    /// Sends half of the answer and then nothing; asked again, answers.
    Hang,
    /// Answers late; asked again meanwhile, answers this status, and for 200
    /// with garbage.
    Slow(StatusCode),
}

/// The same response with its pack in packets of 64 bytes.
fn reframed(answer: &[u8]) -> Vec<u8> {
    let mut pack = Vec::new();
    Sideband::open(answer)
        .unwrap()
        .read_to_end(&mut pack)
        .unwrap();
    let mut out = Vec::new();
    pkt(&mut out, "packfile");
    for part in pack.chunks(64) {
        out.extend_from_slice(format!("{:04x}\x01", part.len() + 5).as_bytes());
        out.extend_from_slice(part);
    }
    out.extend_from_slice(b"0000");
    out
}

/// Answers like GitHub; `blobs` false refuses every request after the listing.
async fn serve(repository: PathBuf, blobs: bool) -> String {
    serve_with(repository, blobs, Fault::None).await.0
}

/// Also returns how often the faulty shard was asked for.
async fn serve_with(repository: PathBuf, blobs: bool, fault: Fault) -> (String, Arc<AtomicUsize>) {
    let asked = Arc::new(AtomicUsize::new(0));
    let counter = asked.clone();
    // The second blob request: the first is for `.gitattributes`.
    let seen = Arc::new(Mutex::new((0, Bytes::new())));
    let app = Router::new().route(
        "/git-upload-pack",
        post(move |body: Bytes| async move {
            let listing = body.windows(11).any(|window| window == b"filter blob");
            if !blobs && !listing {
                return (StatusCode::NOT_FOUND, Body::empty());
            }
            let faulty = !listing && {
                let mut seen = seen.lock().unwrap();
                seen.0 += 1;
                if seen.0 == 2 {
                    seen.1 = body.clone();
                }
                seen.1 == body
            };
            let first = faulty && counter.fetch_add(1, Ordering::Relaxed) == 0;
            let mut answer = git(&repository, &["upload-pack", "--stateless-rpc", "."], &body);
            match fault {
                Fault::Hang if first => {
                    // Small packets, so that whole files arrive before the cut.
                    answer = reframed(&answer);
                    answer.truncate(answer.len() * 3 / 4);
                    let start = stream::iter([Ok::<_, io::Error>(Bytes::from(answer))]);
                    return (
                        StatusCode::OK,
                        Body::from_stream(start.chain(stream::pending())),
                    );
                }
                Fault::Slow(_) if first => tokio::time::sleep(Duration::from_millis(1500)).await,
                Fault::Slow(status) if faulty => return (status, Body::from("garbage")),
                _ => {}
            }
            (StatusCode::OK, Body::from(answer))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/git-upload-pack", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, asked)
}

fn takeover(url: String, sha: &str) -> Takeover {
    Takeover {
        github: GitHubClient::new().unwrap(),
        runtime: Handle::current(),
        url,
        sha: parse_oid(sha.as_bytes()).unwrap(),
        policy: Arc::default(),
        kind: "interactive",
        denied: Arc::default(),
        tarball: CancellationToken::new(),
        delay: Duration::ZERO,
        hedge_after: HEDGE_AFTER,
        stall: STALL,
        snapshot: None,
    }
}

/// A gzip stream that never ends and never yields: only cancelling stops it.
struct Stalled(usize);

impl Read for Stalled {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        const HEAD: [u8; 10] = [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255];
        const EMPTY_BLOCK: [u8; 5] = [0, 0, 0, 0xff, 0xff];
        thread::sleep(Duration::from_micros(200));
        buf[0] = match HEAD.get(self.0) {
            Some(byte) => *byte,
            None => EMPTY_BLOCK[(self.0 - HEAD.len()) % EMPTY_BLOCK.len()],
        };
        self.0 += 1;
        Ok(1)
    }
}

async fn analyze(
    sha: &str,
    archive: Box<dyn Read + Send>,
    takeover: Option<Takeover>,
) -> Result<AnalysisOutput, AnalysisError> {
    let options = AnalysisOptions::canonical();
    let input = AnalysisInput {
        repo_ref: RepoRef {
            default_head: true,
            provider: RepositoryProvider::GitHub,
            owner: "octo".into(),
            repo: "fixture".into(),
            ref_name: "main".into(),
            commit_sha: sha.into(),
            html_url: "https://github.com/octo/fixture".into(),
            stars: None,
            renamed_from: None,
        },
        archive,
        analysis_key: analysis_key(&options),
        options,
        takeover,
        remember: true,
    };
    tokio::task::spawn_blocking(move || analyze_blocking_with_tree(input))
        .await
        .unwrap()
}

fn comparable(mut output: AnalysisOutput) -> (serde_json::Value, serde_json::Value) {
    output.report.duration_ms = 0;
    output.report.generated_at = Default::default();
    (
        serde_json::to_value(&output.report).unwrap(),
        serde_json::to_value(&output.tree).unwrap(),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn the_parallel_path_reports_what_the_tarball_does() {
    // The second round's ignore file brings hidden files back.
    for extra in [&[][..], &[(".tokeignore", "!.github\n")]] {
        let (dir, sha) = repository(extra);
        let tarball = git(
            dir.path(),
            &["archive", "--format=tar.gz", "--prefix=repo/", "HEAD"],
            b"",
        );
        let expected = analyze(&sha, Box::new(Cursor::new(tarball)), None)
            .await
            .unwrap();
        let url = serve(dir.path().into(), true).await;
        let parallel = analyze(&sha, Box::new(Stalled(0)), Some(takeover(url, &sha)))
            .await
            .unwrap();
        // Two equal `main.rs`, two large files, a script, `lib.py`, and then
        // the hidden one.
        assert_eq!(expected.report.total.files, 6 + extra.len());
        assert_eq!(comparable(parallel), comparable(expected));
    }
}

fn attempt(takeover: &Takeover, passed: usize) -> Result<Option<Extraction>, AnalysisError> {
    let fetch = Fetch::new(MAX_ARCHIVE_BYTES);
    takeover.attempt(
        &fetch,
        &effective_ignored_dirs(&AnalysisOptions::canonical()),
        engine::packs(),
        &AtomicUsize::new(passed),
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rewriting_attribute_or_a_late_start_declines() {
    for (extra, passed) in [
        (&[("sub/.gitattributes", "x export-ignore\n")][..], 0),
        (&[], 100),
    ] {
        let (dir, sha) = repository(extra);
        let url = serve(dir.path().into(), true).await;
        let takeover = takeover(url, &sha);
        let outcome = tokio::task::spawn_blocking(move || attempt(&takeover, passed))
            .await
            .unwrap();
        assert!(matches!(outcome, Ok(None)));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failure_after_taking_over_asks_for_the_tarball() {
    let (dir, sha) = repository(&[(".gitattributes", "")]);
    fs::remove_file(dir.path().join(".gitattributes")).unwrap();
    git(dir.path(), &["commit", "-qam", "no attributes"], b"");
    let sha_without = String::from_utf8(git(dir.path(), &["rev-parse", "HEAD"], b"")).unwrap();
    assert_ne!(sha_without.trim(), sha);
    let url = serve(dir.path().into(), false).await;
    let outcome = analyze(
        sha_without.trim(),
        Box::new(Stalled(0)),
        Some(takeover(url, sha_without.trim())),
    )
    .await;
    assert!(matches!(outcome, Err(AnalysisError::FetchFailed(_))));
}

/// The pack of everything in `dir`, and every object's id.
fn packed(dir: &Path, offsets: bool) -> (Vec<u8>, Vec<String>) {
    let mut args = vec!["pack-objects", "--stdout", "--revs", "-q"];
    if offsets {
        args.push("--delta-base-offset");
    }
    let pack = git(dir, &args, b"HEAD\n");
    let listed = git(dir, &["rev-list", "--objects", "HEAD"], b"");
    let ids = String::from_utf8(listed)
        .unwrap()
        .lines()
        .map(|line| line[..40].to_string())
        .collect();
    (pack, ids)
}

/// Keeps everything, whatever its type.
#[derive(Default)]
struct All(HashMap<Oid, (u8, Vec<u8>)>);

impl Sink for All {
    fn put(&mut self, oid: Oid, kind: u8, data: Option<Vec<u8>>) -> anyhow::Result<()> {
        self.0.insert(oid, (kind, data.context("too large")?));
        Ok(())
    }

    fn base(&mut self, oid: &Oid) -> anyhow::Result<(u8, Vec<u8>)> {
        self.0.get(oid).cloned().context("unknown delta base")
    }
}

fn parse(pack: &[u8]) -> anyhow::Result<(usize, All)> {
    let mut all = All::default();
    let deltas = read_pack(&mut &pack[..], &mut all, 1000)?;
    Ok((deltas, all))
}

#[test]
fn packs_with_either_kind_of_delta_parse() {
    let (dir, _) = repository(&[]);
    for offsets in [true, false] {
        let (pack, ids) = packed(dir.path(), offsets);
        let (deltas, all) = parse(&pack).unwrap();
        assert!(deltas > 0, "no delta to test");
        assert_eq!(all.0.len(), ids.len());
        for id in ids {
            assert!(all.0.contains_key(&parse_oid(id.as_bytes()).unwrap()));
        }
    }
}

#[test]
fn broken_input_is_an_error() {
    let (dir, _) = repository(&[]);
    let (pack, _) = packed(dir.path(), true);
    for length in (0..pack.len()).step_by(7).chain([pack.len() - 1]) {
        assert!(parse(&pack[..length]).is_err(), "cut at {length}");
    }
    for at in (0..pack.len() - 20).step_by(11) {
        let mut broken = pack.clone();
        broken[at] ^= 0x55;
        // It may still parse, into other objects; it must not panic.
        let _ = parse(&broken);
    }
    assert!(read_pack(&mut &pack[..], &mut All::default(), 1).is_err());

    // Copy past the base, insert past the end, reserved op, too long a result.
    for (ops, size) in [
        (&[0x91, 3, 9][..], 9),
        (&[5, b'a'], 5),
        (&[0], 0),
        (&[2, b'a', b'b'], 1),
    ] {
        assert!(apply_delta(b"base", ops, size, |_| {}).is_err(), "{ops:?}");
    }

    for response in [
        &b"000dERR nope\n"[..],
        b"0000",
        b"000dpackfile\n0009\x03boom",
        b"000dpackfile\n0009\x01PA",
        b"zzzz",
    ] {
        let read = Sideband::open(response).and_then(|mut pack| {
            io::copy(&mut pack, &mut io::sink())?;
            Ok(())
        });
        assert!(read.is_err(), "{response:?}");
    }
}

#[test]
fn hostile_tree_names_are_refused() {
    let commit = [b'1'; 20];
    for name in ["..", ".", "", ".git", "a/b"] {
        let entry = [format!("100644 {name}\0").as_bytes(), &[2; 20]].concat();
        let body = format!("tree {}\n", "03".repeat(20)).into_bytes();
        let objects = HashMap::from([(commit, (COMMIT, body)), ([3; 20], (TREE, entry))]);
        assert!(list(&objects, commit, &[]).is_err(), "{name:?}");
    }

    let tree = |mode: &str, name: &str, id: u8| {
        [format!("{mode} {name}\0").as_bytes(), &[id; 20]].concat()
    };
    let body = format!("tree {}\n", "03".repeat(20)).into_bytes();
    let objects = HashMap::from([
        (commit, (COMMIT, body)),
        ([3; 20], (TREE, tree("040000", "old", 4))),
        ([4; 20], (TREE, tree("0100644", "a.rs", 5))),
    ]);
    assert_eq!(
        list(&objects, commit, &[]).unwrap(),
        [(PathBuf::from("old/a.rs"), [5; 20])]
    );
}

#[test]
fn only_crlf_that_cannot_move_counts_is_allowed() {
    for (line, declines) in [
        ("vcbuild.bat text eol=crlf", false),
        ("*.CMD text eol=crlf", false),
        ("* text=auto eol=lf", false),
        ("*.md -crlf", false),
        ("*.rs crlf=input", false),
        ("# * eol=crlf", false),
        ("misc/msvs/* eol=crlf", true),
        ("* text=auto eol=crlf", true),
        ("*.md eol=crlf", true),
        ("*.rs text eol=crlf", true),
        ("[attr]win.bat eol=crlf", true),
        ("\"a.bat b.md\" eol=crlf", true),
        ("*.{bat,md} eol=crlf", true),
        ("x export-ignore", true),
    ] {
        let file = format!("*.sh eol=lf\n{line}\r\n");
        assert_eq!(rewrite(&file).is_some(), declines, "{line}");
    }
}

#[test]
fn takes_over_only_when_enough_is_left() {
    let second = Duration::from_secs(1);
    for (elapsed, passed, listed, expected) in [
        (second, 0, 10, true),
        (second, 0, 0, false),
        // 9 s left, 2.33 s left, exactly 2 s left, 1.5 s left.
        (second, 10, 100, true),
        (second, 30, 100, true),
        (second, 1, 3, false),
        (second, 40, 100, false),
        // Half way through, however slow.
        (second * 100, 50, 100, false),
        (second * 100, 200, 100, false),
    ] {
        assert_eq!(
            worth_taking_over(elapsed, passed, listed),
            expected,
            "{elapsed:?} {passed}/{listed}"
        );
    }
}

/// The real counter, on every ending the CRLF exemption names.
#[test]
fn crlf_does_not_move_the_counts_of_the_exempt_files() {
    let sample = "# hash\n\nREM batch\n:: label\n@rem at\n<# block\n\nstill #>\n\
        <!-- xml\n\nstill -->\n/* c\n\nstill */\n// line\n' quote\n\n   \n\
        set A=1 ^\n  2\nWrite-Host \"a\n\nb\" `\n  x\n<Project>\n  <A/>\n</Project>\n";
    for suffix in CRLF_SAFE {
        let count = |text: &str| {
            let dir = TempDir::new().unwrap();
            let root = dir.path().join("repo");
            fs::create_dir(&root).unwrap();
            fs::write(root.join(format!("a{suffix}")), text).unwrap();
            let deadline = Instant::now() + Duration::from_secs(60);
            engine::count(dir.path(), &root, &[], deadline)
                .unwrap()
                .into_iter()
                .map(|(name, language)| {
                    let children: Vec<_> = language
                        .children
                        .into_iter()
                        .flat_map(|(child, reports)| {
                            reports.into_iter().map(move |report| {
                                let stats = report.stats;
                                (child.clone(), stats.blanks, stats.code, stats.comments)
                            })
                        })
                        .collect();
                    let own = (language.blanks, language.code, language.comments);
                    (name, own, children)
                })
                .collect::<Vec<_>>()
        };
        let lf = count(sample);
        eprintln!("{suffix}: {lf:?}");
        assert_eq!(lf, count(&sample.replace('\n', "\r\n")), "{suffix}");
    }
}

/// Enough files that every shard holds several, so that a half answer has
/// already written some of them.
fn many_files() -> (TempDir, String) {
    let files: Vec<(String, String)> = (0..200)
        .map(|n| (format!("many/f{n}.py"), format!("# {n}\nprint({n})\n")))
        .collect();
    let files: Vec<(&str, &str)> = files.iter().map(|(a, b)| (&a[..], &b[..])).collect();
    repository(&files)
}

/// The tarball's report, and the fetch's against a server with `fault`.
async fn against(fault: Fault) -> (usize, Takeover, TempDir) {
    let (dir, sha) = many_files();
    let tarball = git(
        dir.path(),
        &["archive", "--format=tar.gz", "--prefix=repo/", "HEAD"],
        b"",
    );
    let expected = analyze(&sha, Box::new(Cursor::new(tarball)), None)
        .await
        .unwrap();
    let (url, asked) = serve_with(dir.path().into(), true, fault).await;
    let mut hedged = takeover(url, &sha);
    hedged.hedge_after = Duration::from_millis(200);
    let denied = hedged.denied.clone();
    let started = Instant::now();
    let parallel = analyze(&sha, Box::new(Stalled(0)), Some(hedged))
        .await
        .unwrap();
    // Far less than the 15 s after which a silent response is an error.
    assert!(
        started.elapsed() < Duration::from_secs(10),
        "{:?}",
        started.elapsed()
    );
    assert!(!denied.load(Ordering::Relaxed));
    assert_eq!(comparable(parallel), comparable(expected));
    // A second server, for the fetch's own numbers.
    let (url, _) = serve_with(dir.path().into(), true, fault).await;
    let mut again = takeover(url, &sha);
    again.hedge_after = Duration::from_millis(200);
    (asked.load(Ordering::Relaxed), again, dir)
}

fn size_of(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap())
        .map(|entry| match entry.file_type().unwrap().is_dir() {
            true => size_of(&entry.path()),
            false => entry.metadata().unwrap().len(),
        })
        .sum()
}

/// The log of one fetch, run to completion.
async fn attempt_log(takeover: Takeover) -> Attempt {
    tokio::task::spawn_blocking(move || {
        let mut log = Attempt::default();
        let fetch = Fetch::new(MAX_ARCHIVE_BYTES);
        let temp = takeover
            .fetch(
                &fetch,
                &effective_ignored_dirs(&AnalysisOptions::canonical()),
                engine::packs(),
                &AtomicUsize::new(0),
                &mut log,
            )
            .unwrap();
        // What a replaced response wrote is not counted a second time. A pack
        // may hold bytes that no file uses any more.
        let dir = temp.temp.path();
        let expected = match &temp.pack {
            Some(pack) => size_of(dir) - pack.data_bytes() + pack.stored_bytes(),
            None => size_of(dir),
        };
        assert_eq!(fetch.extracted.load(Ordering::Relaxed), expected);
        log
    })
    .await
    .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hung_response_is_overtaken_by_a_duplicate() {
    let (asked, again, _dir) = against(Fault::Hang).await;
    assert!(asked >= 2);
    let log = attempt_log(again).await;
    assert!(log.hedges_won >= 1 && log.hedge_bytes > 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_duplicate_leaves_the_slow_response_to_finish() {
    for status in [
        StatusCode::INTERNAL_SERVER_ERROR,
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::IM_A_TEAPOT,
        StatusCode::OK,
    ] {
        let (asked, again, _dir) = against(Fault::Slow(status)).await;
        assert!(asked >= 2, "{status}: no duplicate was sent");
        assert!(attempt_log(again).await.hedges >= 1, "{status}");
    }
}

/// Every request, the duplicate included, reads through one credit.
#[tokio::test(flavor = "multi_thread")]
async fn one_credit_serves_the_whole_fetch() {
    let (dir, sha) = many_files();
    let (url, _) = serve_with(dir.path().into(), true, Fault::Hang).await;
    let (ledger, policy) = budget(1 << 30);
    let mut takeover = takeover(url, &sha);
    takeover.policy = Arc::new(policy);
    takeover.hedge_after = Duration::from_millis(200);
    let downloaded = tokio::task::spawn_blocking(move || {
        let fetch = Fetch::new(MAX_ARCHIVE_BYTES);
        let mut log = Attempt::default();
        takeover
            .fetch(
                &fetch,
                &effective_ignored_dirs(&AnalysisOptions::canonical()),
                engine::packs(),
                &AtomicUsize::new(0),
                &mut log,
            )
            .unwrap();
        assert!(log.hedges_won >= 1);
        fetch.downloaded.load(Ordering::Relaxed) + log.hedge_bytes
    })
    .await
    .unwrap();
    let (total, updates) = charged(ledger.path());
    assert_eq!(total, downloaded);
    // One reservation and one refund.
    assert_eq!(updates, 2);
}

#[tokio::test]
async fn only_the_last_shards_are_duplicated() {
    let mut takeover = takeover(String::new(), &"0".repeat(40));
    takeover.hedge_after = Duration::ZERO;
    let fetch = Fetch::new(MAX_ARCHIVE_BYTES);
    let blobs = Blobs::new(
        &takeover,
        &fetch,
        Path::new(""),
        None,
        vec![&[] as &[_]; HEDGES + 1],
    );
    for state in lock(&blobs.states).iter_mut() {
        state.started = Some(Instant::now());
    }
    assert_eq!(blobs.pick(), None);
    lock(&blobs.states)[0].done = true;
    assert!(blobs.pick().is_some());
}

/// The download hangs inside a read; taking over has to end it.
#[tokio::test(flavor = "multi_thread")]
async fn taking_over_does_not_wait_for_a_hung_download() {
    use futures::StreamExt;

    let app = axum::Router::new().fallback(|| async {
        let head = futures::stream::iter([Ok::<_, io::Error>(vec![0x1f, 0x8b, 8, 0])]);
        let silence = futures::stream::once(tokio::time::sleep(Duration::from_secs(60)))
            .filter_map(|()| async { None });
        axum::body::Body::from_stream(head.chain(silence))
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let download = format!("http://{}/tarball", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let (dir, sha) = repository(&[]);
    let takeover = takeover(serve(dir.path().into(), true).await, &sha);
    let archive = takeover
        .github
        .stream_url_for_test(download, MAX_ARCHIVE_BYTES, takeover.tarball.clone())
        .await
        .unwrap();
    let started = Instant::now();
    analyze(&sha, archive, Some(takeover)).await.unwrap();
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
}

/// A first analysis through the tarball, as every repository's first one is.
async fn full(dir: &Path, sha: &str) -> AnalysisOutput {
    let tarball = git(
        dir,
        &["archive", "--format=tar.gz", "--prefix=repo/", sha],
        b"",
    );
    analyze(sha, Box::new(Cursor::new(tarball)), None)
        .await
        .unwrap()
}

/// The next analysis, which can only succeed through the parallel fetch.
async fn incremental(dir: &Path, sha: &str, snapshot: &[u8]) -> AnalysisOutput {
    let mut takeover = takeover(serve(dir.into(), true).await, sha);
    takeover.snapshot = Some(snapshot.into());
    analyze(sha, Box::new(Stalled(0)), Some(takeover))
        .await
        .unwrap()
}

fn entries(snapshot: &Option<Vec<u8>>) -> serde_json::Value {
    let snapshot = Snapshot::decode(snapshot.as_ref().unwrap()).unwrap();
    serde_json::to_value(snapshot).unwrap()
}

fn commit(dir: &Path, write: &[(&str, &str)]) -> String {
    for (path, content) in write {
        let path = dir.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }
    git(dir, &["add", "--all", "--force"], b"");
    git(dir, &["commit", "-qm", "next"], b"");
    let sha = git(dir, &["rev-parse", "HEAD"], b"");
    String::from_utf8(sha).unwrap().trim().to_string()
}

/// New and changed files are few beside these.
fn steady() -> Vec<(String, String)> {
    (0..40)
        .map(|n| (format!("steady/s{n}.py"), format!("# {n}\nprint({n})\n")))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn an_incremental_analysis_equals_a_full_one() {
    let steady = steady();
    let mut extra: Vec<(&str, &str)> = steady.iter().map(|(a, b)| (&a[..], &b[..])).collect();
    extra.extend([
        (
            "web/App.vue",
            "<template>\n  <p/>\n</template>\n<script>\n// c\nlet a\n</script>\n<style>\n.a {}\n</style>\n",
        ),
        (
            "web/index.html",
            "<html>\n<script>\nlet b\n</script>\n</html>\n",
        ),
        ("docs/embedded.md", "# T\n\n```rust\nfn a() {}\n```\n"),
        ("moved/dir/one.rs", "fn one() {}\n"),
        ("moved/dir/two.rs", "// two\nfn two() {}\n"),
        ("NOTICE-x", "words\n"),
        ("tools/gen.py", "print(5)\n"),
    ]);
    let (dir, first) = repository(&extra);
    let dir = dir.path();
    let before = full(dir, &first).await;
    let snapshot = before.snapshot.clone().unwrap();

    // Modify, add, delete, rename, move a directory, and change the rules: one
    // file stops being vendored, others start, one of them hidden.
    fs::remove_file(dir.join("tests/test_a.py")).unwrap();
    fs::rename(dir.join("web/App.vue"), dir.join("web/Main.vue")).unwrap();
    fs::rename(dir.join("src/main.rs"), dir.join("src/main.py")).unwrap();
    fs::rename(dir.join("moved"), dir.join("renamed")).unwrap();
    let second = commit(
        dir,
        &[
            (
                "web/index.html",
                "<html>\n<style>\np {}\n</style>\n</html>\n",
            ),
            ("src/new.rs", "fn new() {}\n"),
            ("NOTICE-y", "words\n"),
            (
                ".gitattributes",
                "tools/* linguist-generated\n*.md linguist-vendored\n.github/** linguist-vendored\n",
            ),
        ],
    );
    let expected = full(dir, &second).await;
    let actual = incremental(dir, &second, &snapshot).await;
    assert_eq!(entries(&actual.snapshot), entries(&expected.snapshot));
    let next = actual.snapshot.clone().unwrap();
    assert_eq!(comparable(actual), comparable(expected));

    // And from a snapshot that was itself made incrementally, rules undone.
    let third = commit(dir, &[(".gitattributes", "\n"), ("src/new.rs", "//\n")]);
    let expected = full(dir, &third).await;
    let actual = incremental(dir, &third, &next).await;
    assert_eq!(comparable(actual), comparable(expected));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unchanged_commit_downloads_no_file() {
    let (dir, sha) = repository(&[]);
    let snapshot = full(dir.path(), &sha).await.snapshot.unwrap();
    let mut again = takeover(serve(dir.path().into(), true).await, &sha);
    again.snapshot = Some(snapshot.into());
    let log = attempt_log(again).await;
    assert_eq!(log.files, 0);
    assert!(log.hits > 0);

    // Without `.gitattributes` not a single blob is asked for.
    fs::remove_file(dir.path().join(".gitattributes")).unwrap();
    let sha = commit(dir.path(), &[]);
    let expected = full(dir.path(), &sha).await;
    let mut again = takeover(serve(dir.path().into(), false).await, &sha);
    again.snapshot = expected.snapshot.clone().map(Into::into);
    let actual = analyze(&sha, Box::new(Stalled(0)), Some(again))
        .await
        .unwrap();
    assert_eq!(comparable(actual), comparable(expected));
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ignore_file_means_no_snapshot() {
    let (dir, sha) = repository(&[("sub/.ignore", "x\n")]);
    assert!(full(dir.path(), &sha).await.snapshot.is_none());
}

#[test]
fn a_snapshot_takes_over_when_fetching_is_the_smaller_job() {
    for (missing, passed, listed, expected) in [
        (0, 10, 10, true),
        (4, 0, 10, true),
        (5, 0, 10, false),
        (4, 2, 10, false),
        (1, 20, 10, false),
    ] {
        assert_eq!(few_missing(missing, passed, listed), expected);
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Answer {
    Normal,
    /// No response headers, ever.
    Mute,
    Refuse,
}

/// How often each blob request was made, by the order it was first seen in.
type Tries = Arc<Mutex<Vec<(Bytes, usize)>>>;

/// `answer` is told which blob request this is and how often it was made
/// before. The first of them is the one for `.gitattributes`.
async fn serve_blobs(repository: PathBuf, answer: fn(usize, usize) -> Answer) -> (String, Tries) {
    let tries = Tries::default();
    let seen = tries.clone();
    let app = Router::new().route(
        "/git-upload-pack",
        post(move |body: Bytes| async move {
            if !body.windows(11).any(|window| window == b"filter blob") {
                let (request, before) = {
                    let mut seen = seen.lock().unwrap();
                    let request = seen.iter().position(|(other, _)| *other == body);
                    let request = request.unwrap_or_else(|| {
                        seen.push((body.clone(), 0));
                        seen.len() - 1
                    });
                    seen[request].1 += 1;
                    (request, seen[request].1 - 1)
                };
                match answer(request, before) {
                    Answer::Normal => {}
                    Answer::Mute => std::future::pending().await,
                    Answer::Refuse => return (StatusCode::NOT_FOUND, Body::empty()),
                }
            }
            // Off the runtime: a late answer would look like a stall.
            let repository = repository.clone();
            let answer = tokio::task::spawn_blocking(move || {
                git(&repository, &["upload-pack", "--stateless-rpc", "."], &body)
            });
            (StatusCode::OK, Body::from(answer.await.unwrap()))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/git-upload-pack", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, tries)
}

/// A takeover that only a retry can save: short patience, no duplicates.
fn impatient(url: String, sha: &str) -> Takeover {
    let mut takeover = takeover(url, sha);
    // Long enough for a real answer on a busy machine.
    takeover.stall = Duration::from_millis(1500);
    takeover.hedge_after = Duration::from_secs(600);
    takeover
}

fn made(tries: &Tries) -> Vec<usize> {
    tries.lock().unwrap().iter().map(|(_, n)| *n).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_without_headers_is_sent_again() {
    let (dir, sha) = many_files();
    for stalls in [
        (|request, before| match (request, before) {
            (1, 0) => Answer::Mute,
            _ => Answer::Normal,
        }) as fn(usize, usize) -> Answer,
        // Every request at once, far more than hedging ever duplicates.
        |_, before| match before {
            0 => Answer::Mute,
            _ => Answer::Normal,
        },
    ] {
        let (url, tries) = serve_blobs(dir.path().into(), stalls).await;
        attempt_log(impatient(url, &sha)).await;
        let made = made(&tries);
        assert!(made.len() > HEDGES + 1);
        for (request, n) in made.into_iter().enumerate() {
            assert_eq!(n, 1 + usize::from(stalls(request, 0) == Answer::Mute));
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_body_that_stops_is_asked_for_again_and_counted_once() {
    let (_, mut again, _dir) = against(Fault::Hang).await;
    again.stall = Duration::from_millis(1500);
    again.hedge_after = Duration::from_secs(600);
    // The server answers in full from the second time on.
    let log = attempt_log(again).await;
    assert_eq!(log.hedges, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn retries_are_bounded_and_refusals_are_not_retried() {
    let (dir, sha) = many_files();
    for (answer, most) in [
        (
            (|request, _| match request {
                0 => Answer::Normal,
                _ => Answer::Mute,
            }) as fn(usize, usize) -> Answer,
            RETRIES + 1,
        ),
        (
            |request, _| match request {
                0 => Answer::Normal,
                _ => Answer::Refuse,
            },
            1,
        ),
    ] {
        let (url, tries) = serve_blobs(dir.path().into(), answer).await;
        let takeover = impatient(url, &sha);
        let started = Instant::now();
        let failed = tokio::task::spawn_blocking(move || attempt(&takeover, 0))
            .await
            .unwrap();
        assert!(matches!(failed, Err(AnalysisError::FetchFailed(_))));
        assert!(started.elapsed() < Duration::from_secs(20));
        let made = made(&tries);
        assert_eq!(made[1..].iter().max(), Some(&most));
    }
}

/// Time the reader spends elsewhere is not the network's.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_reader_is_not_a_stall() {
    let app = Router::new().route(
        "/git-upload-pack",
        post(|| async {
            let chunks = stream::iter((0..200).map(|_| Ok::<_, io::Error>(vec![1; 65536])));
            Body::from_stream(chunks)
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/git-upload-pack", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let stall = Duration::from_millis(300);
    let mut body = GitHubClient::new()
        .unwrap()
        .upload_pack(
            &url,
            Vec::new(),
            u64::MAX,
            &CancellationToken::new(),
            Some(stall),
        )
        .await
        .unwrap()
        .unwrap();
    let read = tokio::task::spawn_blocking(move || {
        let mut first = [0; 1];
        body.read_exact(&mut first)?;
        thread::sleep(stall * 3);
        io::copy(&mut body, &mut io::sink())
    });
    assert_eq!(read.await.unwrap().unwrap(), 200 * 65536 - 1);
}

#[test]
fn a_delta_base_is_read_back_from_a_pack() {
    let (dir, _) = repository(&[]);
    let paths = ["src/large.rs", "src/changed.rs"];
    let ids: Vec<String> = paths
        .iter()
        .map(|path| {
            let id = git(dir.path(), &["rev-parse", &format!("HEAD:{path}")], b"");
            String::from_utf8(id).unwrap().trim().to_string()
        })
        .collect();
    let wanted = ids.join("\n") + "\n";
    let response = git(
        dir.path(),
        &["pack-objects", "--stdout", "-q", "--delta-base-offset"],
        wanted.as_bytes(),
    );
    assert!(parse(&response).unwrap().0 > 0, "no delta to test");

    let temp = TempDir::new().unwrap();
    let root = temp.path().join("repo");
    fs::create_dir(&root).unwrap();
    let pack = Pack::create(temp.path()).unwrap();
    let shard: Vec<_> = ids
        .iter()
        .zip(paths)
        .map(|(id, path)| (parse_oid(id.as_bytes()).unwrap(), vec![path.into()]))
        .collect();
    let fetch = Fetch::new(MAX_ARCHIVE_BYTES);
    write_files(&fetch, &shard, &root, Some(&pack), &response[..])
        .0
        .unwrap();
    for path in paths {
        let kept = pack.read(&root.join(path)).unwrap();
        assert_eq!(kept, fs::read(dir.path().join(path)).unwrap(), "{path}");
        assert!(!root.join(path).exists());
    }
}
