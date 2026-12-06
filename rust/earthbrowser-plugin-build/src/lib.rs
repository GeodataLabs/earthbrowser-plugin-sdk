//
// EarthBrowser
//
// Created by Matt Giger on 12/6/2026
// Copyright (c) 2026 Geodata Labs
//

//! Generates a plugin's bindings from its `plugin.json`. Call from `build.rs`:
//!
//! ```ignore
//! fn main() {
//!     earthbrowser_plugin_build::generate()
//! }
//! ```
//!
//! What the manifest grants decides what exists: each permission is one WIT
//! interface, and the generated world imports only the granted ones. The
//! `Plugin` trait requires the handlers the manifest implies, and the names
//! of the manifest's parts (datasets, UI slots, controls, tables) become
//! enums and constants. The rules here mirror `host/grants.ts`.

use serde_json::Value;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::{env, fs};

const INTERFACES: &str = include_str!("../../../wit/earthbrowser-plugin.wit");
const PACKAGE: &str = "earthbrowser::plugin";

/// What a manifest grants, by interface
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Grants {
    pub datasets: Vec<String>,
    pub layers: bool,
    pub ui: Vec<String>,
    pub controls: Vec<String>,
    pub view: bool,
    pub storage: bool,
    pub database: bool,
    pub tables: Vec<String>,
}

impl Grants {
    pub fn from_manifest(manifest: &Value) -> Grants {
        let permissions = &manifest["permissions"];
        let texts = |value: &Value| -> Vec<String> {
            value.as_array().map(|list| list.iter().filter_map(|v| v.as_str().map(String::from)).collect()).unwrap_or_default()
        };
        let ui = texts(&permissions["ui"]);
        let mut controls = Vec::new();
        if ui.iter().any(|slot| slot == "controls") {
            let mut blocks = vec![&manifest["ui"]["controls"]];
            if let Some(layers) = manifest["ui"]["layers"].as_array() {
                blocks.extend(layers.iter().map(|layer| &layer["controls"]));
            }
            for block in blocks {
                for control in block.as_array().into_iter().flatten() {
                    if let Some(id) = control["id"].as_str() {
                        if !controls.iter().any(|c| c == id) {
                            controls.push(id.to_string())
                        }
                    }
                }
            }
        }
        let tables = manifest["database"]["sources"].as_array().into_iter().flatten()
            .filter_map(|source| source["table"].as_str().map(String::from)).collect();
        Grants {
            datasets: texts(&permissions["datasets"]),
            layers: permissions["layers"].is_object(),
            ui,
            controls,
            view: permissions["view"] == "read",
            storage: permissions["storage"].is_object(),
            database: permissions["database"].is_string() || permissions["database"].is_object(),
            tables,
        }
    }

    fn has_ui(&self) -> bool { !self.ui.is_empty() }
    fn has_controls(&self) -> bool { self.ui.iter().any(|slot| slot == "controls") }
    fn has_data(&self) -> bool { !self.datasets.is_empty() || self.database }
    fn has_rows(&self) -> bool { self.has_data() || self.layers }

    /// The world this plugin is built against
    pub fn world(&self) -> String {
        let mut wit = String::from("\nworld plugin {\n  import host;\n");
        let mut import = |granted: bool, name: &str| if granted { let _ = writeln!(wit, "  import {name};"); };
        import(!self.datasets.is_empty(), "datasets");
        import(self.layers, "layers");
        import(self.has_ui(), "ui");
        import(self.view, "view");
        import(self.storage, "storage");
        import(self.database, "database");
        wit.push_str("  export lifecycle;\n  export resume-events;\n");
        let mut export = |granted: bool, name: &str| if granted { let _ = writeln!(wit, "  export {name};"); };
        export(self.has_data(), "data-events");
        export(self.has_controls(), "ui-events");
        export(self.view, "view-events");
        wit.push_str("}\n");
        wit
    }
}

/// Reads `plugin.json` beside `Cargo.toml` and writes the bindings into `OUT_DIR`
pub fn generate() {
    let dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    generate_from(&dir.join("plugin.json"))
}

pub fn generate_from(manifest_path: &Path) {
    println!("cargo:rerun-if-changed={}", manifest_path.display());
    let text = fs::read_to_string(manifest_path)
        .unwrap_or_else(|e| panic!("cannot read {}: {e}", manifest_path.display()));
    let manifest: Value = serde_json::from_str(&text)
        .unwrap_or_else(|e| panic!("{} is not JSON: {e}", manifest_path.display()));
    let grants = Grants::from_manifest(&manifest);

    let out = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR"));
    let wit_dir = out.join("wit");
    fs::create_dir_all(&wit_dir).expect("create wit dir");
    fs::write(wit_dir.join("plugin.wit"), format!("{INTERFACES}{}", grants.world())).expect("write wit");
    fs::write(out.join("earthbrowser_plugin.rs"), bindings(&grants, &wit_dir)).expect("write bindings");

    // The host creates the memory, sized to the device, so the module imports it
    if env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("wasm32") {
        println!("cargo:rustc-link-arg=--import-memory");
    }
}

