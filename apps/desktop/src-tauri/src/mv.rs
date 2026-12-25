//! 本地 MV 代理。
//!
//! B 站视频 CDN 对非 bilibili 的 Referer 返回 403，而页面里的 `<video>` 无法自定义
//! Referer。所以视频字节必须由本机代理转发：它补上 Referer，把 Range 原样
//! 传下去，再把 206 响应流回 webview。
//!
//! 只转发引擎铸过票的地址。前端拿到的是不透明句柄，既造不出远端地址，
//! 也没法把这个端口当任意代理用。

use bilimusic_core::engine::Engine;
use bilimusic_core::tickets::Payload;
use reqwest::{header, StatusCode};
use std::io::{self, Read};
#[cfg(any(debug_assertions, feature = "fault-injection"))]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};
use tokio::time::timeout;

/// 故障注入：接下来 N 条分片请求直接回 403。
///
/// 降档重试只有在 CDN 真的拒了某一档时才触发，而这种拒绝是偶发的，
/// 没法靠「等它自己出现」来验证。这个计数只在显式设置时非零，
/// 平时恒为 0，不改变正常行为。
#[cfg(any(debug_assertions, feature = "fault-injection"))]
static FAIL_NEXT: AtomicUsize = AtomicUsize::new(0);

/// 让接下来 `count` 条分片请求返回 403，用于验证降档。
#[cfg(any(debug_assertions, feature = "fault-injection"))]
pub fn fail_next_streams(count: usize) {
    FAIL_NEXT.store(count, Ordering::SeqCst);
}

/// 启动时读 `BILIMUSIC_FAIL_STREAMS`。
///
/// 这是验证降档的唯一办法——CDN 拒分片是偶发的，不注入就永远等不到。
/// 不设这个变量时行为完全不变。
#[cfg(any(debug_assertions, feature = "fault-injection"))]
pub fn apply_env_failures() {
    if let Ok(raw) = std::env::var("BILIMUSIC_FAIL_STREAMS") {
        if let Ok(n) = raw.trim().parse::<usize>() {
            fail_next_streams(n);
        }
    }
}

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// 从请求行里取出 `/m/<handle>` 的句柄。
fn handle_of(request_line: &str) -> Option<&str> {
    let path = request_line.split_whitespace().nth(1)?;
    path.strip_prefix("/m/").filter(|h| !h.is_empty())
}

const MAX_CONNECTIONS: usize = 64;
const SOCKET_TIMEOUT: Duration = Duration::from_secs(10);
const UPSTREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_HEADER_LINES: usize = 64;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const PRELOAD_CHUNK_BYTES: usize = 64 * 1024;
const PRELOAD_QUEUE_DEPTH: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Method {
    Get,
    Head,
    Options,
    Other,
}

struct Request {
    method: Method,
    ticket: Option<String>,
    range: Option<String>,
    origin: Option<String>,
}

fn is_allowed_origin(origin: &str) -> bool {
    if matches!(
        origin,
        "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
    ) {
        return true;
    }
    #[cfg(any(debug_assertions, test))]
    if matches!(origin, "http://127.0.0.1:1420" | "http://localhost:1420") {
        return true;
    }
    false
}

enum ReadRequest {
    Ok(Request),
    BadRequest,
    HeadersTooLarge,
}

async fn read_bounded_line<'a>(
    reader: &mut BufReader<&mut (impl AsyncRead + Unpin)>,
    remaining: &mut usize,
    raw: &'a mut Vec<u8>,
) -> io::Result<Option<&'a str>> {
    raw.clear();
    loop {
        let chunk = reader.fill_buf().await?;
        if chunk.is_empty() {
            break;
        }
        let newline = chunk.iter().position(|&b| b == b'\n');
        let take = newline.map(|pos| pos + 1).unwrap_or(chunk.len());
        if take > *remaining {
            return Ok(None);
        }
        raw.extend_from_slice(&chunk[..take]);
        reader.consume(take);
        *remaining -= take;
        if newline.is_some() {
            break;
        }
    }
    let line = std::str::from_utf8(raw)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "请求头不是合法 UTF-8"))?;
    Ok(Some(line))
}

