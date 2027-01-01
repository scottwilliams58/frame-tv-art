//! One open connection to the TV's art channel.
//!
//! Requests are JSON over a WebSocket. Pictures travel over a second, short-lived
//! socket whose address the TV sends back ("d2d"). The message shapes follow
//! samsungtvws 3.0.4 (LGPL-3.0, see CREDITS.md).

use std::io::{self, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use native_tls::{TlsConnector, TlsStream};
use serde_json::{Value, json};
use tungstenite::{HandshakeError, Message, WebSocket};
use uuid::Uuid;

/// The name the TV shows when it asks for permission. The Python app uses the same
/// one, so a TV that already allowed it doesn't ask again.
const CLIENT_NAME: &str = "FrameArtApp";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Limits on what a picture transfer may claim, so a bad header can't use up memory.
const MAX_HEADER: usize = 64 * 1024;
const MAX_PICTURE: usize = 64 * 1024 * 1024;

#[derive(Debug)]
pub enum Error {
    /// The TV refused us. It may include a token that is valid once the user chooses Allow.
    Unauthorized(Option<String>),
    /// macOS has no route to the TV, usually because Local Network access is off.
    NoRoute,
    /// The TV did not answer in time.
    Timeout,
    /// The connection failed or dropped.
    Lost(String),
    /// The TV answered, but said no. -7 means it doesn't accept a value.
    Rejected { request: String, code: String },
    /// The TV's answer made no sense.
    Unexpected(String),
}

pub type Result<T> = std::result::Result<T, Error>;

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Error::Unauthorized(_) => write!(f, "the TV has not allowed this app"),
            Error::NoRoute => write!(f, "no route to the TV"),
            Error::Timeout => write!(f, "the TV did not answer in time"),
            Error::Lost(why) => write!(f, "connection lost: {why}"),
            Error::Rejected { request, code } => write!(f, "the TV rejected {request} (error {code})"),
            Error::Unexpected(why) => write!(f, "unexpected answer: {why}"),
        }
    }
}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => Error::Timeout,
            io::ErrorKind::HostUnreachable => Error::NoRoute,
            _ => Error::Lost(e.to_string()),
        }
    }
}

impl From<tungstenite::Error> for Error {
    fn from(e: tungstenite::Error) -> Self {
        match e {
            tungstenite::Error::Io(e) => e.into(),
            e => Error::Lost(e.to_string()),
        }
    }
}

/// A TCP connection, encrypted or not.
enum Stream {
    Plain(TcpStream),
    Tls(Box<TlsStream<TcpStream>>),
}

impl Stream {
    fn open(addr: SocketAddr, secure: bool, deadline: Instant) -> Result<Self> {
        let tcp = TcpStream::connect_timeout(&addr, time_left(deadline)?.min(CONNECT_TIMEOUT))?;
        let limit = Some(time_left(deadline)?);
        tcp.set_read_timeout(limit)?;
        tcp.set_write_timeout(limit)?;
        if !secure {
            return Ok(Stream::Plain(tcp));
        }
        // The TV signs its own certificate, so there is nothing to check it against.
        let tls = TlsConnector::builder()
            .danger_accept_invalid_certs(true)
            .danger_accept_invalid_hostnames(true)
            .use_sni(false)
            .build()
            .map_err(|e| Error::Lost(e.to_string()))?;
        match tls.connect(&addr.ip().to_string(), tcp) {
            Ok(stream) => Ok(Stream::Tls(Box::new(stream))),
            Err(native_tls::HandshakeError::WouldBlock(_)) => Err(Error::Timeout),
            Err(native_tls::HandshakeError::Failure(e)) => Err(Error::Lost(e.to_string())),
        }
    }

    fn limit(&self, deadline: Instant) -> Result<()> {
        let tcp = match self {
            Stream::Plain(s) => s,
            Stream::Tls(s) => s.get_ref(),
        };
        let limit = Some(time_left(deadline)?);
        tcp.set_read_timeout(limit)?;
        tcp.set_write_timeout(limit)?;
        Ok(())
    }

