//! A pretend Frame TV on this Mac. Its answers have the shapes samsungtvws 3.0.4
//! parses, plus the quirks seen on a real 2024 Frame.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use frame_tv::art::Endpoint;
use frame_tv::tv::{Timing, Tv};
use serde_json::{Value, json};
use tempfile::TempDir;
use tungstenite::handshake::server::{Request, Response};
use tungstenite::{Message, WebSocket};

pub struct State {
    pub artmode: String,
    pub current: Option<String>,
    pub artworks: Vec<String>,
    pub locked: Vec<String>,
    pub slideshow: Value,
    pub legacy_slideshow: bool,
    /// Turn Art Mode on when a setting changes.
    pub switches_itself_on: bool,
    /// Never answer this many display requests.
    pub ignore_shows: usize,
    /// Drop the connection instead of answering this request, once.
    pub drop_on: Option<String>,
    /// Close each connection after one answer, as the real TV does to idle ones.
    pub close_after_answer: bool,
    /// Tokens this TV accepts, or None to accept everyone without one.
    pub tokens: Option<Vec<String>>,
    /// What the user does when asked: a refusal first, or Allow straight away.
    pub refuse_first: bool,

    pub sent: Vec<Value>,
    pub connections: usize,
    pub prompts: usize,
    pub urls: Vec<String>,
    pub received: Vec<u8>,
}

pub struct FakeTv {
    pub state: Arc<Mutex<State>>,
    pub endpoint: Endpoint,
    pub tokens: TempDir,
}

impl FakeTv {
    pub fn start() -> Self {
        let state = Arc::new(Mutex::new(State {
            artmode: "on".into(),
            current: Some("MY_F0001".into()),
            artworks: ["MY_F0001", "SAM-S1", "MY_F0002", "MY_F0001"].map(String::from).into(),
            locked: vec![],
            slideshow: json!({"value": "15", "type": "shuffleslideshow", "category_id": "MY-C0004"}),
            legacy_slideshow: false,
            switches_itself_on: false,
            ignore_shows: 0,
            drop_on: None,
            close_after_answer: false,
            tokens: None,
            refuse_first: false,
            sent: vec![],
            connections: 0,
            prompts: 0,
            urls: vec![],
            received: vec![],
        }));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = Endpoint { addr: listener.local_addr().unwrap(), secure: false };
        let shared = state.clone();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let state = shared.clone();
                thread::spawn(move || serve(stream, state));
            }
        });
        FakeTv { state, endpoint, tokens: tempfile::tempdir().unwrap() }
    }

    /// The app's side, as if freshly opened.
    pub fn app(&self) -> Tv {
        let ms = Duration::from_millis;
        let timing = Timing {
            pairing: ms(2000),
            request: ms(1000),
            now: ms(500),
            upload: ms(2000),
            delete: ms(1000),
            idle: ms(50),
            ping: ms(200),
            retry_pause: ms(20),
            show_gap: ms(150),
            show: ms(200),
            art_mode_watch: ms(50),
            art_mode_settle: ms(300),
        };
        Tv::at(self.endpoint, self.tokens.path().into(), timing)
    }

    pub fn with<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        f(&mut self.state.lock().unwrap())
    }

    /// Names of the requests that change something, in order.
    pub fn changes(&self) -> Vec<String> {
        self.with(|s| {
            let names = s.sent.iter().map(|r| r["request"].as_str().unwrap().to_string());
            names.filter(|n| !n.starts_with("get_")).collect()
        })
    }
}

fn serve(stream: TcpStream, state: Arc<Mutex<State>>) {
    let mut start = [0; 32];
    let n = stream.peek(&mut start).unwrap_or(0);
    if start[..n].starts_with(b"GET /api/v2/ ") {
        return rest(stream);
    }
    let mut url = String::new();
    #[allow(clippy::result_large_err)]
    let ws = tungstenite::accept_hdr(stream, |r: &Request, response: Response| {
        url = r.uri().to_string();
        Ok(response)
    });
    let Ok(mut ws) = ws else { return };
    let hello = {
        let mut s = state.lock().unwrap();
        s.connections += 1;
        s.urls.push(url.clone());
        greet(&mut s, url.split("&token=").nth(1))
    };
    let accepted = hello["event"] == "ms.channel.connect";
    say(&mut ws, hello);
    if !accepted {
        return;
    }
    say(&mut ws, json!({"event": "ms.channel.ready"}));
    while let Ok(message) = ws.read() {
        let Message::Text(text) = message else { continue };
        let outer: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(outer["method"], "ms.channel.emit");
        let request: Value =
            serde_json::from_str(outer["params"]["data"].as_str().unwrap()).unwrap();
        if !answer(&mut ws, &state, &request) {
            return;
        }
        if state.lock().unwrap().close_after_answer {
            let _ = ws.close(None);
            let _ = ws.flush();
            return;
        }
    }
}

fn rest(mut stream: TcpStream) {
    let _ = stream.read(&mut [0; 2048]);
    let body = json!({"device": {"FrameTVSupport": "true"}}).to_string();
    let _ = write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
}

fn greet(s: &mut State, token: Option<&str>) -> Value {
    let Some(known) = &mut s.tokens else { return json!({"event": "ms.channel.connect", "data": {}}) };
    match token {
        Some(t) if known.iter().any(|k| k == t) => json!({"event": "ms.channel.connect", "data": {}}),
        Some(_) => json!({"event": "ms.channel.unauthorized"}),
        None => {
            s.prompts += 1;
            let new = format!("token{}", s.prompts);
            known.push(new.clone());
            let event = if s.refuse_first { "ms.channel.unauthorized" } else { "ms.channel.connect" };
            json!({"event": event, "data": {"token": new}})
        }
    }
}

