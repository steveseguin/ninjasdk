// Copyright (c) 2025-2026 Steve Seguin
// SPDX-License-Identifier: MIT

//! WHIP (publish) and WHEP (view) clients for WebRTC-HTTP endpoints such as
//! Cloudflare Stream, Twitch, Meshcast and MediaMTX.

use std::sync::Arc;
use std::time::Duration;

use rtc::rtp_transceiver::rtp_sender::RtpCodecKind;
use tokio::sync::{mpsc, Mutex};
use vdoninja_core::turn::IceServer;
use webrtc::media_stream::track_local::TrackLocal;
use webrtc::media_stream::track_remote::TrackRemote;
use webrtc::peer_connection::{
    register_default_interceptors, MediaEngine, PeerConnection, PeerConnectionBuilder,
    PeerConnectionEventHandler, RTCConfigurationBuilder, RTCIceGatheringState, RTCIceServer,
    RTCSessionDescription, Registry,
};
use webrtc::rtp_transceiver::{RTCRtpTransceiverDirection, RTCRtpTransceiverInit};

use crate::{Error, Result};

/// Options shared by the WHIP and WHEP clients.
#[derive(Debug, Clone)]
pub struct WhipOptions {
    pub token: Option<String>,
    pub headers: Vec<(String, String)>,
    pub ice_servers: Vec<IceServer>,
    pub bind_addrs: Vec<String>,
    /// Bound on ICE gathering before the offer is posted (default 3s).
    pub gather_timeout: Duration,
    pub audio: bool,
    pub video: bool,
}

impl Default for WhipOptions {
    fn default() -> Self {
        Self {
            token: None,
            headers: vec![],
            ice_servers: vec![
                IceServer {
                    urls: vec!["stun:stun.l.google.com:19302".into()],
                    username: String::new(),
                    credential: String::new(),
                },
                IceServer {
                    urls: vec!["stun:stun.cloudflare.com:3478".into()],
                    username: String::new(),
                    credential: String::new(),
                },
            ],
            bind_addrs: vec!["0.0.0.0:0".into()],
            gather_timeout: Duration::from_secs(3),
            audio: true,
            video: true,
        }
    }
}

/// Parses WHIP/WHEP `Link` headers of the form
/// `<stun:host>; rel="ice-server"; username="u"; credential="c"`.
pub fn parse_ice_servers_from_link(header: &str) -> Vec<IceServer> {
    let mut out = Vec::new();
    for part in header.split(',') {
        let Some(start) = part.find('<') else {
            continue;
        };
        let Some(end) = part.find('>') else { continue };
        if start >= end {
            continue;
        }
        let url = part[start + 1..end].to_string();
        let params = &part[end + 1..];
        if !params.contains("ice-server") {
            continue;
        }
        let mut srv = IceServer {
            urls: vec![url],
            username: String::new(),
            credential: String::new(),
        };
        for kv in params.split(';') {
            if let Some((k, v)) = kv.trim().split_once('=') {
                let v = v.trim().trim_matches('"').to_string();
                match k.trim() {
                    "username" => srv.username = v,
                    "credential" => srv.credential = v,
                    _ => {}
                }
            }
        }
        out.push(srv);
    }
    out
}

