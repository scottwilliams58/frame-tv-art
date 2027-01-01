//! One TV, and the care it needs: a single connection that is kept open, checked when
//! idle and replaced when lost, and one request at a time. BUG_BASH.md has the history
//! behind the timings here.

use std::cell::Cell;
use std::net::IpAddr;
use std::path::PathBuf;
use std::thread::sleep;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{Map, Value};

use crate::art::{Art, Endpoint, Error, Result};
use crate::settings::{self, Changes, Matte};
use crate::token::TokenFile;

/// How long things may take. Tests shorten these.
#[derive(Clone, Copy)]
pub struct Timing {
    /// Opening a connection, including the user choosing Allow on the TV.
    pub pairing: Duration,
    pub request: Duration,
    pub now: Duration,
    pub upload: Duration,
    pub delete: Duration,
    /// Check a connection that sat unused for this long before using it again.
    pub idle: Duration,
    pub ping: Duration,
    /// Pause before repeating something that failed.
    pub retry_pause: Duration,
    /// A 2024 Frame never answered a display request sent about 2 s after another one.
    /// The exact time it needs is a guess.
    pub show_gap: Duration,
    pub show: Duration,
    /// How long to watch for the TV turning Art Mode on by itself after a change.
    pub art_mode_watch: Duration,
    /// The TV may still report "off" for a moment after being asked to turn Art Mode on.
    pub art_mode_settle: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        let s = Duration::from_secs;
        Timing {
            pairing: s(90),
            request: s(25),
            now: s(6),
            upload: s(95),
            delete: s(45),
            idle: s(5),
            ping: s(2),
            retry_pause: Duration::from_millis(1500),
            show_gap: s(3),
            show: s(8),
            art_mode_watch: s(2),
            art_mode_settle: s(10),
        }
    }
}

/// What to do when a call fails.
#[derive(Clone, Copy, PartialEq)]
enum Retry {
    /// For uploads and removals: the first attempt may have reached the TV.
    Never,
    IfLost,
    IfLostOrLate,
}

#[derive(Serialize)]
pub struct Now {
    pub artmode: String,
    pub content_id: Option<String>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Removal {
    pub deleted: Vec<String>,
    pub kept: Vec<String>,
}

pub struct Tv {
    ip: IpAddr,
    endpoint: Endpoint,
    token_dir: PathBuf,
    timing: Timing,
    art: Option<Art>,
    last_used: Instant,
    last_shown: Option<Instant>,
    asked_for_art: Option<Instant>,
}

impl Tv {
    pub fn new(ip: IpAddr, token_dir: PathBuf) -> Self {
        Self::at(Endpoint::tv(ip), token_dir, Timing::default())
    }

    pub fn at(endpoint: Endpoint, token_dir: PathBuf, timing: Timing) -> Self {
        Tv {
            ip: endpoint.addr.ip(),
            endpoint,
            token_dir,
            timing,
            art: None,
            last_used: Instant::now(),
            last_shown: None,
            asked_for_art: None,
        }
    }

    fn run<T>(
        &mut self,
        limit: Duration,
        retry: Retry,
        mut call: impl FnMut(&mut Art) -> Result<T>,
    ) -> Result<T> {
        let mut retried = false;
        loop {
            let result = self.ready().and_then(|art| {
                art.deadline = Instant::now() + limit;
                call(art)
            });
            let error = match result {
                Ok(value) => {
                    self.last_used = Instant::now();
                    return Ok(value);
                }
                Err(e) => e,
            };
            log::warn!("TV call failed: {error}");
            // After a plain "no" the connection is still good.
            if !matches!(error, Error::Rejected { .. }) {
                self.art = None;
            }
            let again = match error {
                Error::Lost(_) => retry != Retry::Never,
                Error::Timeout => retry == Retry::IfLostOrLate,
                _ => false,
            };
            if retried || !again {
                return Err(error);
            }
            retried = true;
            sleep(self.timing.retry_pause);
        }
    }

    /// The open connection, or a new one. Nothing has been sent when this replaces a
    /// dead connection, so it is safe for uploads and removals too.
    fn ready(&mut self) -> Result<&mut Art> {
        let idle = self.last_used.elapsed() >= self.timing.idle;
        let usable = self.art.as_mut().is_some_and(|art| !idle || art.answers(self.timing.ping));
        if !usable {
            self.art = None;
            self.art = Some(self.connect()?);
        }
        Ok(self.art.as_mut().expect("just connected"))
    }