fn say(ws: &mut WebSocket<TcpStream>, message: Value) {
    let _ = ws.send(Message::text(message.to_string()));
}

fn reply(ws: &mut WebSocket<TcpStream>, id: &Value, mut data: Value) {
    data["request_id"] = id.clone();
    say(ws, json!({"event": "d2d_service_message", "data": data.to_string()}));
}

fn answer(ws: &mut WebSocket<TcpStream>, state: &Arc<Mutex<State>>, r: &Value) -> bool {
    let mut s = state.lock().unwrap();
    s.sent.push(r.clone());
    let name = r["request"].as_str().unwrap();
    let id = &r["request_id"];
    if s.drop_on.as_deref() == Some(name) {
        s.drop_on = None;
        return false;
    }
    let error = json!({
        "event": "error", "error_code": "-1", "request_data": json!({"request": name}).to_string(),
    });
    if name.ends_with("slideshow_status") && s.legacy_slideshow {
        reply(ws, id, error);
        return true;
    }
    if name.ends_with("auto_rotation_status") && !s.legacy_slideshow {
        return true; // 2022 and later TVs ignore the older name
    }
    if name == "set_slideshow_status"
        && (!matches!(r["value"].as_str(), Some("off" | "15" | "60" | "720" | "1440"))
            || r["category_id"] == "MY-C0008")
    {
        let mut refusal = error;
        refusal["error_code"] = "-7".into();
        reply(ws, id, refusal);
        return true;
    }
    if name.starts_with("set_") && name != "set_artmode_status" && s.switches_itself_on {
        s.artmode = "on".into();
    }
    let data = match name {
        "get_artmode_status" => json!({"value": s.artmode}),
        "set_artmode_status" => {
            s.artmode = r["value"].as_str().unwrap().into();
            json!({})
        }
        "get_current_artwork" => match &s.current {
            Some(id) => json!({"content_id": id}),
            None => error,
        },
        "select_image" if s.ignore_shows > 0 => {
            s.ignore_shows -= 1;
            return true;
        }
        "select_image" => {
            s.current = r["content_id"].as_str().map(String::from);
            s.artmode = "on".into();
            json!({})
        }
        "get_content_list" => {
            let list: Vec<_> = s.artworks.iter().map(|id| json!({"content_id": id})).collect();
            json!({"content_list": Value::from(list).to_string()})
        }
        "delete_image_list" => {
            let ids: Vec<String> = r["content_id_list"].as_array().unwrap().iter()
                .map(|i| i["content_id"].as_str().unwrap().into()).collect();
            let locked = s.locked.clone();
            s.artworks.retain(|a| !ids.contains(a) || locked.contains(a));
            if ids.iter().any(|i| locked.contains(i)) { error } else { json!({}) }
        }
        "get_artmode_settings" => {
            let item = |name: &str, value: &str| json!({"item": name, "value": value});
            let items = json!([
                item("brightness", "7"), item("color_temperature", "-2"), item("motion_timer", "30"),
                item("motion_sensitivity", "3"), item("brightness_sensor_setting", "on"),
            ]);
            json!({"event": "artmode_settings", "data": items.to_string()})
        }
        "get_slideshow_status" | "get_auto_rotation_status" => s.slideshow.clone(),
        "set_slideshow_status" | "set_auto_rotation_status" => {
            s.slideshow = json!({
                "value": r["value"], "type": r["type"], "category_id": r["category_id"],
            });
            json!({})
        }
        "get_matte_list" => json!({
            "matte_type_list": r#"[{"matte_type":"none"},{"matte_type":"modern"},{"matte_type":"shadowbox"}]"#,
            "matte_color_list": r#"[{"color":"black"},{"color":"polar"}]"#,
        }),
        "get_thumbnail_list" => {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            reply(ws, id, transfer(&listener));
            let (mut socket, _) = listener.accept().unwrap();
            let ids = r["content_id_list"].as_array().unwrap();
            for (n, art) in ids.iter().enumerate() {
                let picture = thumbnail(art["content_id"].as_str().unwrap());
                let header = json!({
                    "fileLength": picture.len().to_string(), "fileID": art["content_id"],
                    "fileType": "jpg", "num": n, "total": ids.len(),
                }).to_string();
                socket.write_all(&(header.len() as u32).to_be_bytes()).unwrap();
                socket.write_all(header.as_bytes()).unwrap();
                socket.write_all(&picture).unwrap();
            }
            return true;
        }
        "send_image" => {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let mut ready = transfer(&listener);
            ready["event"] = "ready_to_use".into();
            reply(ws, id, ready);
            let (mut socket, _) = listener.accept().unwrap();
            let mut all = Vec::new();
            socket.read_to_end(&mut all).unwrap();
            let end = 4 + u32::from_be_bytes(all[..4].try_into().unwrap()) as usize;
            let header: Value = serde_json::from_slice(&all[4..end]).unwrap();
            assert_eq!(header["secKey"], "key");
            assert_eq!(header["fileLength"], all.len() - end);
            s.received = all[end..].to_vec();
            let new = format!("MY_F{:04}", 100 + s.artworks.len());
            s.artworks.insert(0, new.clone());
            // The real TV's last message carries an ID of its own.
            reply(ws, &"other".into(), json!({"event": "image_added", "content_id": new}));
            return true;
        }
        _ => json!({}),
    };
    reply(ws, id, data);
    true
}

fn transfer(listener: &TcpListener) -> Value {
    let port = listener.local_addr().unwrap().port().to_string();
    json!({"conn_info": json!({"ip": "127.0.0.1", "port": port, "key": "key"}).to_string()})
}

pub fn thumbnail(id: &str) -> Vec<u8> {
    format!("jpeg of {id}").into_bytes()
}
