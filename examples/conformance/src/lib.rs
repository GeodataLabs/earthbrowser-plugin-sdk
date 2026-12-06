//
// EarthBrowser
//
// Created by Matt Giger on 12/6/2026
// Copyright (c) 2026 Geodata Labs
//

//! Calls every function of the interface and logs what came back, one
//! line each, for a host's tests to compare. Both hosts (TypeScript, and
//! later Swift) must produce the same lines.

earthbrowser_plugin::bindings!();

use eb::{Column, DatasetId, ErrorCode, Layer, LogLevel, RowFormat, Rows, UiSlot};

fn report(line: String) {
    eb::log(LogLevel::Info, &line)
}

struct Conformance {
    layer: Option<Layer>,
}

impl Plugin for Conformance {
    fn init(config: &str) -> Result<Self, String> {
        if config.contains("\"fail\"") {
            return Err("asked to fail".to_string())
        }
        report(format!("init {config}"));
        report(format!("budget {}", eb::budget_remaining() > 0));
        report(format!("view {}", eb::view_get()));

        // storage: absent, set, present, over quota (1 KB)
        report(format!("storage.get {:?}", eb::storage_get("k")));
        report(format!("storage.set {:?}", eb::storage_set("k", b"value")));
        report(format!("storage.get {:?}", eb::storage_get("k")));
        report(format!("storage.set big {:?}", eb::storage_set("big", &[0u8; 2048])));

        // ui: a declared slot, bad JSON, and a slot the host has not granted
        report(format!("ui.update {:?}", eb::ui_update(UiSlot::Legend, "{\"sections\":[]}")));
        report(format!("ui.update bad {:?}", eb::ui_update(UiSlot::Legend, "{")));
        report(format!("ui.update raw {:?}", eb_bindings::earthbrowser::plugin::ui::update("search", "{}")));

        // layers: a kind not granted, one layer, a second over the cap, a bad buffer
        report(format!("layer.create lines {:?}", Layer::create("{\"kind\":\"lines\"}").map(|_| ())));
        let layer = Layer::create("{\"kind\":\"points\",\"name\":\"t\"}");
        report(format!("layer.create {:?}", layer.as_ref().map(|_| ())));
        report(format!("layer.create second {:?}", Layer::create("{\"kind\":\"points\"}").map(|_| ())));
        let layer = layer.ok();
        if let Some(layer) = &layer {
            report(format!("layer.update bad {:?}", layer.update(&Rows::Arrow(b"not arrow".to_vec()))));
            // A points layer needs lon and lat, and every column the same number of rows
            report(format!("layer.update no lat {:?}", layer.update(&Rows::Columns(vec![Column::f32("lon", vec![1.0])]))));
            let uneven = vec![Column::f32("lon", vec![1.0, 2.0]), Column::f32("lat", vec![1.0])];
            report(format!("layer.update uneven {:?}", layer.update(&Rows::Columns(uneven))));
        }

        // datasets: one not listed (through the raw binding), then the listed one
        report(format!("dataset.open raw {:?}", eb::Dataset::open("alerts").map(|_| ())));
        match DatasetId::Earthquakes.open() {
            Ok(dataset) => report(format!("dataset.query {:?}", dataset.query("{\"limit\":10}", RowFormat::Columns))),
            Err(e) => report(format!("dataset.open {e:?}")),
        }

        // database: requests are numbered in order and answered at on_data
        report(format!("db.exec {:?}", eb::db_exec("create table notes (id integer primary key, body text)", "")));
        report(format!("db.exec {:?}", eb::db_exec("insert into notes (body) values (?), (?)", "[\"a\",\"b\"]")));
        report(format!("db.query {:?}", eb::db_query("select count(*) as n, 'x' as t, 1.5 as f from notes", "[]", RowFormat::Columns)));
        report(format!("db.query write {:?}", eb::db_query("delete from notes", "[]", RowFormat::Columns)));
        report(format!("db.query bad {:?}", eb::db_query("select nothing from nowhere", "[]", RowFormat::Arrow)));

        report(format!("defer {:?}", eb::defer(7)));
        Ok(Conformance { layer })
    }

    fn shutdown(&mut self) {
        // Dropping the handle removes the layer
        self.layer = None;
        report("shutdown".to_string())
    }

    fn on_budget_change(&mut self, grant: &str) {
        report(format!("on_budget_change {grant}"))
    }

    fn on_resume(&mut self, token: u32) {
        report(format!("on_resume {token}"))
    }

    fn on_data(&mut self, request: eb::Request, answer: Result<Rows, ErrorCode>) {
        report(format!("on_data {request} {}", describe(&answer)));
        // The dataset's answer goes back into the database, then onto the layer
        if request == 1 {
            if let Ok(rows) = &answer {
                report(format!("db.ingest {:?}", eb::db_ingest("quakes", rows)));
                if let Some(layer) = &self.layer {
                    report(format!("layer.update {:?}", layer.update(rows)));
                }
                // And once more as an Arrow stream
                if let Ok(dataset) = DatasetId::Earthquakes.open() {
                    report(format!("dataset.query arrow {:?}", dataset.query("{}", RowFormat::Arrow)));
                }
            }
        }
    }

    fn on_ui_event(&mut self, event: &str) {
        report(format!("on_ui_event {event}"))
    }

    fn on_view_change(&mut self, view: &str) {
        report(format!("on_view_change {view}"))
    }
}

/// Every value of an answer, so a host that lowers a column wrongly shows
fn describe(answer: &Result<Rows, ErrorCode>) -> String {
    let columns = match answer {
        Err(e) => return format!("Err({})", e.name()),
        Ok(Rows::Arrow(bytes)) => return format!("arrow {}", !bytes.is_empty()),
        Ok(Rows::Columns(columns)) => columns,
    };
    let mut parts = Vec::new();
    for column in columns {
        let values: Vec<String> = (0..column.len()).map(|row| {
            if !column.is_valid(row) {
                return "null".to_string()
            }
            match &column.data {
                eb::ColumnData::F32(v) => format!("{}", v[row]),
                eb::ColumnData::F64(v) => format!("{}", v[row]),
                eb::ColumnData::S32(v) => format!("{}", v[row]),
                eb::ColumnData::U32(v) => format!("{}", v[row]),
                eb::ColumnData::S64(v) => format!("{}", v[row]),
                eb::ColumnData::Text(v) => v.get(row).to_string(),
            }
        }).collect();
        parts.push(format!("{}=[{}]", column.name, values.join(",")))
    }
    parts.join(" ")
}

export_plugin!(Conformance);
