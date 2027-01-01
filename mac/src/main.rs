//! The Mac app: one window showing `ui/`, and the commands that page can call.

use std::collections::HashMap;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use frame_tv::art::{Error, Result};
use frame_tv::settings::{Changes, Matte};
use frame_tv::tv::{Now, Removal, Tv};
use serde::Serialize;
use serde_json::{Map, Value};
use tauri::ipc::{InvokeBody, Request};
use tauri::menu::{AboutMetadata, MenuBuilder, MenuItemBuilder, SubmenuBuilder};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

const MAX_UPLOAD: usize = 100 * 1024 * 1024;

struct Tvs {
    token_dir: PathBuf,
    open: Mutex<HashMap<IpAddr, Arc<Mutex<Tv>>>>,
}

/// True while pictures are being sent, when closing the window would lose the rest.
#[derive(Default)]
struct Sending(AtomicBool);

#[derive(Debug, Serialize)]
struct Failure {
    error: String,
    /// The TV is asking the user to allow this app.
    pairing: bool,
}

type Reply<T> = std::result::Result<T, Failure>;

fn failure(error: impl Into<String>) -> Failure {
    Failure { error: error.into(), pairing: false }
}

/// Run `call` with the TV at `ip`, away from the window's thread. `problem` is what
/// the user reads if it fails; the cause goes to the log.
async fn with_tv<T: Send + 'static>(
    tvs: State<'_, Tvs>,
    ip: &str,
    problem: &'static str,
    call: impl FnOnce(&mut Tv) -> Result<T> + Send + 'static,
) -> Reply<T> {
    let ip = tv_address(ip).ok_or_else(|| failure("That is not a TV address"))?;
    let tv = tvs
        .open
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(ip)
        .or_insert_with(|| Arc::new(Mutex::new(Tv::new(ip, tvs.token_dir.clone()))))
        .clone();
    tauri::async_runtime::spawn_blocking(move || {
        call(&mut tv.lock().unwrap_or_else(PoisonError::into_inner))
    })
    .await
    .map_err(|e| {
        log::error!("{problem}: {e}");
        failure(problem)
    })?
    .map_err(|e| {
        log::error!("{problem}: {e}");
        match e {
            Error::Unauthorized(_) => {
                Failure { error: "The TV has not allowed this app yet".into(), pairing: true }
            }
            Error::NoRoute => failure(
                "This Mac can't reach the TV. If macOS asks, allow Frame TV Art to find devices \
                 on your network. You can also turn it on in System Settings, Privacy & \
                 Security, Local Network",
            ),
            Error::Rejected { request, code } if code == "-7" && request.contains("slideshow") => {
                failure(
                    "The TV refused that slideshow. It may not offer that time, or it may have \
                     no art to rotate",
                )
            }
            Error::Rejected { code, .. } => {
                failure(format!("{problem}. The TV refused it (error {code})"))
            }
            Error::Timeout => failure(format!("{problem}. The TV didn't answer in time")),
            _ => failure(problem),
        }
    })
}

/// Addresses a TV can have: no names, and nothing that points back at this Mac.
fn tv_address(text: &str) -> Option<IpAddr> {
    let ip: IpAddr = text.trim().parse().ok()?;
    let link_local = match ip.to_canonical() {
        IpAddr::V4(ip) => ip.is_link_local(),
        IpAddr::V6(ip) => ip.is_unicast_link_local(),
    };
    let same = ip.to_canonical();
    (!link_local && !same.is_loopback() && !same.is_multicast() && !same.is_unspecified())
        .then_some(ip)
}