    fn read_exactly(&mut self, size: usize, deadline: Instant) -> Result<Vec<u8>> {
        let mut data = vec![0; size];
        let mut filled = 0;
        while filled < size {
            self.limit(deadline)?;
            match self.read(&mut data[filled..]) {
                Ok(0) => return Err(Error::Lost("the TV closed the transfer".into())),
                Ok(n) => filled += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(data)
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            Stream::Plain(s) => s.read(buf),
            Stream::Tls(s) => s.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            Stream::Plain(s) => s.write(buf),
            Stream::Tls(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            Stream::Plain(s) => s.flush(),
            Stream::Tls(s) => s.flush(),
        }
    }
}

fn time_left(deadline: Instant) -> Result<Duration> {
    let left = deadline.saturating_duration_since(Instant::now());
    if left.is_zero() { Err(Error::Timeout) } else { Ok(left) }
}

/// Where a TV listens. Real ones always use port 8002 with TLS.
#[derive(Clone, Copy, Debug)]
pub struct Endpoint {
    pub addr: SocketAddr,
    pub secure: bool,
}

impl Endpoint {
    pub fn tv(ip: IpAddr) -> Self {
        Endpoint { addr: SocketAddr::new(ip, 8002), secure: true }
    }

    /// Ask the TV over plain HTTP(S) whether it is a Frame. This never makes it ask for permission.
    pub fn supports_art(&self) -> Result<bool> {
        let scheme = if self.secure { "https" } else { "http" };
        let tls = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::NativeTls)
            .disable_verification(true)
            .use_sni(false)
            .build();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .tls_config(tls)
            .timeout_global(Some(CONNECT_TIMEOUT))
            .proxy(None)
            .max_redirects(0)
            .build()
            .into();
        let body = agent
            .get(format!("{scheme}://{}/api/v2/", self.addr))
            .call()
            .and_then(|mut r| r.body_mut().read_to_string())
            .map_err(|e| match e {
                ureq::Error::Io(e) => e.into(),
                ureq::Error::Timeout(_) => Error::Timeout,
                e => Error::Lost(e.to_string()),
            })?;
        let info: Value =
            serde_json::from_str(&body).map_err(|e| Error::Unexpected(e.to_string()))?;
        Ok(match &info["device"]["FrameTVSupport"] {
            Value::String(s) => s.eq_ignore_ascii_case("true"),
            other => other == &Value::Bool(true),
        })
    }
}

pub struct Art {
    ws: WebSocket<Stream>,
    /// Every wait ends by this time. Set it before each group of requests.
    pub deadline: Instant,
}

impl Art {
    /// Connect and wait until the TV is ready, which can include the user choosing Allow.
    /// Returns the token the TV gave us, if any.
    pub fn open(
        endpoint: Endpoint,
        token: Option<&str>,
        deadline: Instant,
    ) -> Result<(Self, Option<String>)> {
        let scheme = if endpoint.secure { "wss" } else { "ws" };
        let mut url = format!(
            "{scheme}://{}/api/v2/channels/com.samsung.art-app?name={}",
            endpoint.addr,
            BASE64.encode(CLIENT_NAME)
        );
        // Leave the parameter out when there is no token: some TVs answer an empty or
        // made-up one with a timeout instead of asking for permission.
        if let Some(token) = token {
            url = format!("{url}&token={token}");
        }
        let stream = Stream::open(endpoint.addr, endpoint.secure, deadline)?;
        let ws = match tungstenite::client(url, stream) {
            Ok((ws, _)) => ws,
            Err(HandshakeError::Interrupted(_)) => return Err(Error::Timeout),
            Err(HandshakeError::Failure(e)) => return Err(e.into()),
        };
        let mut art = Art { ws, deadline };
        let mut new_token = None;
        loop {
            let message = art.receive()?;
            let token = message["data"]["token"].as_str().filter(|t| !t.is_empty());
            match message["event"].as_str().unwrap_or_default() {
                "ms.channel.connect" => new_token = token.map(String::from),
                "ms.channel.ready" => return Ok((art, new_token)),
                "ms.channel.unauthorized" => {
                    return Err(Error::Unauthorized(token.map(String::from)));
                }
                event @ ("ms.channel.timeOut" | "ms.error") => {
                    return Err(Error::Lost(format!("the TV answered {event}")));
                }
                _ => {}
            }
        }
    }

    /// Whether the TV still answers. It drops idle connections without our side noticing.
    pub fn answers(&mut self, within: Duration) -> bool {
        self.deadline = Instant::now() + within;
        let mut check = || -> Result<()> {
            self.ws.get_ref().limit(self.deadline)?;
            self.ws.send(Message::Ping(Default::default()))?;
            loop {
                self.ws.get_ref().limit(self.deadline)?;
                // Events sent while we were idle are skipped: nothing is waiting for them.
                match self.ws.read()? {
                    Message::Pong(_) => return Ok(()),
                    Message::Close(_) => return Err(Error::Lost("closed by the TV".into())),
                    _ => {}
                }
            }
        };
        check().inspect_err(|e| log::info!("Replacing the idle connection: {e}")).is_ok()
    }