async fn read_request(stream: &mut (impl AsyncRead + Unpin)) -> io::Result<ReadRequest> {
    let mut reader = BufReader::new(stream);
    let mut remaining = MAX_HEADER_BYTES;
    let mut raw = Vec::with_capacity(128);
    let Some(first_line) = read_bounded_line(&mut reader, &mut remaining, &mut raw).await? else {
        return Ok(ReadRequest::HeadersTooLarge);
    };
    if !first_line.ends_with('\n') {
        return Ok(ReadRequest::BadRequest);
    }
    let mut parts = first_line.split_whitespace();
    let Some(raw_method) = parts.next() else {
        return Ok(ReadRequest::BadRequest);
    };
    if parts.next().is_none() {
        return Ok(ReadRequest::BadRequest);
    }
    let method = match raw_method {
        "GET" => Method::Get,
        "HEAD" => Method::Head,
        "OPTIONS" => Method::Options,
        _ => Method::Other,
    };
    let ticket = handle_of(first_line).map(str::to_owned);
    let mut range = None;
    let mut origin = None;
    let mut lines = 0usize;
    loop {
        let Some(line) = read_bounded_line(&mut reader, &mut remaining, &mut raw).await? else {
            return Ok(ReadRequest::HeadersTooLarge);
        };
        if line.is_empty() {
            return Ok(ReadRequest::BadRequest);
        }
        if line == "\r\n" || line == "\n" {
            break;
        }
        lines += 1;
        if lines > MAX_HEADER_LINES {
            return Ok(ReadRequest::HeadersTooLarge);
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_owned());
            } else if name.eq_ignore_ascii_case("origin") {
                if origin.is_some() {
                    return Ok(ReadRequest::BadRequest);
                }
                origin = Some(value.trim().to_owned());
            }
        }
    }
    if method != Method::Options && method != Method::Other && ticket.is_none() {
        return Ok(ReadRequest::BadRequest);
    }
    Ok(ReadRequest::Ok(Request {
        method,
        ticket,
        range,
        origin,
    }))
}

struct Connection<Stream> {
    stream: Stream,
    idle_timeout: Duration,
    permit: Arc<OwnedSemaphorePermit>,
}

impl<Stream: AsyncRead + AsyncWrite + Unpin> Connection<Stream> {
    async fn write(&mut self, bytes: &[u8]) -> io::Result<()> {
        timeout(self.idle_timeout, self.stream.write_all(bytes)).await?
    }

    async fn status(&mut self, status: StatusCode, cors_origin: Option<&str>) -> io::Result<()> {
        let head = format!(
            "{}content-length: 0\r\n\r\n",
            response_head(status, cors_origin)
        );
        self.write(head.as_bytes()).await
    }

    async fn status_with_headers(
        &mut self,
        status: StatusCode,
        cors_origin: Option<&str>,
        extra: &str,
    ) -> io::Result<()> {
        let len_header = if status == StatusCode::NO_CONTENT || status.is_informational() {
            ""
        } else {
            "content-length: 0\r\n"
        };
        let head = format!(
            "{}{extra}{len_header}\r\n",
            response_head(status, cors_origin)
        );
        self.write(head.as_bytes()).await
    }