struct Handler {
    gathered: mpsc::Sender<()>,
    tracks: Option<mpsc::UnboundedSender<Arc<dyn TrackRemote>>>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for Handler {
    async fn on_ice_gathering_state_change(&self, state: RTCIceGatheringState) {
        if state == RTCIceGatheringState::Complete {
            let _ = self.gathered.try_send(());
        }
    }
    async fn on_track(&self, track: Arc<dyn TrackRemote>) {
        if let Some(tx) = &self.tracks {
            let _ = tx.send(track);
        }
    }
}

struct Session {
    pc: Arc<dyn PeerConnection>,
    resource: Option<String>,
}

async fn build_pc(
    opts: &WhipOptions,
    handler: Arc<dyn PeerConnectionEventHandler>,
) -> Result<Arc<dyn PeerConnection>> {
    let mut media = MediaEngine::default();
    media.register_default_codecs()?;
    let registry = register_default_interceptors(Registry::new(), &mut media)?;
    let ice: Vec<RTCIceServer> = opts
        .ice_servers
        .iter()
        .map(|s| RTCIceServer {
            urls: s.urls.clone(),
            username: s.username.clone(),
            credential: s.credential.clone(),
        })
        .collect();
    let pc = PeerConnectionBuilder::new()
        .with_configuration(RTCConfigurationBuilder::new().with_ice_servers(ice).build())
        .with_media_engine(media)
        .with_interceptor_registry(registry)
        .with_handler(handler)
        .with_udp_addrs(opts.bind_addrs.clone())
        .build()
        .await?;
    Ok(Arc::new(pc))
}

async fn post_sdp(
    endpoint: &str,
    sdp: &str,
    opts: &WhipOptions,
) -> Result<(String, Option<String>)> {
    let client = reqwest::Client::new();
    let mut req = client
        .post(endpoint)
        .header("Content-Type", "application/sdp")
        .body(sdp.to_string());
    if let Some(token) = &opts.token {
        req = req.bearer_auth(token);
    }
    for (k, v) in &opts.headers {
        req = req.header(k, v);
    }
    let resp = req.send().await?;
    let status = resp.status();
    let location = resp
        .headers()
        .get("location")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let body = resp.text().await?;
    if !status.is_success() {
        return Err(Error::Http(format!(
            "endpoint returned {status}: {}",
            body.chars().take(200).collect::<String>()
        )));
    }
    let resource = location.map(
        |l| match reqwest::Url::parse(endpoint).and_then(|b| b.join(&l)) {
            Ok(u) => u.to_string(),
            Err(_) => l,
        },
    );
    Ok((body, resource))
}

async fn negotiate(
    pc: &Arc<dyn PeerConnection>,
    endpoint: &str,
    opts: &WhipOptions,
    mut gathered: mpsc::Receiver<()>,
) -> Result<Option<String>> {
    let offer = pc.create_offer(None).await?;
    pc.set_local_description(offer).await?;
    let _ = tokio::time::timeout(opts.gather_timeout, gathered.recv()).await;
    let local = pc
        .local_description()
        .await
        .ok_or_else(|| Error::WebRtc("no local description".into()))?;
    let (answer, resource) = post_sdp(endpoint, &local.sdp, opts).await?;
    pc.set_remote_description(RTCSessionDescription::answer(answer)?)
        .await?;
    Ok(resource)
}

async fn delete_resource(resource: &str, opts: &WhipOptions) -> Result<()> {
    let url = reqwest::Url::parse(resource)
        .map_err(|_| Error::Http("delete resource failed: invalid resource URL".into()))?;
    let client = reqwest::Client::new();
    let mut req = client.delete(url);
    if let Some(token) = &opts.token {
        req = req.bearer_auth(token);
    }
    for (k, v) in &opts.headers {
        req = req.header(k, v);
    }
    let resp = req.send().await.map_err(|e| {
        // Avoid embedding URLs (which may include query tokens), auth headers,
        // or response bodies in error strings.
        let reason = if e.is_timeout() {
            "request timed out"
        } else if e.is_connect() {
            "connection failed"
        } else {
            "request failed"
        };
        Error::Http(format!("delete resource {reason}"))
    })?;
    let status = resp.status();
    if status.is_success()
        || status == reqwest::StatusCode::NOT_FOUND
        || status == reqwest::StatusCode::GONE
    {
        return Ok(());
    }
    Err(Error::Http(format!(
        "delete resource returned HTTP {}",
        status.as_u16()
    )))
}

/// Deletes the remote WHIP/WHEP resource (when present) and always closes the
/// local peer connection.
///
/// HTTP `2xx` responses and idempotent `404 Not Found` / `410 Gone` responses
/// (resource already deleted or expired) succeed. Any other HTTP status or
/// transport failure is returned as an error while still closing the local peer
/// connection (preserving the DELETE error if both fail).
async fn stop_session_with_closer<F, Fut>(
    resource: Option<String>,
    opts: &WhipOptions,
    close_peer: F,
) -> Result<()>
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<()>>,
{
    let delete_res = match resource.as_deref().filter(|r| !r.is_empty()) {
        Some(r) => delete_resource(r, opts).await,
        None => Ok(()),
    };
    let close_res = close_peer().await;
    delete_res.and(close_res)
}

/// Deletes the remote resource (treating `2xx`, `404`, and `410` as success)
/// and always closes the local peer connection.
async fn stop_session(session: Option<Session>, opts: &WhipOptions) -> Result<()> {
    if let Some(session) = session {
        let pc = session.pc;
        stop_session_with_closer(session.resource, opts, || async move {
            pc.close().await?;
            Ok(())
        })
        .await?;
    }
    Ok(())
}

/// Publishes local tracks to a WHIP endpoint.
pub struct WhipClient {
    pub endpoint: String,
    opts: WhipOptions,
    session: Mutex<Option<Session>>,
}

impl WhipClient {
    pub fn new(endpoint: impl Into<String>, opts: WhipOptions) -> Self {
        Self {
            endpoint: endpoint.into(),
            opts,
            session: Mutex::new(None),
        }
    }