fn bindings(grants: &Grants, wit_dir: &Path) -> String {
    let mut code = String::new();
    let path = wit_dir.display().to_string().replace('\\', "/");
    let _ = write!(code, r#"
#[allow(warnings)]
#[doc(hidden)]
pub mod eb_bindings {{
    earthbrowser_plugin::wit_bindgen::generate!({{
        path: "{path}",
        world: "plugin",
        generate_all,
        runtime_path: "earthbrowser_plugin::wit_bindgen::rt",
        pub_export_macro: true,
        export_macro_name: "eb_export_bindings",
    }});
}}

/// The host API this plugin's manifest was granted
#[allow(dead_code, unused_imports)]
pub mod eb {{
    use super::eb_bindings::{PACKAGE} as host_api;
    pub use host_api::types::ErrorCode;
    pub use host_api::host::{{budget_remaining, defer, log, LogLevel}};
"#);

    if grants.has_data() {
        code.push_str("    pub use host_api::types::{Request, RowFormat};\n");
    }
    if grants.has_rows() {
        code.push_str(ROWS);
    }
    if !grants.datasets.is_empty() {
        code.push_str("    pub use host_api::datasets::Dataset;\n");
        code.push_str(&name_enum("DatasetId", "A dataset the manifest lists under permissions.datasets", &grants.datasets));
        code.push_str(r#"
    impl DatasetId {
        pub fn open(self) -> Result<Dataset, ErrorCode> {
            Dataset::open(self.as_str())
        }
    }
"#);
    }
    if grants.layers {
        code.push_str("    pub use host_api::layers::Layer;\n");
    }
    if grants.has_ui() {
        code.push_str(&name_enum("UiSlot", "A slot the manifest lists under permissions.ui", &grants.ui));
        code.push_str(r#"
    /// Update a declared slot with a JSON spec
    pub fn ui_update(slot: UiSlot, spec: &str) -> Result<(), ErrorCode> {
        host_api::ui::update(slot.as_str(), spec)
    }
"#);
    }
    if !grants.controls.is_empty() {
        code.push_str(&name_enum("ControlId", "A control the manifest declares", &grants.controls));
        code.push_str(r#"
    impl ControlId {
        /// The control an on_ui_event names, if the manifest declares it
        pub fn from_id(id: &str) -> Option<ControlId> {
            ControlId::ALL.iter().copied().find(|control| control.as_str() == id)
        }
    }
"#);
    }
    if grants.view {
        code.push_str("    pub use host_api::view::get as view_get;\n");
    }
    if grants.storage {
        code.push_str("    pub use host_api::storage::{get as storage_get, set as storage_set};\n");
    }
    if grants.database {
        code.push_str("    pub use host_api::database::{exec as db_exec, ingest as db_ingest, query as db_query};\n");
        if !grants.tables.is_empty() {
            code.push_str(&name_enum("Table", "A table one of the manifest's sources fills", &grants.tables));
        }
    }
    code.push_str("}\n");

    // Handlers the manifest implies have no default, so leaving one out does not compile
    code.push_str(r#"
/// A plugin's handlers. `init` builds the plugin; the host calls the rest
/// on it, one at a time.
pub trait Plugin: Sized + 'static {
    /// Once after instantiation, with the grant, locale and settings as JSON
    fn init(config: &str) -> Result<Self, String>;
    fn shutdown(&mut self) {}
    fn on_budget_change(&mut self, _grant: &str) {}
    /// A later turn, after `eb::defer(token)`
    fn on_resume(&mut self, _token: u32) {}
"#);
    if grants.has_data() {
        code.push_str("    /// A query finished: its rows, or why there are none\n    fn on_data(&mut self, request: eb::Request, answer: Result<eb::Rows, eb::ErrorCode>);\n");
    }
    if grants.has_controls() {
        code.push_str("    /// A declared control changed: {\"id\":\"...\",\"value\":...}\n    fn on_ui_event(&mut self, event: &str);\n");
    }
    if grants.view {
        code.push_str("    fn on_view_change(&mut self, _view: &str) {}\n");
    }
    code.push_str("}\n");

    let exports = format!("$crate::eb_bindings::exports::{PACKAGE}");
    let _ = write!(code, r#"
/// Exports a `Plugin` to the host. Use once.
#[macro_export]
macro_rules! export_plugin {{
    ($plugin:ty) => {{
        #[doc(hidden)]
        mod eb_export {{
            use super::*;
            use std::cell::RefCell;

            thread_local! {{
                static PLUGIN: RefCell<Option<$plugin>> = const {{ RefCell::new(None) }};
            }}

            fn with(call: impl FnOnce(&mut $plugin)) {{
                PLUGIN.with(|slot| {{
                    if let Some(plugin) = slot.borrow_mut().as_mut() {{
                        call(plugin)
                    }}
                }})
            }}

            pub struct Adapter;

            impl {exports}::lifecycle::Guest for Adapter {{
                fn init(config: String) -> Result<(), String> {{
                    let plugin = <$plugin as $crate::Plugin>::init(&config)?;
                    PLUGIN.with(|slot| *slot.borrow_mut() = Some(plugin));
                    Ok(())
                }}
                fn shutdown() {{
                    with(|plugin| $crate::Plugin::shutdown(plugin));
                    PLUGIN.with(|slot| *slot.borrow_mut() = None);
                }}
                fn on_budget_change(grant: String) {{
                    with(|plugin| $crate::Plugin::on_budget_change(plugin, &grant))
                }}
            }}

            impl {exports}::resume_events::Guest for Adapter {{
                fn on_resume(token: u32) {{
                    with(|plugin| $crate::Plugin::on_resume(plugin, token))
                }}
            }}
"#);
    if grants.has_data() {
        let _ = write!(code, r#"
            impl {exports}::data_events::Guest for Adapter {{
                fn on_data(request: u32, answer: Result<$crate::eb::Rows, $crate::eb::ErrorCode>) {{
                    with(|plugin| $crate::Plugin::on_data(plugin, request, answer))
                }}
            }}
"#);
    }
    if grants.has_controls() {
        let _ = write!(code, r#"
            impl {exports}::ui_events::Guest for Adapter {{
                fn on_ui_event(event: String) {{
                    with(|plugin| $crate::Plugin::on_ui_event(plugin, &event))
                }}
            }}
"#);
    }
    if grants.view {
        let _ = write!(code, r#"
            impl {exports}::view_events::Guest for Adapter {{
                fn on_view_change(view: String) {{
                    with(|plugin| $crate::Plugin::on_view_change(plugin, &view))
                }}
            }}
"#);
    }
    code.push_str(r#"
            $crate::eb_bindings::eb_export_bindings!(Adapter with_types_in $crate::eb_bindings);
        }
    };
}
"#);
    code
}

/// Rows cross the boundary as plain columns, so a plugin needs no Arrow
/// library. These are the helpers over the generated types.
const ROWS: &str = r#"
    pub use host_api::types::{Column, ColumnData, Rows, TextColumn};

    impl TextColumn {
        pub fn from_strs<I, S>(values: I) -> TextColumn where I: IntoIterator<Item = S>, S: AsRef<str> {
            let mut text = TextColumn { bytes: Vec::new(), offsets: vec![0] };
            for value in values {
                text.bytes.extend_from_slice(value.as_ref().as_bytes());
                text.offsets.push(text.bytes.len() as u32)
            }
            text
        }

        pub fn len(&self) -> usize {
            self.offsets.len().saturating_sub(1)
        }

        pub fn is_empty(&self) -> bool {
            self.len() == 0
        }

        /// The row's text; empty for a row out of range or not UTF-8
        pub fn get(&self, row: usize) -> &str {
            let range = match (self.offsets.get(row), self.offsets.get(row + 1)) {
                (Some(&start), Some(&end)) => start as usize..end as usize,
                _ => return "",
            };
            self.bytes.get(range).and_then(|bytes| std::str::from_utf8(bytes).ok()).unwrap_or("")
        }
    }

    impl ColumnData {
        pub fn len(&self) -> usize {
            match self {
                ColumnData::F32(v) => v.len(),
                ColumnData::F64(v) => v.len(),
                ColumnData::S32(v) => v.len(),
                ColumnData::U32(v) => v.len(),
                ColumnData::S64(v) => v.len(),
                ColumnData::Text(v) => v.len(),
            }
        }

        pub fn is_empty(&self) -> bool {
            self.len() == 0
        }

        pub fn as_f32(&self) -> Option<&[f32]> {
            if let ColumnData::F32(v) = self { Some(v) } else { None }
        }

        pub fn as_f64(&self) -> Option<&[f64]> {
            if let ColumnData::F64(v) = self { Some(v) } else { None }
        }

        pub fn as_s32(&self) -> Option<&[i32]> {
            if let ColumnData::S32(v) = self { Some(v) } else { None }
        }

        pub fn as_u32(&self) -> Option<&[u32]> {
            if let ColumnData::U32(v) = self { Some(v) } else { None }
        }

        pub fn as_s64(&self) -> Option<&[i64]> {
            if let ColumnData::S64(v) = self { Some(v) } else { None }
        }

        pub fn as_text(&self) -> Option<&TextColumn> {
            if let ColumnData::Text(v) = self { Some(v) } else { None }
        }
    }

    impl Column {
        /// A column with a value in every row
        pub fn new(name: &str, data: ColumnData) -> Column {
            Column { name: name.to_string(), data, validity: None }
        }

        pub fn f32(name: &str, values: Vec<f32>) -> Column {
            Column::new(name, ColumnData::F32(values))
        }

        pub fn f64(name: &str, values: Vec<f64>) -> Column {
            Column::new(name, ColumnData::F64(values))
        }

        pub fn s32(name: &str, values: Vec<i32>) -> Column {
            Column::new(name, ColumnData::S32(values))
        }

        pub fn u32(name: &str, values: Vec<u32>) -> Column {
            Column::new(name, ColumnData::U32(values))
        }

        pub fn s64(name: &str, values: Vec<i64>) -> Column {
            Column::new(name, ColumnData::S64(values))
        }

        pub fn text<I, S>(name: &str, values: I) -> Column where I: IntoIterator<Item = S>, S: AsRef<str> {
            Column::new(name, ColumnData::Text(TextColumn::from_strs(values)))
        }

        pub fn len(&self) -> usize {
            self.data.len()
        }

        pub fn is_empty(&self) -> bool {
            self.data.is_empty()
        }

        /// Whether the row has a value
        pub fn is_valid(&self, row: usize) -> bool {
            match &self.validity {
                None => row < self.len(),
                Some(bits) => bits.get(row / 8).is_some_and(|byte| byte & (1 << (row % 8)) != 0),
            }
        }
    }

    impl Rows {
        /// The columns, unless the answer was asked for as an Arrow stream
        pub fn columns(&self) -> Option<&[Column]> {
            if let Rows::Columns(columns) = self { Some(columns) } else { None }
        }

        pub fn column(&self, name: &str) -> Option<&Column> {
            self.columns()?.iter().find(|column| column.name == name)
        }

        pub fn len(&self) -> usize {
            self.columns().and_then(|columns| columns.first()).map_or(0, Column::len)
        }

        pub fn is_empty(&self) -> bool {
            self.len() == 0
        }
    }
"#;

/// An enum of the manifest's own names, so a name it does not have cannot be written
fn name_enum(name: &str, doc: &str, values: &[String]) -> String {
    let mut code = format!("\n    /// {doc}\n    #[derive(Debug, Clone, Copy, PartialEq, Eq)]\n    pub enum {name} {{\n");
    let variants: Vec<String> = values.iter().map(|value| variant(value)).collect();
    for v in &variants {
        let _ = writeln!(code, "        {v},");
    }
    let _ = write!(code, "    }}\n\n    impl {name} {{\n        pub const ALL: &'static [{name}] = &[");
    for v in &variants {
        let _ = write!(code, "{name}::{v}, ");
    }
    code.push_str("];\n\n        pub fn as_str(self) -> &'static str {\n            match self {\n");
    for (v, value) in variants.iter().zip(values) {
        let _ = writeln!(code, "                {name}::{v} => {value:?},");
    }
    code.push_str("            }\n        }\n    }\n");
    code
}

/// "moon_features", "minSlip", "hoverCard" -> MoonFeatures, MinSlip, HoverCard
fn variant(value: &str) -> String {
    let mut out = String::new();
    let mut upper = true;
    for c in value.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(if upper { c.to_ascii_uppercase() } else { c });
            upper = false
        } else {
            upper = true
        }
    }
    if out.is_empty() || out.starts_with(|c: char| c.is_ascii_digit()) {
        out.insert(0, 'N')
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn world_follows_the_manifest() {
        let bare = Grants::from_manifest(&json!({}));
        assert!(!bare.world().contains("import layers"));
        assert!(!bare.world().contains("data-events"));

        let grants = Grants::from_manifest(&json!({
            "permissions": { "datasets": ["earthquakes"], "layers": { "max": 1, "kinds": ["points"] }, "ui": ["controls", "legend"], "database": "own" },
            "ui": { "controls": [{ "type": "slider", "id": "minMag" }] },
            "database": { "sources": [{ "id": "a", "table": "moon_features" }] }
        }));
        let world = grants.world();
        for part in ["import datasets", "import layers", "import ui", "import database", "export data-events", "export ui-events"] {
            assert!(world.contains(part), "{part}");
        }
        assert!(!world.contains("import view"));
        assert_eq!(grants.controls, ["minMag"]);
        assert_eq!(variant("moon_features"), "MoonFeatures");
        assert_eq!(variant("minMag"), "MinMag");
    }
}