    async fn write_preloaded_range(
        &mut self,
        (start, end, total, mut body): (u64, u64, u64, impl Read + Send + 'static),
        head_only: bool,
        cors_origin: Option<&str>,
    ) -> io::Result<()> {
        let head = format!(
            "{}content-type: video/mp4\r\ncontent-length: {}\r\ncontent-range: bytes {start}-{end}/{total}\r\naccept-ranges: bytes\r\n\r\n",
            response_head(StatusCode::PARTIAL_CONTENT, cors_origin),
            end - start + 1,
        );
        if head_only {
            return self.write(head.as_bytes()).await;
        }
        let (chunks, mut reader) = mpsc::channel::<io::Result<(Vec<u8>, usize)>>(PRELOAD_QUEUE_DEPTH);
        let (recycle_tx, mut recycle_rx) = mpsc::channel::<Vec<u8>>(PRELOAD_QUEUE_DEPTH);
        let permit = self.permit.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            loop {
                let mut chunk = recycle_rx
                    .try_recv()
                    .unwrap_or_else(|_| vec![0; PRELOAD_CHUNK_BYTES]);
                match body.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if chunks.blocking_send(Ok((chunk, n))).is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        let _ = chunks.blocking_send(Err(error));
                        break;
                    }
                }
            }
        });
        // 响应头和缓存字节先发出，后续读失败时只能结束这次 206。
        self.write(head.as_bytes()).await?;
        while let Some(chunk) = reader.recv().await {
            let (buf, len) = chunk?;
            self.write(&buf[..len]).await?;
            let _ = recycle_tx.try_send(buf);
        }
        Ok(())
    }

    async fn handle(mut self, engine: &Engine, upstream: &UpstreamClients) -> io::Result<()> {
        let request = match timeout(self.idle_timeout, read_request(&mut self.stream)).await {
            Ok(Ok(ReadRequest::Ok(request))) => request,
            Ok(Ok(ReadRequest::BadRequest)) => {
                return self.status(StatusCode::BAD_REQUEST, None).await;
            }
            Ok(Ok(ReadRequest::HeadersTooLarge)) => {
                return self
                    .status(StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE, None)
                    .await;
            }
            Ok(Err(error)) => return Err(error),
            Err(_) => return self.status(StatusCode::REQUEST_TIMEOUT, None).await,
        };
        let cors_origin = match request.origin.as_deref() {
            Some(origin) if is_allowed_origin(origin) => Some(origin),
            Some(_) => return self.status(StatusCode::FORBIDDEN, None).await,
            None => None,
        };
        if request.method == Method::Options {
            return self
                .status_with_headers(
                    StatusCode::NO_CONTENT,
                    cors_origin,
                    "access-control-allow-methods: GET, HEAD, OPTIONS\r\naccess-control-allow-headers: Range\r\n",
                )
                .await;
        }
        if request.method == Method::Other {
            return self
                .status_with_headers(
                    StatusCode::METHOD_NOT_ALLOWED,
                    cors_origin,
                    "allow: GET, HEAD, OPTIONS\r\n",
                )
                .await;
        }
        let head_only = request.method == Method::Head;
        let Some(ticket) = request.ticket.as_deref() else {
            return self.status(StatusCode::BAD_REQUEST, cors_origin).await;
        };
        let Some(payload) = engine.redeem_stream(ticket) else {
            return self.status(StatusCode::NOT_FOUND, cors_origin).await;
        };
        let target = match payload {
            Payload::Doc(xml) => {
                let head = format!(
                    "{}content-type: application/dash+xml\r\ncontent-length: {}\r\n\r\n",
                    response_head(StatusCode::OK, cors_origin),
                    xml.len()
                );
                self.write(head.as_bytes()).await?;
                if head_only {
                    return Ok(());
                }
                return self.write(xml.as_bytes()).await;
            }
            Payload::Url(url) => url,
        };
        #[cfg(any(debug_assertions, feature = "fault-injection"))]
        {
            // try_update requires Rust 1.95.
            #[allow(deprecated)]
            let fail = FAIL_NEXT.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
            if fail.is_ok() {
                return self.status(StatusCode::FORBIDDEN, cors_origin).await;
            }
        }
        if let Some(range) = request
            .range
            .as_deref()
            .and_then(|range| engine.preloaded_video_range(&upstream.preloaded, &target, range))
        {
            return self
                .write_preloaded_range(range, head_only, cors_origin)
                .await;
        }

        let mut upstream = if head_only {
            upstream.streaming.head(target)
        } else {
            upstream.streaming.get(target)
        }
        .header(header::USER_AGENT, UA)
        .header(header::REFERER, "https://www.bilibili.com/")
        .header(header::ORIGIN, "https://www.bilibili.com");
        if let Some(range) = request.range {
            upstream = upstream.header(header::RANGE, range);
        }
        let mut response = match upstream.send().await {
            Ok(response) => response,
            Err(error) => return self.status(gateway_status(&error), cors_origin).await,
        };
        let first = if head_only {
            None
        } else {
            match response.chunk().await {
                Ok(first) => first,
                Err(error) => return self.status(gateway_status(&error), cors_origin).await,
            }
        };
        let mut head = response_head(response.status(), cors_origin);
        for name in [
            "content-type",
            "content-length",
            "content-range",
            "accept-ranges",
        ] {
            if let Some(value) = response
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
            {
                head.push_str(name);
                head.push_str(": ");
                head.push_str(value);
                head.push_str("\r\n");
            }
        }
        head.push_str("\r\n");
        self.write(head.as_bytes()).await?;
        if head_only {
            return Ok(());
        }
        if let Some(chunk) = first {
            self.write(&chunk).await?;
        }
        while let Some(chunk) = response.chunk().await.map_err(io::Error::other)? {
            self.write(&chunk).await?;
        }
        Ok(())
    }
}

