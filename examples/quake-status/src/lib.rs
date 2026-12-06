//
// EarthBrowser
//
// Created by Matt Giger on 12/6/2026
// Copyright (c) 2026 Geodata Labs
//

//! The stage 2 reference plugin: a transform. It reads earthquake rows,
//! grades each one from magnitude thresholds and writes a styled point
//! layer. Everything it may call comes from plugin.json through `eb`, and
//! rows cross as plain columns, so there is no Arrow library in here.

earthbrowser_plugin::bindings!();

use eb::{Column, ControlId, Dataset, DatasetId, ErrorCode, Layer, LogLevel, RowFormat, Rows, UiSlot};

const QUERY: &str = r#"{"columns":["lon","lat","mag","place"],"limit":50000}"#;
const LAYER: &str = r#"{"kind":"points","name":"Quake status","altitudeMode":"clampToGround","pickable":true}"#;

struct Status {
    name: &'static str,
    color: u32,
    size: f32,
}

fn status(mag: f32) -> Status {
    if mag >= 6.0 {
        Status { name: "Major", color: 0xdc2626ff, size: 14.0 }
    } else if mag >= 4.5 {
        Status { name: "Moderate", color: 0xfb923cff, size: 9.0 }
    } else {
        Status { name: "Minor", color: 0xfacc15ff, size: 5.0 }
    }
}

struct Quake {
    lon: f32,
    lat: f32,
    mag: f32,
    place: String,
}

struct QuakeStatus {
    _dataset: Dataset,
    request: eb::Request,
    layer: Option<Layer>,
    quakes: Vec<Quake>,
    min_mag: f32,
}

impl Plugin for QuakeStatus {
    fn init(_config: &str) -> Result<Self, String> {
        let dataset = DatasetId::Earthquakes.open().map_err(|e| format!("open earthquakes: {e:?}"))?;
        let request = dataset.query(QUERY, RowFormat::Columns).map_err(|e| format!("query earthquakes: {e:?}"))?;
        Ok(QuakeStatus { _dataset: dataset, request, layer: None, quakes: Vec::new(), min_mag: 2.5 })
    }

    fn on_data(&mut self, request: eb::Request, answer: Result<Rows, ErrorCode>) {
        if request != self.request {
            return
        }
        match answer.map_err(|e| format!("{e:?}")).and_then(|rows| read_quakes(&rows)) {
            Ok(quakes) => {
                self.quakes = quakes;
                self.draw()
            }
            Err(reason) => eb::log(LogLevel::Error, &format!("earthquakes: {reason}")),
        }
    }

    fn on_ui_event(&mut self, event: &str) {
        let Ok(event) = serde_json::from_str::<serde_json::Value>(event) else { return };
        if event["id"].as_str().and_then(ControlId::from_id) == Some(ControlId::MinMag) {
            if let Some(value) = event["value"].as_f64() {
                self.min_mag = value as f32;
                self.draw()
            }
        }
    }
}

impl QuakeStatus {
    fn draw(&mut self) {
        let shown: Vec<&Quake> = self.quakes.iter().filter(|q| q.mag >= self.min_mag).collect();
        if self.layer.is_none() {
            match Layer::create(LAYER) {
                Ok(layer) => self.layer = Some(layer),
                Err(e) => return eb::log(LogLevel::Error, &format!("create layer: {e:?}")),
            }
        }
        let layer = self.layer.as_ref().expect("layer");
        if let Err(e) = layer.update(&layer_rows(&shown)) {
            return eb::log(LogLevel::Error, &format!("update layer: {e:?}"))
        }
        let major = shown.iter().filter(|q| q.mag >= 6.0).count();
        let footnote = serde_json::json!({
            "sections": [{ "type": "footnote", "text": format!("{} shown, {} major. Source: USGS", shown.len(), major) }]
        });
        if let Err(e) = eb::ui_update(UiSlot::Legend, &footnote.to_string()) {
            eb::log(LogLevel::Warn, &format!("legend: {e:?}"))
        }
    }
}

fn read_quakes(rows: &Rows) -> Result<Vec<Quake>, String> {
    let column = |name: &str| rows.column(name).ok_or_else(|| format!("no {name} column"));
    let floats = |name: &str| column(name)?.data.as_f32().ok_or_else(|| format!("{name} is not f32"));
    let (lon, lat) = (floats("lon")?, floats("lat")?);
    let mag = column("mag")?;
    let mags = floats("mag")?;
    let place = column("place")?;
    let places = place.data.as_text().ok_or("place is not text")?;

    let mut quakes = Vec::with_capacity(rows.len());
    for row in 0..rows.len() {
        // A quake with no magnitude cannot be graded
        if !mag.is_valid(row) {
            continue
        }
        quakes.push(Quake {
            lon: lon[row],
            lat: lat[row],
            mag: mags[row],
            place: if place.is_valid(row) { places.get(row).to_string() } else { String::new() },
        })
    }
    Ok(quakes)
}

fn layer_rows(quakes: &[&Quake]) -> Rows {
    let grades: Vec<Status> = quakes.iter().map(|q| status(q.mag)).collect();
    Rows::Columns(vec![
        Column::f32("lon", quakes.iter().map(|q| q.lon).collect()),
        Column::f32("lat", quakes.iter().map(|q| q.lat).collect()),
        Column::f32("size", grades.iter().map(|g| g.size).collect()),
        Column::u32("color", grades.iter().map(|g| g.color).collect()),
        Column::text("label", quakes.iter().map(|q| format!("M{:.1} {}", q.mag, q.place))),
        Column::text("status", grades.iter().map(|g| g.name)),
    ])
}

export_plugin!(QuakeStatus);