    fn connect(&self) -> Result<Art> {
        let file = TokenFile::find(&self.token_dir, self.ip)?;
        let save = |token: &str| {
            if let Err(e) = file.save(token) {
                log::error!("Could not save the TV's permission token: {e}");
            }
        };
        log::info!("Connecting to the TV");
        let token = file.read();
        match Art::open(self.endpoint, token.as_deref(), Instant::now() + self.timing.pairing) {
            Ok((art, new_token)) => {
                if let Some(token) = new_token {
                    save(&token);
                }
                log::info!("Connected");
                Ok(art)
            }
            Err(Error::Unauthorized(new_token)) => {
                // With a token, the next attempt can match the permission the user gives.
                // Without one ours is no good, so clear it and the TV will ask again.
                save(new_token.as_deref().unwrap_or_default());
                Err(Error::Unauthorized(new_token))
            }
            Err(e) => Err(e),
        }
    }

    /// Art Mode's state, or None if this TV has no Art Mode.
    pub fn check(&mut self) -> Result<Option<String>> {
        if !self.endpoint.supports_art()? {
            return Ok(None);
        }
        self.run(self.timing.request, Retry::IfLost, Art::art_mode).map(Some)
    }

    pub fn now(&mut self) -> Result<Now> {
        // The window works without this, so don't hold up other calls for long.
        self.run(self.timing.now, Retry::Never, |art| {
            Ok(Now { artmode: art.art_mode()?, content_id: art.current()? })
        })
    }

    pub fn artworks(&mut self) -> Result<Vec<String>> {
        self.run(self.timing.request, Retry::IfLost, Art::artworks)
    }

    pub fn thumbnails(&mut self, ids: &[String]) -> Result<Vec<(String, Vec<u8>)>> {
        self.run(self.timing.request, Retry::Never, |art| art.thumbnails(ids))
    }

    pub fn show(&mut self, id: &str) -> Result<()> {
        let Timing { show, show_gap, .. } = self.timing;
        let last = Cell::new(self.last_shown);
        // Showing the same artwork twice is harmless, so repeat it if it gets lost.
        let result = self.run(show, Retry::IfLostOrLate, |art| {
            if let Some(last) = last.get() {
                sleep(show_gap.saturating_sub(last.elapsed()));
            }
            art.deadline = Instant::now() + show;
            let result = art.show(id);
            last.set(Some(Instant::now()));
            result
        });
        self.last_shown = last.get();
        self.asked_for_art = self.last_shown; // showing an artwork turns Art Mode on
        result
    }

    pub fn upload(&mut self, jpeg: &[u8], matte: &str) -> Result<String> {
        self.run(self.timing.upload, Retry::Never, |art| art.upload(jpeg, matte))
    }

    pub fn remove(&mut self, ids: &[String]) -> Result<Removal> {
        self.run(self.timing.delete, Retry::Never, |art| {
            match art.delete(ids) {
                // One artwork the TV won't delete can fail a batch that partly worked.
                Err(e @ Error::Rejected { .. }) => log::warn!("Part of a removal failed: {e}"),
                other => other?,
            }
            // The list shows what was really deleted; the TV's reply may not.
            let left = art.artworks()?;
            let (kept, deleted) = ids.iter().cloned().partition(|id| left.contains(id));
            Ok(Removal { deleted, kept })
        })
    }

    pub fn set_art_mode(&mut self, on: bool) -> Result<()> {
        self.asked_for_art = on.then(Instant::now);
        self.run(self.timing.request, Retry::IfLost, |art| art.set_art_mode(on))
    }

    pub fn settings(&mut self) -> Result<Map<String, Value>> {
        self.run(self.timing.request, Retry::IfLost, settings::read)
    }

    pub fn mattes(&mut self) -> Result<Vec<Matte>> {
        self.run(self.timing.request, Retry::IfLost, settings::mattes)
    }

    /// Send changed settings. Some TVs turn Art Mode on when a setting changes, so if
    /// it was off and the user didn't just ask for it, turn it off again.
    pub fn change_settings(&mut self, changes: &Changes) -> Result<()> {
        let Timing { now, art_mode_watch, art_mode_settle, .. } = self.timing;
        let just_asked = self.asked_for_art.is_some_and(|t| t.elapsed() < art_mode_settle);
        log::info!("Changing {changes:?}");
        self.run(self.timing.request, Retry::IfLost, |art| {
            let was_off = !just_asked && art.art_mode()? == "off";
            let result = changes.send(art);
            if was_off {
                art.deadline = Instant::now() + art_mode_watch + now;
                match keep_art_mode_off(art, art_mode_watch) {
                    Ok(true) => log::warn!("TV turned Art Mode on after {changes:?}; undone"),
                    Ok(false) => {}
                    // The settings themselves were handled; don't report them as failed.
                    Err(e) => log::warn!("Could not check that Art Mode stayed off: {e}"),
                }
            }
            result
        })
    }
}

fn keep_art_mode_off(art: &mut Art, watch: Duration) -> Result<bool> {
    let until = Instant::now() + watch;
    loop {
        if art.art_mode()? == "on" {
            art.set_art_mode(false)?;
            return Ok(true);
        }
        if Instant::now() >= until {
            return Ok(false);
        }
        sleep(Duration::from_millis(250));
    }
}