    /// Negotiates with the endpoint and starts sending the tracks.
    pub async fn publish(&self, tracks: Vec<Arc<dyn TrackLocal>>) -> Result<()> {
        if tracks.is_empty() {
            return Err(Error::Other("at least one track is required".into()));
        }
        let (gtx, grx) = mpsc::channel(1);
        let pc = build_pc(
            &self.opts,
            Arc::new(Handler {
                gathered: gtx,
                tracks: None,
            }),
        )
        .await?;
        for t in tracks {
            pc.add_track(t).await?;
        }
        let resource = negotiate(&pc, &self.endpoint, &self.opts, grx).await?;
        *self.session.lock().await = Some(Session { pc, resource });
        Ok(())
    }

    /// Returns the peer connection after `publish` (for stats, senders, ...).
    pub async fn peer_connection(&self) -> Option<Arc<dyn PeerConnection>> {
        self.session.lock().await.as_ref().map(|s| s.pc.clone())
    }

    /// DELETEs the WHIP resource and closes the peer connection.
    ///
    /// HTTP `2xx` responses and idempotent `404 Not Found` / `410 Gone`
    /// responses (resource already deleted or expired) are treated as success.
    /// Any other HTTP status or transport failure is returned while still
    /// closing the local peer connection (preserving the DELETE error if both
    /// fail).
    pub async fn stop(&self) -> Result<()> {
        let session = self.session.lock().await.take();
        stop_session(session, &self.opts).await
    }
}

/// Consumes media from a WHEP endpoint; tracks arrive on the receiver returned by `view`.
pub struct WhepClient {
    pub endpoint: String,
    opts: WhipOptions,
    session: Mutex<Option<Session>>,
}

impl WhepClient {
    pub fn new(endpoint: impl Into<String>, opts: WhipOptions) -> Self {
        Self {
            endpoint: endpoint.into(),
            opts,
            session: Mutex::new(None),
        }
    }

    /// Negotiates and returns a receiver of incoming tracks.
    pub async fn view(&self) -> Result<mpsc::UnboundedReceiver<Arc<dyn TrackRemote>>> {
        let (gtx, grx) = mpsc::channel(1);
        let (ttx, trx) = mpsc::unbounded_channel();
        let pc = build_pc(
            &self.opts,
            Arc::new(Handler {
                gathered: gtx,
                tracks: Some(ttx),
            }),
        )
        .await?;
        let init = RTCRtpTransceiverInit {
            direction: RTCRtpTransceiverDirection::Recvonly,
            ..Default::default()
        };
        if self.opts.audio {
            pc.add_transceiver_from_kind(RtpCodecKind::Audio, Some(init.clone()))
                .await?;
        }
        if self.opts.video {
            pc.add_transceiver_from_kind(RtpCodecKind::Video, Some(init))
                .await?;
        }
        let resource = negotiate(&pc, &self.endpoint, &self.opts, grx).await?;
        *self.session.lock().await = Some(Session { pc, resource });
        Ok(trx)
    }

    pub async fn peer_connection(&self) -> Option<Arc<dyn PeerConnection>> {
        self.session.lock().await.as_ref().map(|s| s.pc.clone())
    }