/// Artwork and matte IDs: letters, digits, underscore and hyphen only.
fn safe_id(id: &str) -> bool {
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn check_ids(ids: &[String]) -> Reply<()> {
    if ids.is_empty() || !ids.iter().all(|id| safe_id(id)) {
        return Err(failure("That is not an artwork on the TV"));
    }
    Ok(())
}

/// Art Mode's state, or null if the TV has no Art Mode.
#[tauri::command]
async fn connect(tvs: State<'_, Tvs>, ip: String) -> Reply<Option<String>> {
    with_tv(tvs, &ip, "Could not connect to the TV", Tv::check).await
}

#[tauri::command]
async fn now(tvs: State<'_, Tvs>, ip: String) -> Reply<Now> {
    with_tv(tvs, &ip, "Could not read what the TV is showing", Tv::now).await
}

#[tauri::command]
async fn artworks(tvs: State<'_, Tvs>, ip: String) -> Reply<Vec<String>> {
    with_tv(tvs, &ip, "Could not load your art", Tv::artworks).await
}

/// Artwork ID to data URL.
#[tauri::command]
async fn thumbnails(
    tvs: State<'_, Tvs>,
    ip: String,
    ids: Vec<String>,
) -> Reply<HashMap<String, String>> {
    check_ids(&ids)?;
    let pictures =
        with_tv(tvs, &ip, "Could not load thumbnails", move |tv| tv.thumbnails(&ids)).await?;
    Ok(pictures
        .into_iter()
        .map(|(id, data)| (id, format!("data:image/jpeg;base64,{}", BASE64.encode(data))))
        .collect())
}

/// The JPEG is the request's raw body; the address and matte are headers.
#[tauri::command]
async fn upload(tvs: State<'_, Tvs>, request: Request<'_>) -> Reply<String> {
    let header = |name| request.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or("");
    let (ip, matte) = (header("ip").to_string(), header("matte").to_string());
    let InvokeBody::Raw(jpeg) = request.body() else {
        return Err(failure("No picture to send"));
    };
    if !jpeg.starts_with(&[0xff, 0xd8, 0xff]) || jpeg.len() > MAX_UPLOAD {
        return Err(failure("This picture can't be sent"));
    }
    if !safe_id(&matte) {
        return Err(failure("That is not a matte on the TV"));
    }
    let jpeg = jpeg.clone();
    with_tv(tvs, &ip, "Upload to the TV failed", move |tv| tv.upload(&jpeg, &matte)).await
}

#[tauri::command]
async fn show(tvs: State<'_, Tvs>, ip: String, id: String) -> Reply<()> {
    check_ids(std::slice::from_ref(&id))?;
    with_tv(tvs, &ip, "Could not show the artwork", move |tv| tv.show(&id)).await
}

#[tauri::command]
async fn remove(tvs: State<'_, Tvs>, ip: String, ids: Vec<String>) -> Reply<Removal> {
    check_ids(&ids)?;
    with_tv(tvs, &ip, "Could not confirm the removal with the TV", move |tv| tv.remove(&ids)).await
}

#[tauri::command]
async fn set_art_mode(tvs: State<'_, Tvs>, ip: String, on: bool) -> Reply<()> {
    with_tv(tvs, &ip, "Could not change Art Mode", move |tv| tv.set_art_mode(on)).await
}

#[tauri::command]
async fn settings(tvs: State<'_, Tvs>, ip: String) -> Reply<Map<String, Value>> {
    with_tv(tvs, &ip, "Could not read the settings from your TV", Tv::settings).await
}

#[tauri::command]
async fn change_settings(tvs: State<'_, Tvs>, ip: String, changes: Changes) -> Reply<()> {
    if !changes.are_valid() {
        return Err(failure("The TV doesn't accept that setting"));
    }
    with_tv(tvs, &ip, "Could not save settings", move |tv| tv.change_settings(&changes)).await
}

#[tauri::command]
async fn mattes(tvs: State<'_, Tvs>, ip: String) -> Reply<Vec<Matte>> {
    with_tv(tvs, &ip, "Could not load the mattes", Tv::mattes).await
}

#[tauri::command]
fn set_sending(sending: State<'_, Sending>, on: bool) {
    sending.0.store(on, Ordering::Relaxed);
}

/// Whether to hold off closing. The first try while sending warns; the next one closes.
fn hold_close(app: &AppHandle) -> bool {
    let sending = app.state::<Sending>().0.swap(false, Ordering::Relaxed);
    if sending {
        let _ = app.emit("close-held", ());
    }
    sending
}

fn add_menu(app: &tauri::App) -> tauri::Result<()> {
    // Not the built-in Quit item, which ends the app without asking hold_close().
    let quit = MenuItemBuilder::with_id("quit", "Quit Frame TV Art").accelerator("Cmd+Q").build(app)?;
    let main = SubmenuBuilder::new(app, "Frame TV Art")
        .about(Some(AboutMetadata::default()))
        .separator()
        .hide()
        .hide_others()
        .show_all()
        .separator()
        .item(&quit)
        .build()?;
    let edit = SubmenuBuilder::new(app, "Edit")
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    let window =
        SubmenuBuilder::new(app, "Window").minimize().fullscreen().separator().close_window().build()?;
    app.set_menu(MenuBuilder::new(app).items(&[&main, &edit, &window]).build()?)?;
    app.on_menu_event(|app, event| {
        if event.id() == "quit" && !hold_close(app) {
            app.exit(0);
        }
    });
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_log::Builder::new().level(log::LevelFilter::Info).build())
        .manage(Sending::default())
        .setup(|app| {
            // The Python app's folder, so a TV that allowed it doesn't ask again.
            let token_dir = app.path().home_dir()?.join(".cache/frame-tv-art");
            app.manage(Tvs { token_dir, open: Mutex::default() });
            add_menu(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event
                && hold_close(window.app_handle())
            {
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            connect, now, artworks, thumbnails, upload, show, remove, set_art_mode, settings,
            change_settings, mattes, set_sending
        ])
        .run(tauri::generate_context!())
        .expect("could not start Frame TV Art");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_addresses_a_tv_can_have() {
        for good in ["192.168.1.194", " 10.0.0.5 ", "fd00::12"] {
            assert!(tv_address(good).is_some(), "{good}");
        }
        for bad in ["", "tv.local", "127.0.0.1", "::1", "::ffff:127.0.0.1", "169.254.1.1",
                    "fe80::1", "224.0.0.1", "0.0.0.0", "192.168.1"] {
            assert!(tv_address(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn ids_cannot_carry_anything_else() {
        assert!(safe_id("MY_F0002") && safe_id("SAM-S10001"));
        assert!(!safe_id("") && !safe_id("a b") && !safe_id("a\"b") && !safe_id("../x"));
    }
}
