//! The Nexus client and the download queue against a local mock of the API and CDN
//! (no real Nexus requests).

use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::Duration;

use striptease_nexus::api::{ClientConfig, download_agent};
use striptease_nexus::meta::{DownloadInfo, meta_path};
use striptease_nexus::queue::{Item, Manager, NewDownload, Resolved, Resolver, Status};
use striptease_nexus::transfer::md5_file;
use striptease_nexus::{NexusClient, NexusError, RateLimiter};
use tiny_http::{Header, Request, Response, Server};

const KEY: &str = "test-key-123";
const GAME: &str = "skyrimspecialedition";

#[derive(Debug, Clone)]
struct Seen {
    url: String,
    apikey: Option<String>,
    app: Option<String>,
    agent: Option<String>,
    range: Option<String>,
}

struct Mock {
    base: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    premium: Arc<AtomicBool>,
    /// Where download links point instead of the mock's own CDN (see [`Mock::stall`]).
    cdn: Arc<Mutex<Option<String>>>,
    hourly_left: Arc<AtomicUsize>,
}

fn file_bytes() -> Vec<u8> {
    (0..300_000u32).map(|i| (i * 7 % 251) as u8).collect()
}

fn header(r: &Request, name: &str) -> Option<String> {
    r.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn json(body: &str, hourly: usize) -> Response<std::io::Cursor<Vec<u8>>> {
    Response::from_string(body)
        .with_header(Header::from_bytes("Content-Type", "application/json").unwrap())
        .with_header(Header::from_bytes("X-RL-Daily-Limit", "20000").unwrap())
        .with_header(Header::from_bytes("X-RL-Daily-Remaining", "0").unwrap())
        .with_header(Header::from_bytes("X-RL-Hourly-Limit", "500").unwrap())
        .with_header(Header::from_bytes("X-RL-Hourly-Remaining", hourly.to_string()).unwrap())
        .with_header(Header::from_bytes("X-RL-Hourly-Reset", "2026-12-06T13:00:00+00:00").unwrap())
}

fn start() -> Mock {
    let server = Server::http("127.0.0.1:0").unwrap();
    let base = format!("http://{}", server.server_addr().to_ip().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let premium = Arc::new(AtomicBool::new(true));
    let cdn = Arc::new(Mutex::new(None::<String>));
    let hourly_left = Arc::new(AtomicUsize::new(400));
    let m = Mock {
        base: base.clone(),
        seen: seen.clone(),
        premium: premium.clone(),
        cdn: cdn.clone(),
        hourly_left: hourly_left.clone(),
    };
    let server = Arc::new(server);
    for _ in 0..4 {
        let server = server.clone();
        let seen = seen.clone();
        let premium = premium.clone();
        let cdn = cdn.clone();
        let hourly_left = hourly_left.clone();
        let base = base.clone();
        thread::spawn(move || {
            for req in server.incoming_requests() {
                let url = req.url().to_string();
                seen.lock().unwrap().push(Seen {
                    url: url.clone(),
                    apikey: header(&req, "apikey"),
                    app: header(&req, "Application-Name"),
                    agent: header(&req, "User-Agent"),
                    range: header(&req, "Range"),
                });
                if url.starts_with("/cdn/") {
                    serve_file(req);
                    continue;
                }
                let h = hourly_left.load(Ordering::Relaxed);
                if header(&req, "apikey").as_deref() != Some(KEY) {
                    let _ = req.respond(
                        json(r#"{"message":"Please provide a valid API Key"}"#, h)
                            .with_status_code(401),
                    );
                    continue;
                }
                let path = url.split('?').next().unwrap_or("").to_string();
                let query = url
                    .split_once('?')
                    .map(|q| q.1.to_string())
                    .unwrap_or_default();
                let body: (u16, String) = match path.as_str() {
                    "/v1/users/validate.json" => (
                        200,
                        format!(
                            r#"{{"user_id":42,"key":"x","name":"tester","is_premium?":{p},"is_supporter?":false,"is_premium":{p},"is_supporter":false,"email":"","profile_url":""}}"#,
                            p = premium.load(Ordering::Relaxed)
                        ),
                    ),
                    "/v1/games/skyrimspecialedition/mods/100.json" => (
                        200,
                        r#"{"mod_id":100,"name":"Test Mod","summary":"A test","version":"1.2","author":"me","category_id":42,"updated_timestamp":1700000000,"available":true,"status":"published","endorsement":{"endorse_status":"Undecided","timestamp":null,"version":null}}"#.into(),
                    ),
                    "/v1/games/skyrimspecialedition/mods/100/files.json" => (
                        200,
                        r#"{"files":[{"file_id":1,"name":"Test Mod","version":"1.0","category_id":4,"category_name":"OLD_VERSION","file_name":"Test Mod-100-1-0.7z","size_in_bytes":10,"uploaded_timestamp":1},
                                      {"file_id":2,"name":"Test Mod","version":"1.2","category_id":1,"category_name":"MAIN","file_name":"Test Mod-100-1-2.7z","size_in_bytes":300000,"uploaded_timestamp":2}],
                            "file_updates":[{"old_file_id":1,"new_file_id":2,"old_file_name":"a","new_file_name":"b","uploaded_timestamp":2}]}"#.into(),
                    ),
                    "/v1/games/skyrimspecialedition/mods/100/files/2.json" => (
                        200,
                        r#"{"file_id":2,"name":"Test Mod","version":"1.2","category_id":1,"file_name":"Test Mod-100-1-2.7z","size_in_bytes":300000,"uploaded_timestamp":2}"#.into(),
                    ),
                    "/v1/games/skyrimspecialedition/mods/100/changelogs.json" => (
                        200,
                        r#"{"1.1":["Fixed things"],"1.2":["Requires SKSE 2.2.6"]}"#.into(),
                    ),
                    "/v1/games/skyrimspecialedition/mods/updated.json" => (
                        200,
                        r#"[{"mod_id":100,"latest_file_update":1700000000,"latest_mod_activity":1700000001}]"#.into(),
                    ),
                    "/v1/games/skyrimspecialedition/mods/100/files/2/download_link.json" => {
                        let ok = premium.load(Ordering::Relaxed)
                            || (query.contains("key=dlkey") && query.contains("expires="));
                        if ok {
                            let uri = cdn.lock().unwrap().clone().unwrap_or_else(|| {
                                format!("{base}/cdn/Test%20Mod-100-1-2.7z")
                            });
                            (
                                200,
                                format!(
                                    r#"[{{"name":"Nexus Global Content Delivery Network","short_name":"Nexus CDN","URI":"{uri}"}}]"#
                                ),
                            )
                        } else {
                            (403, r#"{"message":"You don't have permission to get download links from the API without visting nexusmods.com - this is for premium users only."}"#.into())
                        }
                    }
                    "/v1/games/skyrimspecialedition/mods/429.json" => {
                        let _ = req.respond(
                            json(r#"{"msg":"Rate limit exceeded"}"#, 0)
                                .with_status_code(429)
                                .with_header(Header::from_bytes("Retry-After", "120").unwrap()),
                        );
                        continue;
                    }
                    "/v1/games/skyrimspecialedition/mods/100/endorse.json" => {
                        (200, r#"{"message":"Updated endorsement status","status":"Endorsed"}"#.into())
                    }
                    _ => (404, r#"{"message":"Not found"}"#.into()),
                };
                let _ = req.respond(json(&body.1, h).with_status_code(body.0));
            }
        });
    }
    m
}

fn serve_file(req: Request) {
    let data = file_bytes();
    let (start, status) = match header(&req, "Range")
        .and_then(|r| r.strip_prefix("bytes=").map(str::to_string))
        .and_then(|r| r.trim_end_matches('-').parse::<usize>().ok())
    {
        Some(s) if s >= data.len() => {
            let _ = req.respond(Response::empty(416).with_header(
                Header::from_bytes("Content-Range", format!("bytes */{}", data.len())).unwrap(),
            ));
            return;
        }
        Some(s) => (s, 206),
        None => (0, 200),
    };
    let mut resp = Response::from_data(data[start..].to_vec()).with_status_code(status);
    if status == 206 {
        resp.add_header(
            Header::from_bytes(
                "Content-Range",
                format!("bytes {start}-{}/{}", data.len() - 1, data.len()),
            )
            .unwrap(),
        );
    }
    let _ = req.respond(resp);
}

/// Bytes a stalled download gets before the CDN stops sending.
const STALL_AT: usize = 32 * 1024;

/// A download that is reliably in the middle of its transfer: the CDN sent the first
/// [`STALL_AT`] bytes and holds the connection open until [`Stall::cut`].
struct Stall {
    cut: mpsc::Sender<()>,
    cdn: thread::JoinHandle<()>,
}

impl Mock {
    /// Points the next download link to a CDN that stalls after [`STALL_AT`] bytes.
    fn stall(&self) -> Stall {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        *self.cdn.lock().unwrap() = Some(format!("http://{addr}/stall/Test%20Mod-100-1-2.7z"));
        let override_url = self.cdn.clone();
        let (cut, cut_rx) = mpsc::channel();
        let cdn = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            while request.read_line(&mut line).unwrap() > 2 {
                line.clear();
            }
            let data = file_bytes();
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
                data.len()
            )
            .unwrap();
            stream.write_all(&data[..STALL_AT]).unwrap();
            stream.flush().unwrap();
            let _ = cut_rx.recv();
            // Later links go to the normal CDN again.
            *override_url.lock().unwrap() = None;
            let _ = stream.shutdown(Shutdown::Both);
        });
        Stall { cut, cdn }
    }
}

impl Stall {
    /// Drops the connection, as a stalled CDN eventually does.
    fn cut(self) {
        let _ = self.cut.send(());
        self.cdn.join().unwrap();
    }
}

fn config(m: &Mock) -> ClientConfig {
    ClientConfig {
        base_url: m.base.clone(),
        ..Default::default()
    }
}

fn client(m: &Mock) -> NexusClient {
    NexusClient::new(config(m), KEY, Arc::new(RateLimiter::new())).unwrap()
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("striptease-nexus-it-{}-{name}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

#[test]
fn validates_with_own_identity() {
    let m = start();
    let c = client(&m);
    let a = c.validate().unwrap();
    assert_eq!(a.name, "tester");
    assert!(a.is_premium);
    let seen = m.seen.lock().unwrap().clone();
    let s = seen.last().unwrap();
    assert_eq!(s.apikey.as_deref(), Some(KEY));
    assert_eq!(s.app.as_deref(), Some("STRIPTEASE"));
    let agent = s.agent.clone().unwrap();
    assert!(agent.starts_with("STRIPTEASE/"), "{agent}");
    assert!(!agent.to_lowercase().contains("mod organizer") && !agent.contains("MO2"));
    // Rate limits come from the headers.
    let r = c.limiter().snapshot();
    assert_eq!(r.hourly_remaining, Some(400));
    assert_eq!(r.daily_limit, Some(20000));

    let bad = NexusClient::new(config(&m), "wrong", Arc::new(RateLimiter::new())).unwrap();
    assert!(matches!(bad.validate(), Err(NexusError::InvalidKey)));
}

#[test]
fn reads_mod_files_changelogs_and_updates() {
    let m = start();
    let c = client(&m);
    let info = c.mod_info(GAME, 100, true).unwrap();
    assert_eq!(info.version, "1.2");
    assert_eq!(info.endorsement.unwrap().endorse_status, "Undecided");
    let files = c.mod_files(GAME, 100, false).unwrap();
    assert_eq!(files.files.len(), 2);
    let cands = striptease_nexus::update::replacements(&files, &[1]).candidates;
    assert_eq!(cands[0].file.file_id, 2);
    let log = c.changelogs(GAME, 100).unwrap();
    let ex = striptease_nexus::update::changelog_between(&log, "1.0", "1.2");
    assert_eq!(ex.len(), 2);
    assert!(striptease_nexus::update::hints(&ex).skse);
    let upd = c.updated_mods(GAME, "1w").unwrap();
    assert_eq!(upd[0].mod_id, 100);
    assert!(matches!(
        c.mod_info(GAME, 999, true),
        Err(NexusError::NotFound)
    ));
    assert_eq!(c.endorse(GAME, 100, "1.2", true).unwrap(), "Endorsed");
}

#[test]
fn respects_rate_limits() {
    let m = start();
    let c = client(&m);
    m.hourly_left.store(5, Ordering::Relaxed);
    c.validate().unwrap();
    // Background requests stop at the reserve; manual ones may use it.
    let before = m.seen.lock().unwrap().len();
    assert!(matches!(
        c.updated_mods(GAME, "1d"),
        Err(NexusError::RateLimited(_))
    ));
    assert_eq!(m.seen.lock().unwrap().len(), before, "nothing was sent");
    assert!(c.mod_info(GAME, 100, true).is_ok());
    // A 429 blocks everything until the reset.
    m.hourly_left.store(400, Ordering::Relaxed);
    assert!(matches!(
        c.mod_info(GAME, 429, true),
        Err(NexusError::RateLimited(_))
    ));
    assert!(c.limiter().snapshot().blocked_until.is_some());
    let before = m.seen.lock().unwrap().len();
    assert!(matches!(c.validate(), Err(NexusError::RateLimited(_))));
    assert_eq!(m.seen.lock().unwrap().len(), before);
}

#[test]
fn refuses_plain_http_to_remote_hosts() {
    let cfg = ClientConfig {
        base_url: "http://api.nexusmods.com".into(),
        ..Default::default()
    };
    assert!(matches!(
        NexusClient::new(cfg, KEY, Arc::new(RateLimiter::new())),
        Err(NexusError::Insecure(_))
    ));
}

/// Resolver like the app's: premium → API link, free → needs the NXM key.
struct TestResolver {
    client: NexusClient,
    premium: bool,
}

impl Resolver for TestResolver {
    fn resolve(&self, item: &Item) -> striptease_nexus::Result<Resolved> {
        let nxm = match (&item.nxm_key, item.nxm_expires) {
            (Some(k), Some(e)) => Some((k.as_str(), e)),
            _ => None,
        };
        if !self.premium && nxm.is_none() {
            return Err(NexusError::PremiumRequired("needs NXM".into()));
        }
        let f = self
            .client
            .file_info(&item.game, item.info.mod_id, item.info.file_id)?;
        let links =
            self.client
                .download_links(&item.game, item.info.mod_id, item.info.file_id, nxm)?;
        Ok(Resolved {
            url: links[0].uri.clone(),
            file_name: f.file_name.clone(),
            info: DownloadInfo {
                game_name: "SkyrimSE".into(),
                mod_id: item.info.mod_id,
                file_id: item.info.file_id,
                mod_name: "Test Mod".into(),
                name: f.name,
                version: f.version,
                file_category: f.category_id,
                category: 42,
                description: String::new(),
            },
        })
    }
}

fn request(dir: &std::path::Path, nxm: Option<(String, i64)>) -> NewDownload {
    NewDownload {
        dir: dir.to_path_buf(),
        game: GAME.into(),
        info: DownloadInfo {
            mod_id: 100,
            file_id: 2,
            ..Default::default()
        },
        nxm,
        purpose: "test".into(),
        page_url: String::new(),
        listed_name: None,
    }
}

#[test]
fn premium_download_with_meta_and_md5() {
    let m = start();
    let dir = tmp("premium");
    let state = dir.join("queue.json");
    let q = Manager::new(Some(state.clone()), download_agent(&config(&m)));
    q.set_resolver(Some(Arc::new(TestResolver {
        client: client(&m),
        premium: true,
    })));
    let id = q.add(request(&dir, None));
    let v = q.wait(id, Duration::from_secs(20)).unwrap();
    assert_eq!(v.item.status, Status::Done, "{:?}", v.item.error);
    let file = dir.join("Test Mod-100-1-2.7z");
    assert_eq!(fs::read(&file).unwrap(), file_bytes());
    assert_eq!(
        v.item.md5.as_deref(),
        Some(md5_file(&file).unwrap().as_str())
    );
    let meta = fs::read_to_string(meta_path(&file)).unwrap();
    assert!(
        meta.contains("modID=100") && meta.contains("fileID=2") && meta.contains("version=1.2")
    );
    // The CDN never sees the API key.
    let seen = m.seen.lock().unwrap().clone();
    let cdn: Vec<&Seen> = seen.iter().filter(|s| s.url.starts_with("/cdn/")).collect();
    assert!(!cdn.is_empty());
    assert!(cdn.iter().all(|s| s.apikey.is_none()));
    // The queue was saved.
    let saved = fs::read_to_string(&state).unwrap();
    assert!(saved.contains("\"done\""));
    // A second download of the same file gets a new name.
    let id2 = q.add(request(&dir, None));
    assert_ne!(id, id2);
    let v2 = q.wait(id2, Duration::from_secs(20)).unwrap();
    assert_eq!(v2.item.file_name, "Test Mod-100-1-2 (2).7z");
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn pause_resume_and_restart_continue_the_file() {
    let m = start();
    let stall = m.stall();
    let dir = tmp("resume");
    let state = dir.join("queue.json");
    let id;
    {
        let q = Manager::new(Some(state.clone()), download_agent(&config(&m)));
        q.set_resolver(Some(Arc::new(TestResolver {
            client: client(&m),
            premium: true,
        })));
        id = q.add(request(&dir, None));
        // Pause while the CDN stalls in the middle of the file.
        let v = q
            .wait_for_bytes(id, STALL_AT as u64, Duration::from_secs(10))
            .unwrap();
        assert_eq!(v.item.bytes, STALL_AT as u64);
        q.pause(id).unwrap();
        stall.cut();
        let v = q.wait(id, Duration::from_secs(10)).unwrap();
        assert_eq!(v.item.status, Status::Paused);
        assert_eq!(v.item.bytes, STALL_AT as u64);
        let part = dir.join("Test Mod-100-1-2.7z.unfinished");
        assert!(part.is_file());
    }
    // "Restart": a new manager from the saved queue continues with a range request.
    let q = Manager::new(Some(state.clone()), download_agent(&config(&m)));
    assert_eq!(q.get(id).unwrap().item.status, Status::Paused);
    q.set_resolver(Some(Arc::new(TestResolver {
        client: client(&m),
        premium: true,
    })));
    q.resume(id).unwrap();
    let v = q.wait(id, Duration::from_secs(20)).unwrap();
    assert_eq!(v.item.status, Status::Done, "{:?}", v.item.error);
    assert_eq!(
        fs::read(dir.join("Test Mod-100-1-2.7z")).unwrap(),
        file_bytes()
    );
    // The next start does not carry the finished item over.
    assert!(
        Manager::new(Some(state), download_agent(&config(&m)))
            .get(id)
            .is_none()
    );
    let ranges: Vec<String> = m
        .seen
        .lock()
        .unwrap()
        .iter()
        .filter_map(|s| s.range.clone())
        .collect();
    assert!(
        !ranges.is_empty(),
        "the second request continued with a range"
    );
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn free_account_waits_for_the_nxm_link() {
    let m = start();
    m.premium.store(false, Ordering::Relaxed);
    let dir = tmp("free");
    let q = Manager::new(None, download_agent(&config(&m)));
    q.set_resolver(Some(Arc::new(TestResolver {
        client: client(&m),
        premium: false,
    })));
    let id = q.add(request(&dir, None));
    let v = q.wait(id, Duration::from_secs(10)).unwrap();
    assert_eq!(v.item.status, Status::WaitingForNxm);
    // The user clicks "Mod Manager Download": the same item continues with the key.
    let link = striptease_nexus::NxmLink::parse(
        "nxm://skyrimspecialedition/mods/100/files/2?key=dlkey&expires=4102444800&user_id=42",
    )
    .unwrap();
    let auth = link.auth(0).map(|(k, e)| (k.to_string(), e));
    let id2 = q.add(request(&dir, auth));
    assert_eq!(id, id2);
    let v = q.wait(id, Duration::from_secs(20)).unwrap();
    assert_eq!(v.item.status, Status::Done, "{:?}", v.item.error);
    let urls: HashMap<String, usize> =
        m.seen
            .lock()
            .unwrap()
            .iter()
            .fold(HashMap::new(), |mut acc, s| {
                *acc.entry(s.url.split('?').next().unwrap().to_string())
                    .or_default() += 1;
                acc
            });
    assert!(
        urls.contains_key("/v1/games/skyrimspecialedition/mods/100/files/2/download_link.json")
    );
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn cancel_deletes_the_partial_file() {
    let m = start();
    let stall = m.stall();
    let dir = tmp("cancel");
    let q = Manager::new(None, download_agent(&config(&m)));
    q.set_resolver(Some(Arc::new(TestResolver {
        client: client(&m),
        premium: true,
    })));
    let id = q.add(request(&dir, None));
    q.wait_for_bytes(id, STALL_AT as u64, Duration::from_secs(10))
        .unwrap();
    assert!(dir.join("Test Mod-100-1-2.7z.unfinished").exists());
    q.cancel(id).unwrap();
    stall.cut();
    let v = q.wait(id, Duration::from_secs(10)).unwrap();
    assert_eq!(v.item.status, Status::Cancelled);
    assert!(!dir.join("Test Mod-100-1-2.7z.unfinished").exists());
    assert!(!dir.join("Test Mod-100-1-2.7z").exists());
    q.clear_finished(None);
    assert!(q.list().is_empty());
    fs::remove_dir_all(&dir).unwrap();
}