    /// DELETEs the WHEP resource and closes the peer connection.
    ///
    /// HTTP `2xx` responses and idempotent `404 Not Found` / `410 Gone`
    /// responses (resource already deleted or expired) are treated as success.
    /// Any other HTTP status or transport failure is returned while still
    /// closing the local peer connection (preserving the DELETE error if both
    /// fail).
    pub async fn stop(&self) -> Result<()> {
        let session = self.session.lock().await.take();
        stop_session(session, &self.opts).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn local_opts() -> WhipOptions {
        WhipOptions {
            token: Some("top-secret-bearer-token".into()),
            headers: vec![("X-Custom-Header".into(), "custom-val".into())],
            ice_servers: vec![],
            bind_addrs: vec!["127.0.0.1:0".into()],
            gather_timeout: Duration::from_millis(100),
            audio: false,
            video: false,
        }
    }

    async fn loopback_pc(opts: &WhipOptions) -> Arc<dyn PeerConnection> {
        let (gtx, _grx) = mpsc::channel(1);
        build_pc(
            opts,
            Arc::new(Handler {
                gathered: gtx,
                tracks: None,
            }),
        )
        .await
        .unwrap()
    }

    async fn spawn_delete_server(
        status_line: &'static str,
        body: &'static str,
    ) -> (
        String,
        Arc<AtomicUsize>,
        tokio::task::JoinHandle<Vec<String>>,
    ) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let count_srv = Arc::clone(&count);
        let handle = tokio::spawn(async move {
            let mut seen = Vec::new();
            let (mut socket, _) = listener.accept().await.unwrap();
            count_srv.fetch_add(1, Ordering::SeqCst);
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            seen.push(String::from_utf8_lossy(&buf).into_owned());
            let resp = format!(
                "HTTP/1.1 {status_line}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(resp.as_bytes()).await;
            let _ = socket.shutdown().await;
            seen
        });
        (
            format!("http://{addr}/whip/resource?secret=url-secret-123"),
            count,
            handle,
        )
    }

    #[tokio::test]
    async fn whip_and_whep_stop_accept_2xx_404_410_and_send_exact_headers() {
        for (status_line, is_whep) in [
            ("204 No Content", false),
            ("200 OK", true),
            ("404 Not Found", false),
            ("410 Gone", true),
        ] {
            let opts = local_opts();
            let pc = loopback_pc(&opts).await;
            let (resource, count, srv) = spawn_delete_server(status_line, "").await;

            if is_whep {
                let client = WhepClient::new("http://127.0.0.1/whep", opts);
                *client.session.lock().await = Some(Session {
                    pc,
                    resource: Some(resource),
                });
                client.stop().await.expect(status_line);
                assert!(client.peer_connection().await.is_none());
            } else {
                let client = WhipClient::new("http://127.0.0.1/whip", opts);
                *client.session.lock().await = Some(Session {
                    pc,
                    resource: Some(resource),
                });
                client.stop().await.expect(status_line);
                assert!(client.peer_connection().await.is_none());
            }

            let reqs = srv.await.unwrap();
            assert_eq!(count.load(Ordering::SeqCst), 1, "must not retry");
            let raw = &reqs[0];
            assert!(
                raw.starts_with("DELETE /whip/resource?secret=url-secret-123 HTTP/1.1\r\n"),
                "unexpected request line: {raw}"
            );
            let lower = raw.to_ascii_lowercase();
            assert!(
                lower.contains("authorization: bearer top-secret-bearer-token\r\n"),
                "missing bearer auth: {raw}"
            );
            assert!(
                lower.contains("x-custom-header: custom-val\r\n"),
                "missing custom header: {raw}"
            );
        }
    }

    #[tokio::test]
    async fn whip_and_whep_stop_surface_non_2xx_without_leaking_secrets_or_body() {
        for (status_line, expected_code, is_whep) in [
            ("503 Service Unavailable", 503u16, false),
            ("409 Conflict", 409u16, true),
        ] {
            let opts = local_opts();
            let pc = loopback_pc(&opts).await;
            let (resource, count, srv) =
                spawn_delete_server(status_line, "SENSITIVE_BODY_LEAK_TOKEN=abc123").await;

            let err = if is_whep {
                let client = WhepClient::new("http://127.0.0.1/whep", opts);
                *client.session.lock().await = Some(Session {
                    pc,
                    resource: Some(resource),
                });
                let res = client.stop().await.unwrap_err();
                assert!(client.peer_connection().await.is_none());
                res
            } else {
                let client = WhipClient::new("http://127.0.0.1/whip", opts);
                *client.session.lock().await = Some(Session {
                    pc,
                    resource: Some(resource),
                });
                let res = client.stop().await.unwrap_err();
                assert!(client.peer_connection().await.is_none());
                res
            };

            let _ = srv.await.unwrap();
            assert_eq!(count.load(Ordering::SeqCst), 1, "must not retry");
            let msg = err.to_string();
            assert!(
                msg.contains(&format!("delete resource returned HTTP {expected_code}")),
                "unexpected error: {msg}"
            );
            assert!(
                !msg.contains("SENSITIVE_BODY_LEAK_TOKEN"),
                "body leaked: {msg}"
            );
            assert!(
                !msg.contains("top-secret-bearer-token"),
                "token leaked: {msg}"
            );
            assert!(!msg.contains("url-secret-123"), "URL secret leaked: {msg}");
        }
    }

    #[tokio::test]
    async fn stop_handles_no_resource_invalid_url_transport_and_combined_close_errors() {
        let opts = local_opts();

        // 1. No resource -> no HTTP call, peer closed cleanly.
        let closed = Arc::new(AtomicBool::new(false));
        let closed_ref = Arc::clone(&closed);
        stop_session_with_closer(None, &opts, || async move {
            closed_ref.store(true, Ordering::SeqCst);
            Ok(())
        })
        .await
        .unwrap();
        assert!(closed.load(Ordering::SeqCst));

        // 2. Invalid resource URL -> error without leaking URL secret, peer still closed.
        let closed = Arc::new(AtomicBool::new(false));
        let closed_ref = Arc::clone(&closed);
        let err = stop_session_with_closer(
            Some("://bad-url?secret=url-secret-123".into()),
            &opts,
            || async move {
                closed_ref.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap_err();
        assert!(closed.load(Ordering::SeqCst));
        let msg = err.to_string();
        assert!(!msg.contains("url-secret-123"), "URL secret leaked: {msg}");
        assert!(
            !msg.contains("top-secret-bearer-token"),
            "token leaked: {msg}"
        );

        // 3. Transport failure (closed loopback port) -> error without leaking URL secret, peer still closed.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = listener.local_addr().unwrap();
        drop(listener);
        let closed = Arc::new(AtomicBool::new(false));
        let closed_ref = Arc::clone(&closed);
        let err = stop_session_with_closer(
            Some(format!("http://{closed_addr}/res?secret=url-secret-123")),
            &opts,
            || async move {
                closed_ref.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .await
        .unwrap_err();
        assert!(closed.load(Ordering::SeqCst));
        let msg = err.to_string();
        assert!(!msg.contains("url-secret-123"), "URL secret leaked: {msg}");
        assert!(
            !msg.contains("top-secret-bearer-token"),
            "token leaked: {msg}"
        );

        // 4. Peer close fails when DELETE succeeds -> returns close error.
        let (resource, _count, srv) = spawn_delete_server("204 No Content", "").await;
        let err = stop_session_with_closer(Some(resource), &opts, || async {
            Err(Error::WebRtc("peer close failed".into()))
        })
        .await
        .unwrap_err();
        let _ = srv.await.unwrap();
        assert!(matches!(err, Error::WebRtc(ref m) if m == "peer close failed"));

        // 5. Combined DELETE 503 + peer close error -> closer still runs, DELETE 503 preserved.
        let (resource, _count, srv) =
            spawn_delete_server("503 Service Unavailable", "secret-body-xyz").await;
        let closed = Arc::new(AtomicBool::new(false));
        let closed_ref = Arc::clone(&closed);
        let err = stop_session_with_closer(Some(resource), &opts, || async move {
            closed_ref.store(true, Ordering::SeqCst);
            Err(Error::WebRtc("secondary close error".into()))
        })
        .await
        .unwrap_err();
        let _ = srv.await.unwrap();
        assert!(closed.load(Ordering::SeqCst));
        let msg = err.to_string();
        assert!(
            msg.contains("delete resource returned HTTP 503"),
            "DELETE error should be preserved: {msg}"
        );
        assert!(!msg.contains("secret-body-xyz"), "body leaked: {msg}");
    }
}
