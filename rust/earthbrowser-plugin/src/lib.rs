//
// EarthBrowser
//
// Created by Matt Giger on 12/6/2026
// Copyright (c) 2026 Geodata Labs
//

//! Bindings for EarthBrowser plugins.
//!
//! The bindings are generated per plugin, from its `plugin.json`, by
//! `earthbrowser-plugin-build` in the plugin's `build.rs`. Only what the
//! manifest was granted exists, so calling anything else does not compile.
//!
//! ```ignore
//! earthbrowser_plugin::bindings!();
//!
//! struct MyPlugin;
//! impl Plugin for MyPlugin { /* ... */ }
//! export_plugin!(MyPlugin);
//! ```

#[doc(hidden)]
pub use wit_bindgen;

/// Brings in `eb` (the host API this plugin was granted), the `Plugin`
/// trait and `export_plugin!`.
#[macro_export]
macro_rules! bindings {
    () => {
        include!(concat!(env!("OUT_DIR"), "/earthbrowser_plugin.rs"));
    };
}
