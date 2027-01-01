//! Art Mode settings and mattes: what the TV reports, and what it accepts.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::art::{Art, Error, Result, embedded};

const DISPLAY_TIMERS: [&str; 11] =
    ["off", "1", "3", "5", "10", "15", "30", "60", "180", "720", "1440"];
const MOTION_TIMERS: [&str; 7] = ["off", "5", "15", "30", "60", "120", "240"];

/// Only the settings the user changed.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Changes {
    pub brightness: Option<i64>,
    pub color_temperature: Option<i64>,
    pub brightness_sensor: Option<bool>,
    pub display_timer: Option<String>,
    pub shuffle: Option<bool>,
    pub motion_timer: Option<String>,
    pub motion_sensitivity: Option<String>,
}

impl Changes {
    pub fn are_valid(&self) -> bool {
        let known = |value: &Option<String>, list: &[&str]| {
            value.as_deref().is_none_or(|v| list.contains(&v))
        };
        self.brightness.is_none_or(|v| (0..=10).contains(&v))
            && self.color_temperature.is_none_or(|v| (-5..=5).contains(&v))
            && known(&self.display_timer, &DISPLAY_TIMERS)
            && known(&self.motion_timer, &MOTION_TIMERS)
            && known(&self.motion_sensitivity, &["1", "2", "3"])
    }

    pub fn send(&self, art: &mut Art) -> Result<()> {
        let mut set = |name: &str, value: Value| {
            art.request(json!({"request": format!("set_{name}"), "value": value})).map(drop)
        };
        if let Some(v) = self.brightness {
            set("brightness", v.into())?;
        }
        if let Some(v) = self.color_temperature {
            set("color_temperature", v.into())?;
        }
        if let Some(v) = &self.motion_timer {
            set("motion_timer", v.as_str().into())?;
        }
        if let Some(v) = &self.motion_sensitivity {
            set("motion_sensitivity", v.as_str().into())?;
        }
        if let Some(v) = self.brightness_sensor {
            set("brightness_sensor_setting", if v { "on" } else { "off" }.into())?;
        }
        if self.shuffle.is_some() || self.display_timer.is_some() {
            self.send_slideshow(art)?;
        }
        Ok(())
    }

    /// One command sets duration, order and category together, and leaving out the
    /// duration stops the slideshow, so fill the gaps from the TV's current status.
    fn send_slideshow(&self, art: &mut Art) -> Result<()> {
        let status = slideshow_status(art)?.unwrap_or_default();
        let timer = self
            .display_timer
            .clone()
            .or_else(|| display_timer(&status))
            .ok_or_else(|| Error::Unexpected("no current display time".into()))?;
        let shuffle = self.shuffle.or_else(|| shuffles(&status)).unwrap_or(false);
        let category = status["category_id"].as_str().filter(|c| !c.is_empty());
        slideshow_request(
            art,
            "set",
            json!({
                "value": timer,
                "category_id": category.unwrap_or("MY-C0002"),
                "type": if shuffle { "shuffleslideshow" } else { "slideshow" },
            }),
        )?;
        Ok(())
    }
}

/// Use the 2022 and later command, or the older one if the TV rejects it.
fn slideshow_request(art: &mut Art, verb: &str, mut request: Value) -> Result<Value> {
    request["request"] = format!("{verb}_slideshow_status").into();
    match art.request(request.clone()) {
        Err(Error::Rejected(_)) => {
            request["request"] = format!("{verb}_auto_rotation_status").into();
            art.request(request)
        }
        other => other,
    }
}

/// None if this TV doesn't report one.
fn slideshow_status(art: &mut Art) -> Result<Option<Value>> {
    match slideshow_request(art, "get", json!({})) {
        Ok(status) => Ok(Some(status)),
        Err(Error::Rejected(why)) => {
            log::warn!("TV did not report its slideshow: {why}");
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

fn display_timer(status: &Value) -> Option<String> {
    let value = match &status["value"] {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        _ => return None,
    };
    Some(if value == "0" { "off".into() } else { value })
}

fn shuffles(status: &Value) -> Option<bool> {
    status["type"].as_str().filter(|t| !t.is_empty()).map(|t| t == "shuffleslideshow")
}

/// Every setting the TV reports, by the names `Changes` uses.
pub fn read(art: &mut Art) -> Result<Map<String, Value>> {
    let mut settings = flatten(&art.request(json!({"request": "get_artmode_settings"}))?);
    if let Some(status) = slideshow_status(art)? {
        if let Some(timer) = display_timer(&status) {
            settings.insert("display_timer".into(), timer.into());
        }
        if let Some(shuffle) = shuffles(&status) {
            settings.insert("shuffle".into(), shuffle.into());
        }
    }
    Ok(settings)
}

/// The TV answers with a `data` list of items, or older ones with plain fields.
fn flatten(answer: &Value) -> Map<String, Value> {
    let items = match embedded(&answer["data"]) {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|i| Some((i["item"].as_str()?.to_string(), i["value"].clone())))
            .collect(),
        _ => answer.as_object().cloned().unwrap_or_default(),
    };
    items
        .into_iter()
        .filter(|(name, _)| !matches!(name.as_str(), "event" | "request_id" | "id" | "data"))
        .map(|(name, value)| match name.as_str() {
            "brightness_sensor_setting" => ("brightness_sensor".into(), value),
            _ => (name, value),
        })
        .collect()
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Matte {
    pub matte_type: String,
    pub color: Vec<String>,
}

/// The TV's mattes. A matte ID is "<type>_<color>", "<type>" or "none".
pub fn mattes(art: &mut Art) -> Result<Vec<Matte>> {
    let answer = art.request(json!({"request": "get_matte_list"}))?;
    let types = embedded(&answer["matte_type_list"]).or_else(|| embedded(&answer["matte_list"]));
    let colors = names(embedded(&answer["matte_color_list"]), &["color", "matte_color"]);
    Ok(names(types, &["matte_type", "type", "matte_id"])
        .into_iter()
        .map(|matte_type| Matte { matte_type, color: colors.clone() })
        .collect())
}

fn names(list: Option<Value>, keys: &[&str]) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for item in list.as_ref().and_then(Value::as_array).into_iter().flatten() {
        let name = item.as_str().or_else(|| keys.iter().find_map(|k| item[k].as_str()));
        if let Some(name) = name
            && !name.is_empty()
            && name != "none"
            && !found.iter().any(|f| f == name)
        {
            found.push(name.into());
        }
    }
    found
}