    /// The next JSON message.
    fn receive(&mut self) -> Result<Value> {
        loop {
            self.ws.get_ref().limit(self.deadline)?;
            let parsed = match self.ws.read()? {
                Message::Text(text) => serde_json::from_str(&text),
                Message::Binary(data) => serde_json::from_slice(&data),
                Message::Close(_) => return Err(Error::Lost("closed by the TV".into())),
                _ => continue,
            };
            return parsed.map_err(|e| Error::Unexpected(e.to_string()));
        }
    }

    fn send(&mut self, mut request: Value, id: &str) -> Result<()> {
        request["id"] = id.into();
        request["request_id"] = id.into();
        let message = json!({
            "method": "ms.channel.emit",
            "params": {"event": "art_app_request", "to": "host", "data": request.to_string()},
        });
        self.ws.get_ref().limit(self.deadline)?;
        Ok(self.ws.send(Message::text(message.to_string()))?)
    }

    /// Wait for an answer, to one request if `id` is given and of one kind if `event` is.
    fn wait_for(&mut self, id: Option<&str>, event: Option<&str>) -> Result<Value> {
        loop {
            let message = self.receive()?;
            if message["event"] != "d2d_service_message" {
                continue;
            }
            let Some(answer) = embedded(&message["data"]) else { continue };
            let answer_id = answer.get("request_id").or(answer.get("id")).and_then(Value::as_str);
            if id.is_some() && answer_id != id {
                continue;
            }
            if answer["event"] == "error" {
                let request = embedded(&answer["request_data"])
                    .and_then(|r| r["request"].as_str().map(String::from))
                    .unwrap_or_else(|| "a request".into());
                let code = match &answer["error_code"] {
                    Value::String(code) => code.clone(),
                    code => code.to_string(),
                };
                return Err(Error::Rejected { request, code });
            }
            if event.is_none_or(|e| answer["event"] == e) {
                return Ok(answer);
            }
        }
    }

    pub fn request(&mut self, request: Value) -> Result<Value> {
        let id = Uuid::new_v4().to_string();
        self.send(request, &id)?;
        self.wait_for(Some(&id), None)
    }

    pub fn art_mode(&mut self) -> Result<String> {
        let answer = self.request(json!({"request": "get_artmode_status"}))?;
        answer["value"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| Error::Unexpected("no Art Mode status".into()))
    }

    pub fn set_art_mode(&mut self, on: bool) -> Result<()> {
        let value = if on { "on" } else { "off" };
        self.request(json!({"request": "set_artmode_status", "value": value}))?;
        Ok(())
    }

    /// The ID of every artwork. The TV lists an artwork once per category; this returns it once.
    pub fn artworks(&mut self) -> Result<Vec<String>> {
        let answer = self.request(json!({"request": "get_content_list", "category": null}))?;
        let list = embedded(&answer["content_list"])
            .ok_or_else(|| Error::Unexpected("no artwork list".into()))?;
        let mut ids: Vec<String> = Vec::new();
        for id in list.as_array().into_iter().flatten().filter_map(|a| a["content_id"].as_str()) {
            if !ids.iter().any(|known| known == id) {
                ids.push(id.into());
            }
        }
        Ok(ids)
    }

    /// The artwork the TV is set to, or None if it won't say.
    pub fn current(&mut self) -> Result<Option<String>> {
        match self.request(json!({"request": "get_current_artwork"})) {
            Ok(answer) => Ok(answer["content_id"].as_str().map(String::from)),
            Err(e @ Error::Rejected { .. }) => {
                log::warn!("TV did not report its current artwork: {e}");
                Ok(None)
            }
            Err(e) => Err(e),
        }
    }

    pub fn show(&mut self, id: &str) -> Result<()> {
        self.request(json!({
            "request": "select_image", "category_id": null, "content_id": id, "show": true,
        }))?;
        Ok(())
    }

    pub fn delete(&mut self, ids: &[String]) -> Result<()> {
        let list: Vec<_> = ids.iter().map(|id| json!({"content_id": id})).collect();
        self.request(json!({"request": "delete_image_list", "content_id_list": list}))?;
        Ok(())
    }