fn response_head(status: StatusCode, cors_origin: Option<&str>) -> String {
    use std::fmt::Write;
    let mut head = String::with_capacity(256);
    let _ = write!(
        head,
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("Unknown")
    );
    if let Some(origin) = cors_origin {
        head.push_str("access-control-allow-origin: ");
        head.push_str(origin);
        head.push_str("\r\n");
    }
    head.push_str(
        "vary: Origin\r\naccess-control-expose-headers: content-length, content-range, accept-ranges\r\nconnection: close\r\n",
    );
    head
}

fn gateway_status(error: &reqwest::Error) -> StatusCode {
    if error.is_timeout() {
        StatusCode::GATEWAY_TIMEOUT
    } else {
        StatusCode::BAD_GATEWAY
    }
}

#[derive(Clone)]
struct UpstreamClients {
    streaming: reqwest::Client,
    preloaded: reqwest::blocking::Client,
}

impl UpstreamClients {
    fn new(read_timeout: Duration) -> io::Result<Self> {
        let (streaming, preloaded) = std::thread::scope(|scope| {
            let preloaded_task = scope.spawn(|| {
                reqwest::blocking::Client::builder()
                    .connect_timeout(Duration::from_secs(5))
                    // 阻塞客户端给等待响应头和每次读取分别计时。
                    .timeout(read_timeout)
                    .pool_max_idle_per_host(16)
                    .tcp_nodelay(true)
                    .no_gzip()
                    .redirect(bilimusic_core::safe_media_redirect_policy())
                    .build()
                    .map_err(io::Error::other)
            });
            let streaming = reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .read_timeout(read_timeout)
                .pool_max_idle_per_host(16)
                .tcp_nodelay(true)
                .no_gzip()
                .redirect(bilimusic_core::safe_media_redirect_policy())
                .build()
                .map_err(io::Error::other);
            let preloaded = preloaded_task
                .join()
                .unwrap_or_else(|_| Err(io::Error::other("初始化预加载 HTTP 客户端线程崩溃")));
            (streaming, preloaded)
        });
        Ok(Self {
            streaming: streaming?,
            preloaded: preloaded?,
        })
    }
}

fn is_transient_accept_error(error: &io::Error) -> bool {
    if matches!(
        error.kind(),
        io::ErrorKind::ConnectionRefused
            | io::ErrorKind::ConnectionAborted
            | io::ErrorKind::ConnectionReset
            | io::ErrorKind::Interrupted
            | io::ErrorKind::WouldBlock
    ) {
        return true;
    }
    #[cfg(unix)]
    if let Some(code) = error.raw_os_error() {
        // EMFILE / ENFILE / ENOBUFS / ENOMEM 均为可恢复的瞬时资源压力
        #[cfg(target_os = "macos")]
        const TRANSIENT_ERRNO: &[i32] = &[24, 23, 55, 12];
        #[cfg(not(target_os = "macos"))]
        const TRANSIENT_ERRNO: &[i32] = &[24, 23, 105, 12];
        return TRANSIENT_ERRNO.contains(&code);
    }
    false
}

