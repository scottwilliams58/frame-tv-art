//! Read-only check against a real TV: `cargo run --example probe -- 192.168.1.194`
//! Changes nothing on the TV, though a TV that doesn't know this app may ask to allow it.

use std::time::Instant;

fn main() {
    let ip = std::env::args().nth(1).and_then(|a| a.parse().ok()).expect("give the TV's address");
    let home = std::env::home_dir().expect("home folder");
    let mut tv = frame_tv::tv::Tv::new(ip, home.join(".cache/frame-tv-art"));
    let start = Instant::now();
    let step = |name: &str, result: String| println!("{:>6.2}s {name}: {result}", start.elapsed().as_secs_f32());

    step("art mode", format!("{:?}", tv.check()));
    step("now", format!("{:?}", tv.now().map(|n| (n.artmode, n.content_id))));
    let art = tv.artworks();
    step("artworks", format!("{:?}", art.as_ref().map(Vec::len)));
    for batch in art.unwrap_or_default().chunks(4).take(2) {
        let got = tv.thumbnails(batch);
        step("thumbnails", format!("{:?}", got.map(|t| t.into_iter().map(|(id, d)| (id, d.len())).collect::<Vec<_>>())));
    }
    step("settings", format!("{:?}", tv.settings()));
    step("mattes", format!("{:?}", tv.mattes().map(|m| m.len())));
    std::thread::sleep(std::time::Duration::from_secs(20));
    step("after a pause", format!("{:?}", tv.now().map(|n| n.artmode)));
}