    /// Small JPEGs, as (artwork ID, data). A 2024 Frame never answers the single
    /// `get_thumbnail` request, only this one.
    pub fn thumbnails(&mut self, ids: &[String]) -> Result<Vec<(String, Vec<u8>)>> {
        let list: Vec<_> = ids.iter().map(|id| json!({"content_id": id})).collect();
        let id = Uuid::new_v4().to_string();
        self.send(
            json!({
                "request": "get_thumbnail_list", "content_id_list": list,
                "conn_info": transfer_request(&id),
            }),
            &id,
        )?;
        let answer = self.wait_for(Some(&id), None)?;
        let (mut stream, _) = self.open_transfer(&answer)?;
        let mut pictures = Vec::new();
        loop {
            let length = stream.read_exactly(4, self.deadline)?;
            let length = u32::from_be_bytes([length[0], length[1], length[2], length[3]]) as usize;
            if length > MAX_HEADER {
                return Err(Error::Unexpected("thumbnail header too long".into()));
            }
            let header = stream.read_exactly(length, self.deadline)?;
            let header: Value =
                serde_json::from_slice(&header).map_err(|e| Error::Unexpected(e.to_string()))?;
            let number = |key: &str| {
                whole_number(&header[key])
                    .ok_or_else(|| Error::Unexpected(format!("no {key} in thumbnail header")))
            };
            let size = number("fileLength")?;
            if size > MAX_PICTURE {
                return Err(Error::Unexpected("thumbnail too large".into()));
            }
            let data = stream.read_exactly(size, self.deadline)?;
            if let Some(id) = header["fileID"].as_str() {
                pictures.push((id.to_string(), data));
            }
            if number("num")? + 1 >= number("total")? {
                return Ok(pictures);
            }
        }
    }

    /// Send a JPEG and return the new artwork's ID.
    pub fn upload(&mut self, jpeg: &[u8], matte: &str) -> Result<String> {
        let id = Uuid::new_v4().to_string();
        self.send(
            json!({
                "request": "send_image", "file_type": "jpg", "file_size": jpeg.len(),
                "image_date": chrono::Local::now().format("%Y:%m:%d %H:%M:%S").to_string(),
                "matte_id": matte, "portrait_matte_id": "shadowbox_polar",
                "conn_info": transfer_request(&id),
            }),
            &id,
        )?;
        let ready = self.wait_for(Some(&id), Some("ready_to_use"))?;
        let (mut stream, info) = self.open_transfer(&ready)?;
        let header = json!({
            "num": 0, "total": 1, "fileLength": jpeg.len(), "fileName": "image",
            "fileType": "jpg", "secKey": info["key"], "version": "0.0.1",
        })
        .to_string();
        stream.write_all(&(header.len() as u32).to_be_bytes())?;
        stream.write_all(header.as_bytes())?;
        for chunk in jpeg.chunks(64 * 1024) {
            stream.limit(self.deadline)?;
            stream.write_all(chunk)?;
        }
        stream.flush()?;
        drop(stream);
        let added = self.wait_for(None, Some("image_added"))?;
        added["content_id"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| Error::Unexpected("no ID for the new artwork".into()))
    }

    fn open_transfer(&self, answer: &Value) -> Result<(Stream, Value)> {
        let bad = || Error::Unexpected("no address for the picture transfer".into());
        let info = embedded(&answer["conn_info"]).ok_or_else(bad)?;
        let ip: IpAddr = info["ip"].as_str().and_then(|ip| ip.parse().ok()).ok_or_else(bad)?;
        let port = whole_number(&info["port"]).and_then(|p| u16::try_from(p).ok()).ok_or_else(bad)?;
        let secure = info["secured"].as_bool().unwrap_or(false);
        Ok((Stream::open(SocketAddr::new(ip, port), secure, self.deadline)?, info))
    }
}

fn transfer_request(id: &str) -> Value {
    json!({"d2d_mode": "socket", "connection_id": Uuid::new_v4().as_fields().0, "id": id})
}

/// The TV often sends JSON inside a JSON string.
pub(crate) fn embedded(value: &Value) -> Option<Value> {
    match value {
        Value::String(text) => serde_json::from_str(text).ok(),
        Value::Null => None,
        other => Some(other.clone()),
    }
}

/// The TV sends some numbers as strings.
fn whole_number(value: &Value) -> Option<usize> {
    match value {
        Value::String(text) => text.parse().ok(),
        other => other.as_u64()?.try_into().ok(),
    }
}