async fn accept_resilient<F, Fut>(
    connections: &Arc<Semaphore>,
    mut accept_once: F,
) -> io::Result<(tokio::net::TcpStream, tokio::sync::OwnedSemaphorePermit)>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = io::Result<(tokio::net::TcpStream, std::net::SocketAddr)>>,
{
    loop {
        let permit = connections
            .clone()
            .acquire_owned()
            .await
            .map_err(io::Error::other)?;
        match accept_once().await {
            Ok((stream, _)) => return Ok((stream, permit)),
            Err(error) if is_transient_accept_error(&error) => {
                drop(permit);
                eprintln!("MV 代理接收连接失败：{error}");
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => {
                drop(permit);
                return Err(error);
            }
        }
    }
}

async fn serve(
    listener: TcpListener,
    engine: Arc<Engine>,
    upstream: UpstreamClients,
    max_connections: usize,
    socket_timeout: Duration,
) -> io::Result<()> {
    let connections = Arc::new(Semaphore::new(max_connections));
    loop {
        let (stream, permit) = accept_resilient(&connections, || listener.accept()).await?;
        let _ = stream.set_nodelay(true);
        let engine = engine.clone();
        let upstream = upstream.clone();
        tokio::spawn(async move {
            let connection = Connection {
                stream,
                idle_timeout: socket_timeout,
                permit: Arc::new(permit),
            };
            let _ = connection.handle(&engine, &upstream).await;
        });
    }
}

/// 在 127.0.0.1 的随机端口上起代理，返回端口号。
pub fn spawn(engine: Arc<Engine>) -> io::Result<u16> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    listener.set_nonblocking(true)?;
    let upstream = UpstreamClients::new(UPSTREAM_IDLE_TIMEOUT)?;
    let runtime = tauri::async_runtime::handle();
    let _guard = runtime.inner().enter();
    let listener = TcpListener::from_std(listener)?;
    runtime.spawn(async move {
        if let Err(error) = serve(listener, engine, upstream, MAX_CONNECTIONS, SOCKET_TIMEOUT).await
        {
            eprintln!("MV 代理已停止：{error}");
        }
    });
    Ok(port)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpStream;

    pub(crate) fn test_engine() -> (Arc<Engine>, std::path::PathBuf) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-network-{}-{}-{id}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        std::fs::create_dir(&dir).unwrap();
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        (engine, dir)
    }

    async fn request(proxy: std::net::SocketAddr, ticket: &str) -> TcpStream {
        let mut stream = TcpStream::connect(proxy).await.unwrap();
        stream
            .write_all(format!("GET /m/{ticket} HTTP/1.1\r\nRange: bytes=0-9\r\n\r\n").as_bytes())
            .await
            .unwrap();
        stream
    }

    async fn response(mut stream: TcpStream) -> String {
        let mut body = String::new();
        timeout(Duration::from_secs(75), stream.read_to_string(&mut body))
            .await
            .unwrap()
            .unwrap();
        body
    }

    async fn bind() -> (TcpListener, std::net::SocketAddr) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        (listener, addr)
    }

    async fn upstream_client(read_timeout: Duration) -> UpstreamClients {
        tokio::task::spawn_blocking(move || UpstreamClients::new(read_timeout).unwrap())
            .await
            .unwrap()
    }

    async fn teardown_server(
        server: tokio::task::JoinHandle<io::Result<()>>,
        engine: Arc<Engine>,
        dir: std::path::PathBuf,
    ) {
        server.abort();
        let _ = server.await;
        timeout(Duration::from_secs(5), async {
            while Arc::strong_count(&engine) > 1 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("代理连接任务未结束");
        drop(engine);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 半开代理连接读超时后续请求成功() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            let (listener, proxy) = bind().await;
            let mut hanging = TcpStream::connect(proxy).await.unwrap();
            hanging.write_all(b"GET /m/").await.unwrap();
            let ready = request(proxy, &engine.mint_doc("<MPD/>")).await;
            let server = tokio::spawn(serve(
                listener,
                engine.clone(),
                upstream_client(UPSTREAM_IDLE_TIMEOUT).await,
                1,
                Duration::from_millis(250),
            ));

            assert!(response(hanging)
                .await
                .starts_with("HTTP/1.1 408 Request Timeout"));
            let ready = response(ready).await;
            assert!(ready.starts_with("HTTP/1.1 200 OK"));
            assert!(ready.ends_with("<MPD/>"));

            teardown_server(server, engine, dir).await;
        });
    }

    #[test]
    fn 不读取响应的本地连接写入超时后释放名额() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            let upstream = upstream_client(UPSTREAM_IDLE_TIMEOUT).await;
            let capacity = 256;
            let (mut client, stream) = tokio::io::duplex(capacity);
            let slots = Arc::new(Semaphore::new(1));
            let permit = slots.clone().acquire_owned().await.unwrap();
            let connection = Connection {
                stream,
                idle_timeout: Duration::from_millis(50),
                permit: Arc::new(permit),
            };
            let size = 1024;
            let xml = "x".repeat(size);
            let ticket = engine.mint_doc(xml.clone());
            client
                .write_all(format!("GET /m/{ticket} HTTP/1.1\r\n\r\n").as_bytes())
                .await
                .unwrap();

            let error = timeout(Duration::from_secs(5), connection.handle(&engine, &upstream))
                .await
                .expect("代理写入任务未结束")
                .unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::TimedOut);
            assert_eq!(slots.available_permits(), 1);

            let mut partial = String::new();
            client.read_to_string(&mut partial).await.unwrap();
            assert_eq!(partial.len(), capacity);
            let (head, body) = partial.split_once("\r\n\r\n").unwrap();
            assert!(head.starts_with("HTTP/1.1 200 OK"));
            assert!(head.ends_with(&format!("content-length: {size}")));
            assert!(!body.is_empty() && xml.starts_with(body));
            drop(engine);
            std::fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn 上游拒绝连接时返回_502() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            let (listener, proxy) = bind().await;
            let server = tokio::spawn(serve(
                listener,
                engine.clone(),
                upstream_client(UPSTREAM_IDLE_TIMEOUT).await,
                MAX_CONNECTIONS,
                SOCKET_TIMEOUT,
            ));
            let (listener, origin) = bind().await;
            drop(listener);
            let failed = engine.mint_stream(format!("http://{origin}/refused"));
            let mut stream = TcpStream::connect(proxy).await.unwrap();
            stream
                .write_all(
                    format!(
                        "GET /m/{failed} HTTP/1.1\r\nOrigin: tauri://localhost\r\nRange: bytes=0-9\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            let bad_gateway = response(stream).await;
            assert!(
                bad_gateway.starts_with("HTTP/1.1 502 Bad Gateway"),
                "{bad_gateway}"
            );
            assert!(bad_gateway.contains("access-control-allow-origin: tauri://localhost"));
            assert!(bad_gateway.contains("vary: Origin"));
            assert!(!bad_gateway.contains("access-control-allow-origin: *"));
            teardown_server(server, engine, dir).await;
        });
    }

    #[test]
    fn 代理只放行白名单_origin_并拒绝非法跨源() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            let (listener, proxy) = bind().await;
            let server = tokio::spawn(serve(
                listener,
                engine.clone(),
                upstream_client(UPSTREAM_IDLE_TIMEOUT).await,
                MAX_CONNECTIONS,
                SOCKET_TIMEOUT,
            ));
            let send_raw = |raw: String| async move {
                let mut stream = TcpStream::connect(proxy).await.unwrap();
                stream.write_all(raw.as_bytes()).await.unwrap();
                response(stream).await
            };
            let ticket = engine.mint_doc("<MPD/>");

            let allowed = send_raw(format!(
                "GET /m/{ticket} HTTP/1.1\r\nOrigin: tauri://localhost\r\n\r\n"
            ))
            .await;
            assert!(allowed.starts_with("HTTP/1.1 200 OK"), "{allowed}");
            assert!(allowed.contains("access-control-allow-origin: tauri://localhost"));
            assert!(allowed.contains("vary: Origin"));
            assert!(!allowed.contains("access-control-allow-origin: *"));

            let evil_get = send_raw(format!(
                "GET /m/{ticket} HTTP/1.1\r\nOrigin: https://evil.example\r\n\r\n"
            ))
            .await;
            assert!(evil_get.starts_with("HTTP/1.1 403 Forbidden"), "{evil_get}");
            assert!(!evil_get.contains("access-control-allow-origin:"));

            let evil_opt = send_raw(format!(
                "OPTIONS /m/{ticket} HTTP/1.1\r\nOrigin: https://evil.example\r\n\r\n"
            ))
            .await;
            assert!(evil_opt.starts_with("HTTP/1.1 403 Forbidden"), "{evil_opt}");
            assert!(!evil_opt.contains("access-control-allow-origin:"));

            let dup_origin = send_raw(format!(
                "GET /m/{ticket} HTTP/1.1\r\nOrigin: https://evil.example\r\nOrigin: tauri://localhost\r\n\r\n"
            ))
            .await;
            assert!(dup_origin.starts_with("HTTP/1.1 400 Bad Request"), "{dup_origin}");
            assert!(!dup_origin.contains("access-control-allow-origin:"));

            teardown_server(server, engine, dir).await;
        });
    }

    #[test]
    fn 上游响应头或首字节空闲时返回_504() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            let (listener, proxy) = bind().await;
            let server = tokio::spawn(serve(
                listener,
                engine.clone(),
                upstream_client(Duration::from_millis(150)).await,
                MAX_CONNECTIONS,
                SOCKET_TIMEOUT,
            ));
            for send_head in [false, true] {
                let (upstream, origin) = bind().await;
                let idle = tokio::spawn(async move {
                    let (mut stream, _) = upstream.accept().await.unwrap();
                    stream.read(&mut [0; 1024]).await.unwrap();
                    if send_head {
                        stream
                            .write_all(
                                b"HTTP/1.1 206 Partial Content\r\nContent-Length: 10\r\n\r\n",
                            )
                            .await
                            .unwrap();
                    }
                    std::future::pending::<()>().await;
                });
                let ticket = engine.mint_stream(format!("http://{origin}/idle"));
                let gateway_timeout = response(request(proxy, &ticket).await).await;
                assert!(gateway_timeout.starts_with("HTTP/1.1 504 Gateway Timeout"));
                idle.abort();
            }

            teardown_server(server, engine, dir).await;
        });
    }

    #[test]
    fn 预加载续读超时后关闭已发出的_206() {
        tauri::async_runtime::block_on(async {
            let (upstream, origin) = bind().await;
            let stalled = tokio::spawn(async move {
                let (mut stream, _) = upstream.accept().await.unwrap();
                let ReadRequest::Ok(request) = read_request(&mut stream).await.unwrap() else {
                    panic!("请求解析失败");
                };
                assert_eq!(request.range.as_deref(), Some("bytes=3-9"));
                stream
                    .write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 7\r\nContent-Range: bytes 3-9/10\r\n\r\nd")
                    .await
                    .unwrap();
                std::future::pending::<()>().await;
            });
            let (listener, proxy) = bind().await;
            let stream = TcpStream::connect(proxy).await.unwrap();
            let (socket, _) = listener.accept().await.unwrap();
            let upstream = upstream_client(Duration::from_millis(150)).await;
            let remote = tokio::task::spawn_blocking(move || {
                upstream
                    .preloaded
                    .get(format!("http://{origin}/m/remote"))
                    .header(header::RANGE, "bytes=3-9")
                    .send()
                    .unwrap()
            })
            .await
            .unwrap();
            let permit = Arc::new(Semaphore::new(1)).try_acquire_owned().unwrap();
            let mut connection = Connection {
                stream: socket,
                idle_timeout: SOCKET_TIMEOUT,
                permit: Arc::new(permit),
            };
            let handler = tokio::spawn(async move {
                let body = Read::chain(&b"abc"[..], remote);
                connection
                    .write_preloaded_range((0, 9, 10, body), false, None)
                    .await
            });

            let received = timeout(Duration::from_secs(2), response(stream))
                .await
                .unwrap();
            assert!(received.starts_with("HTTP/1.1 206 Partial Content"));
            assert!(received.contains("content-length: 10"));
            assert!(received.ends_with("\r\n\r\nabcd"));
            assert!(handler
                .await
                .unwrap()
                .unwrap_err()
                .get_ref()
                .and_then(|error| error.downcast_ref::<reqwest::Error>())
                .is_some_and(reqwest::Error::is_timeout));
            stalled.abort();
        });
    }

    async fn streaming_range(chunk_interval: Duration, idle_timeout: Duration) {
        let (engine, dir) = test_engine();
        let (listener, proxy) = bind().await;
        let server = tokio::spawn(serve(
            listener,
            engine.clone(),
            upstream_client(idle_timeout).await,
            MAX_CONNECTIONS,
            SOCKET_TIMEOUT,
        ));
        let (upstream, origin) = bind().await;
        let sender = tokio::spawn(async move {
            let (stream, _) = upstream.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut request = String::new();
            while !request.ends_with("\r\n\r\n") {
                assert_ne!(reader.read_line(&mut request).await.unwrap(), 0);
            }
            assert!(request.to_lowercase().contains("range: bytes=0-9"));
            let stream = reader.get_mut();
            stream.write_all(
                b"HTTP/1.1 206 Partial Content\r\nContent-Length: 10\r\nContent-Range: bytes 0-9/12\r\nAccept-Ranges: bytes\r\n\r\na"
            ).await.unwrap();
            for byte in b"bcdefghij" {
                tokio::time::sleep(chunk_interval).await;
                stream.write_all(&[*byte]).await.unwrap();
            }
        });

        let ticket = engine.mint_stream(format!("http://{origin}/media"));
        let forwarded = response(request(proxy, &ticket).await).await;
        sender.await.unwrap();
        assert!(forwarded.starts_with("HTTP/1.1 206 Partial Content"));
        assert!(forwarded.contains("content-range: bytes 0-9/12"));
        assert!(forwarded.ends_with("\r\n\r\nabcdefghij"));
        teardown_server(server, engine, dir).await;
    }

    #[test]
    fn 代理正确处理_options_head_非法方法和超长请求头() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            let (listener, proxy) = bind().await;
            let server = tokio::spawn(serve(
                listener,
                engine.clone(),
                upstream_client(UPSTREAM_IDLE_TIMEOUT).await,
                MAX_CONNECTIONS,
                SOCKET_TIMEOUT,
            ));
            let send_raw = |raw: String| async move {
                let mut stream = TcpStream::connect(proxy).await.unwrap();
                stream.write_all(raw.as_bytes()).await.unwrap();
                response(stream).await
            };

            let ticket = engine.mint_doc("<MPD>hello</MPD>");

            let opt = send_raw(format!("OPTIONS /m/{ticket} HTTP/1.1\r\n\r\n")).await;
            assert!(opt.starts_with("HTTP/1.1 204 No Content"), "{opt}");
            assert!(!opt.contains("\r\ncontent-length:"), "204 不应带 content-length：{opt}");
            assert!(opt.contains("access-control-allow-methods: GET, HEAD, OPTIONS"));
            assert!(opt.contains("access-control-expose-headers: content-length, content-range, accept-ranges"));

            let head = send_raw(format!("HEAD /m/{ticket} HTTP/1.1\r\n\r\n")).await;
            assert!(head.starts_with("HTTP/1.1 200 OK"), "{head}");
            assert!(head.contains("content-length: 16"));
            assert!(head.ends_with("\r\n\r\n"), "HEAD 不应发送响应体：{head}");

            let post = send_raw(format!("POST /m/{ticket} HTTP/1.1\r\n\r\n")).await;
            assert!(post.starts_with("HTTP/1.1 405 Method Not Allowed"), "{post}");

            let huge = format!("GET /m/{ticket} HTTP/1.1\r\nX-Big: {}\r\n\r\n", "a".repeat(MAX_HEADER_BYTES + 64));
            let too_large = send_raw(huge).await;
            assert!(too_large.starts_with("HTTP/1.1 431"), "{too_large}");

            teardown_server(server, engine, dir).await;
        });
    }

    #[test]
    fn 上游持续分批返回时按空闲时长计时() {
        tauri::async_runtime::block_on(streaming_range(
            Duration::from_millis(60),
            Duration::from_millis(450),
        ));
    }

    #[test]
    fn 临时_accept_错误不会终止代理服务循环() {
        tauri::async_runtime::block_on(async {
            let (listener, addr) = bind().await;
            let connections = Arc::new(Semaphore::new(1));
            let client = tokio::spawn(async move { TcpStream::connect(addr).await.unwrap() });
            let mut failed_once = false;
            let (accepted, permit) = accept_resilient(&connections, || {
                let inject = !failed_once;
                failed_once = true;
                let listener_ref = &listener;
                async move {
                    if inject {
                        Err(io::Error::new(
                            io::ErrorKind::ConnectionAborted,
                            "injected transient accept failure",
                        ))
                    } else {
                        listener_ref.accept().await
                    }
                }
            })
            .await
            .unwrap();
            let _peer = client.await.unwrap();
            assert!(accepted.peer_addr().is_ok());
            assert_eq!(connections.available_permits(), 0);
            drop(permit);
            assert_eq!(connections.available_permits(), 1);

            let fatal = accept_resilient(&connections, || async {
                Err(io::Error::new(io::ErrorKind::InvalidInput, "fatal socket error"))
            })
            .await
            .expect_err("永久性套接字错误应退出循环");
            assert_eq!(fatal.kind(), io::ErrorKind::InvalidInput);
            assert_eq!(connections.available_permits(), 1);
        });
    }

    #[test]
    #[ignore = "以真实 TCP 连接验证超过 60 秒的持续传输"]
    fn 上游持续响应超过六十秒仍完整转发() {
        tauri::async_runtime::block_on(streaming_range(
            Duration::from_secs(7),
            UPSTREAM_IDLE_TIMEOUT,
        ));
    }
}
