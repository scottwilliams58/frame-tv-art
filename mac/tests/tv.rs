//! The behaviour BUG_BASH.md says must not be lost, against a pretend TV.

mod common;

use std::thread::sleep;
use std::time::{Duration, Instant};

use common::{FakeTv, thumbnail};
use frame_tv::art::Error;
use frame_tv::settings::{Changes, Matte};
use serde_json::{Value, json};

fn ids(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

fn changes(value: Value) -> Changes {
    serde_json::from_value(value).unwrap()
}

#[test]
fn connects_without_a_token_parameter_when_there_is_none() {
    let tv = FakeTv::start();
    assert_eq!(tv.app().check().unwrap().as_deref(), Some("on"));
    let urls = tv.with(|s| s.urls.clone());
    assert_eq!(urls, ["/api/v2/channels/com.samsung.art-app?name=RnJhbWVBcnRBcHA="]);
}

#[test]
fn asks_for_permission_once_ever() {
    let tv = FakeTv::start();
    tv.with(|s| s.tokens = Some(vec![]));
    for _ in 0..3 {
        tv.app().now().unwrap(); // each one is the app opened again
    }
    assert_eq!(tv.with(|s| s.prompts), 1);
}

#[test]
fn keeps_the_token_that_comes_with_a_refusal() {
    let tv = FakeTv::start();
    tv.with(|s| (s.tokens, s.refuse_first) = (Some(vec![]), true));
    let mut app = tv.app();
    assert!(matches!(app.check(), Err(Error::Unauthorized(Some(_)))));
    assert_eq!(tv.with(|s| s.connections), 1, "a refusal must not be repeated");
    assert_eq!(app.check().unwrap().as_deref(), Some("on"));
    assert_eq!(tv.with(|s| s.prompts), 1);
}

#[test]
fn a_refused_token_is_dropped_so_the_tv_asks_again() {
    let tv = FakeTv::start();
    tv.with(|s| s.tokens = Some(vec![]));
    std::fs::write(tv.tokens.path().join("samsung_tv_token_127.0.0.1.txt"), "stale").unwrap();
    let mut app = tv.app();
    assert!(matches!(app.check(), Err(Error::Unauthorized(None))));
    assert!(app.check().is_ok());
    assert_eq!(tv.with(|s| s.prompts), 1);
}

#[test]
fn lists_each_artwork_once() {
    let tv = FakeTv::start();
    assert_eq!(tv.app().artworks().unwrap(), ids(&["MY_F0001", "SAM-S1", "MY_F0002"]));
}

#[test]
fn now_works_even_if_the_artwork_is_unknown() {
    let tv = FakeTv::start();
    tv.with(|s| s.current = None);
    let now = tv.app().now().unwrap();
    assert_eq!((now.artmode.as_str(), now.content_id), ("on", None));
}

#[test]
fn receives_every_thumbnail() {
    let tv = FakeTv::start();
    let list = ids(&["MY_F0001", "SAM-S1"]);
    let expected: Vec<_> = list.iter().map(|id| (id.clone(), thumbnail(id))).collect();
    assert_eq!(tv.app().thumbnails(&list).unwrap(), expected);
}

#[test]
fn uploads_the_picture_unchanged() {
    let tv = FakeTv::start();
    let jpeg: Vec<u8> = (0..3_000_000u32).map(|n| (n % 251) as u8).collect();
    let id = tv.app().upload(&jpeg, "modern_polar").unwrap();
    assert_eq!(tv.app().artworks().unwrap()[0], id);
    tv.with(|s| {
        assert!(s.received == jpeg);
        assert_eq!(s.sent[0]["matte_id"], "modern_polar");
    });
}

#[test]
fn never_repeats_an_upload_or_a_removal() {
    let tv = FakeTv::start();
    let mut app = tv.app();
    tv.with(|s| s.drop_on = Some("send_image".into()));
    assert!(app.upload(b"jpeg", "none").is_err());
    tv.with(|s| s.drop_on = Some("delete_image_list".into()));
    assert!(app.remove(&ids(&["MY_F0002"])).is_err());
    assert_eq!(tv.changes(), ["send_image", "delete_image_list"]);
}

#[test]
fn repeats_a_harmless_request_once_when_the_connection_drops() {
    let tv = FakeTv::start();
    tv.with(|s| s.drop_on = Some("get_content_list".into()));
    assert!(tv.app().artworks().is_ok());
    assert_eq!(tv.with(|s| s.connections), 2);
}

#[test]
fn replaces_an_idle_connection_the_tv_closed() {
    let tv = FakeTv::start();
    let mut app = tv.app();
    tv.with(|s| s.close_after_answer = true);
    app.set_art_mode(true).unwrap();
    tv.with(|s| s.close_after_answer = false);
    sleep(Duration::from_millis(80));
    // An upload is never repeated, so this only works if the dead one is noticed first.
    app.upload(b"jpeg", "none").unwrap();
    assert_eq!(tv.with(|s| s.connections), 2);
}

#[test]
fn keeps_an_idle_connection_that_still_answers() {
    let tv = FakeTv::start();
    let mut app = tv.app();
    for _ in 0..3 {
        app.now().unwrap();
        sleep(Duration::from_millis(80));
    }
    assert_eq!(tv.with(|s| s.connections), 1);
}

#[test]
fn leaves_a_gap_between_display_requests() {
    let tv = FakeTv::start();
    let mut app = tv.app();
    app.show("MY_F0002").unwrap();
    let start = Instant::now();
    app.show("MY_F0001").unwrap();
    assert!(start.elapsed() >= Duration::from_millis(140));
}

#[test]
fn repeats_a_display_request_the_tv_missed() {
    let tv = FakeTv::start();
    tv.with(|s| s.ignore_shows = 1);
    tv.app().show("MY_F0002").unwrap();
    assert_eq!(tv.with(|s| s.current.clone()).as_deref(), Some("MY_F0002"));
    tv.with(|s| s.ignore_shows = 2);
    assert!(matches!(tv.app().show("MY_F0001"), Err(Error::Timeout)));
}

#[test]
fn a_removal_reports_what_the_tv_kept() {
    let tv = FakeTv::start();
    tv.with(|s| s.locked = ids(&["MY_F0001"]));
    let result = tv.app().remove(&ids(&["MY_F0001", "MY_F0002"])).unwrap();
    assert_eq!((result.deleted, result.kept), (ids(&["MY_F0002"]), ids(&["MY_F0001"])));
}

#[test]
fn reads_every_setting_the_window_shows() {
    let tv = FakeTv::start();
    let expected = json!({
        "brightness": "7", "color_temperature": "-2", "motion_timer": "30",
        "motion_sensitivity": "3", "brightness_sensor": "on", "display_timer": "15", "shuffle": true,
    });
    assert_eq!(Value::from(tv.app().settings().unwrap()), expected);
}

#[test]
fn sends_only_the_settings_that_changed() {
    let tv = FakeTv::start();
    tv.app().change_settings(&changes(json!({"brightness": 0, "brightness_sensor": false}))).unwrap();
    assert_eq!(tv.changes(), ["set_brightness", "set_brightness_sensor_setting"]);
    tv.with(|s| {
        let set: Vec<_> = s.sent.iter().filter(|r| r["value"] != Value::Null).collect();
        assert_eq!((&set[0]["value"], &set[1]["value"]), (&json!(0), &json!("off")));
    });
}

#[test]
fn a_slideshow_change_keeps_the_rest() {
    for legacy in [false, true] {
        for (change, value, kind) in [
            (json!({"shuffle": false}), "15", "slideshow"),
            (json!({"display_timer": "60"}), "60", "shuffleslideshow"),
            (json!({"display_timer": "off"}), "off", "shuffleslideshow"),
        ] {
            let tv = FakeTv::start();
            tv.with(|s| s.legacy_slideshow = legacy);
            tv.app().change_settings(&changes(change)).unwrap();
            let expected = json!({"value": value, "type": kind, "category_id": "MY-C0004"});
            assert_eq!(tv.with(|s| s.slideshow.clone()), expected);
        }
    }
}

#[test]
fn reports_a_refused_slideshow_time_at_once() {
    let tv = FakeTv::start();
    let mut app = tv.app();
    let start = Instant::now();
    let result = app.change_settings(&changes(json!({"display_timer": "3", "shuffle": true})));
    assert!(matches!(result, Err(Error::Rejected { code, .. }) if code == "-7"));
    assert!(start.elapsed() < Duration::from_millis(500));
    assert_eq!(tv.changes(), ["set_slideshow_status"]);
}

#[test]
fn rotates_the_users_pictures_if_the_tv_is_on_recent() {
    let tv = FakeTv::start();
    tv.with(|s| s.slideshow["category_id"] = "MY-C0008".into());
    tv.app().change_settings(&changes(json!({"display_timer": "60"}))).unwrap();
    assert_eq!(tv.with(|s| s.slideshow["category_id"].clone()), "MY-C0002");
}

#[test]
fn changing_settings_leaves_art_mode_as_it_was() {
    for mode in ["on", "off"] {
        let tv = FakeTv::start();
        tv.with(|s| (s.artmode, s.switches_itself_on) = (mode.into(), true));
        tv.app().change_settings(&changes(json!({"brightness": 4}))).unwrap();
        assert_eq!(tv.with(|s| s.artmode.clone()), mode);
    }
}

#[test]
fn settings_right_after_turning_art_mode_on_keep_it_on() {
    let tv = FakeTv::start();
    let mut app = tv.app();
    app.set_art_mode(true).unwrap();
    // A real TV may still answer "off" for a moment, then switch.
    tv.with(|s| (s.artmode, s.switches_itself_on) = ("off".into(), true));
    app.change_settings(&changes(json!({"brightness": 4}))).unwrap();
    assert_eq!(tv.with(|s| s.artmode.clone()), "on");
}

#[test]
fn rejects_settings_the_tv_does_not_take() {
    for bad in [json!({"brightness": 11}), json!({"color_temperature": 6}),
                json!({"display_timer": "180"}), json!({"motion_sensitivity": "4"})] {
        assert!(!changes(bad).are_valid());
    }
    assert!(changes(json!({"brightness": 0, "color_temperature": -5, "display_timer": "off"})).are_valid());
    assert!(serde_json::from_value::<Changes>(json!({"volume": 3})).is_err());
}

#[test]
fn pairs_each_matte_with_each_color() {
    let tv = FakeTv::start();
    let matte = |t: &str| Matte { matte_type: t.into(), color: ids(&["black", "polar"]) };
    assert_eq!(tv.app().mattes().unwrap(), [matte("modern"), matte("shadowbox")]);
}
