# EarthBrowser plugin SDK

Everything needed to write an EarthBrowser plugin with code, check it on
your own machine, and have it built for the registry at
[developer.earthbrowser.com](https://developer.earthbrowser.com).

**Status: early.** The interface is version 0.1.0 and covers datasets,
layers, the layer's UI slots, the view, a settings store and a plugin
database. It will change. EarthBrowser does not load plugins yet: today a
plugin can be built, checked and run against the mock host here, and
uploaded to the developer site.

A plugin is a `plugin.json` manifest and, when it needs code, one WebAssembly
module. The manifest lists what the plugin may use; the module can call only
that. A plugin that only describes a layer needs no code and none of this
repository.

## What is here

| Folder | What |
| --- | --- |
| `wit/` | The interface, in [WIT](https://component-model.bytecodealliance.org/design/wit.html). One interface per permission |
| `rust/earthbrowser-plugin`, `rust/earthbrowser-plugin-build` | The Rust crates. Bindings are generated from your `plugin.json`, so a call the manifest does not grant fails to compile |
| `manifest/` | The `plugin.json` checks the developer site applies, and how the registry signs what it publishes (`signing.ts`) |
| `host/` | `verify`: a built module against its manifest. `run`: the module in a mock host, with your own data |
| `examples/quake-status` | A complete plugin: earthquake rows in, a graded and styled point layer out. 94 KB |
| `examples/conformance` | Calls every function of the interface; the SDK's own test |
| `workflow/`, `.github/workflows/build.yml` | How a plugin is built for the registry |

## Write a plugin

You need Rust with the `wasm32-unknown-unknown` target
(`rustup target add wasm32-unknown-unknown`). The registry builds with the
version in `rust-toolchain.toml`, whatever your repository pins, so using
the same one locally avoids surprises.

`Cargo.toml`:

```toml
[package]
name = "my-plugin"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
earthbrowser-plugin = { git = "https://github.com/GeodataLabs/earthbrowser-plugin-sdk", tag = "v2" }

[build-dependencies]
earthbrowser-plugin-build = { git = "https://github.com/GeodataLabs/earthbrowser-plugin-sdk", tag = "v2" }

# Small and fast: one codegen unit, no unwinding
[profile.release]
opt-level = "s"
lto = true
codegen-units = 1
panic = "abort"
strip = true
```

`build.rs`, which reads the `plugin.json` beside `Cargo.toml`:

```rust
fn main() {
    earthbrowser_plugin_build::generate()
}
```

`plugin.json`: start from `examples/quake-status/plugin.json`, or from the
starter the developer site offers when you register a plugin. It must say
that the plugin has code, with `"module": "rust"`: the registry then
expects a build of each version and will not take one without it.
`permissions` decides what your code can see:

| In `permissions` | Gives you in `eb` |
| --- | --- |
| always | `log`, `budget_remaining`, `defer` |
| `datasets: [...]` | `DatasetId` (one variant per listed id), `Dataset`, and the `on_data` handler |
| `layers: { ... }` | `Layer` |
| `ui: [...]` | `UiSlot`, `ui_update`; with `ui.controls` in the manifest, `ControlId` and the `on_ui_event` handler |
| `view: "read"` | the view, and the `on_view_change` handler |
| `storage: { ... }` | the settings store |
| `database` (top level) | `Table`, queries and `ingest` on your own tables |

`src/lib.rs`:

```rust
earthbrowser_plugin::bindings!();

use eb::{Column, Dataset, DatasetId, ErrorCode, Layer, RowFormat, Rows};

struct MyPlugin {
    // Kept open: dropping a dataset closes it
    _quakes: Dataset,
    layer: Option<Layer>,
}

impl Plugin for MyPlugin {
    fn init(_config: &str) -> Result<Self, String> {
        let quakes = DatasetId::Earthquakes.open().map_err(|e| format!("{e:?}"))?;
        quakes.query(r#"{"columns":["lon","lat","mag"]}"#, RowFormat::Columns).map_err(|e| format!("{e:?}"))?;
        Ok(MyPlugin { _quakes: quakes, layer: None })
    }

    fn on_data(&mut self, _request: eb::Request, answer: Result<Rows, ErrorCode>) {
        let Ok(rows) = answer else { return };
        let (Some(lon), Some(lat)) = (rows.column("lon"), rows.column("lat")) else { return };
        let (Some(lon), Some(lat)) = (lon.data.as_f32(), lat.data.as_f32()) else { return };
        if self.layer.is_none() {
            self.layer = Layer::create(r#"{"kind":"points","name":"Mine"}"#).ok();
        }
        if let Some(layer) = &self.layer {
            let _ = layer.update(&Rows::Columns(vec![
                Column::f32("lon", lon.to_vec()),
                Column::f32("lat", lat.to_vec()),
            ]));
        }
    }
}

export_plugin!(MyPlugin);
```

The handlers the trait requires follow the manifest: with datasets you must
write `on_data`, with controls `on_ui_event`. `examples/quake-status` shows
nulls, text columns, a slider and a legend.

**Rows are columns.** A table crosses in either direction as named columns
of `f32`, `f64`, `s32`, `u32`, `s64` or text, each with an optional validity
bitmap for nulls. That is Arrow's memory layout without an Arrow library in
your module. If you want one anyway, ask for `RowFormat::Arrow` and you get
the Arrow IPC stream instead.

Build it:

```sh
cargo build --release --target wasm32-unknown-unknown
```

## Check it locally

With [Bun](https://bun.sh) and a checkout of this repository:

```sh
bun install
bun host/cli.ts verify path/to/plugin.json path/to/my_plugin.wasm
bun host/cli.ts run path/to/plugin.json path/to/my_plugin.wasm earthquakes=quakes.arrow
```

`verify` is the check the registry makes: the module imports only what the
manifest grants, with the right signatures; it imports its memory instead of
defining one; it has the exports the manifest implies; and it is within the
size cap. `run` loads the module the way EarthBrowser will, answers each
dataset from the Arrow file you name, and prints the logs, layers and UI
updates that came back, with the time each call took.

`bun run test` builds both examples and runs the SDK's tests.

## Build for the registry

The registry does not accept a module you built. Your repository builds it,
with a workflow from this repository, and GitHub attests which commit it
came from.

1. Register the plugin on the developer site against a public GitHub
   repository.
2. Commit this as `.github/workflows/earthbrowser-plugin.yml` (the plugin's
   page on the site offers it with your path filled in):

   ```yaml
   name: earthbrowser-plugin
   on:
     push:
       tags: ["v*"]
     pull_request:
   permissions:
     contents: read
   jobs:
     plugin:
       permissions:
         contents: read
         id-token: write
         attestations: write
       uses: GeodataLabs/earthbrowser-plugin-sdk/.github/workflows/build.yml@v2
       with:
         path: .        # the folder holding plugin.json and Cargo.toml
   ```

3. Push a tag named for the version in `plugin.json`, such as `v0.1.0`.
   The module is built, attested and attached to that version on the
   developer site, and a check on the commit says so. Submit the version
   for review there.

**A new version** is a commit that changes `version` in `plugin.json`,
then a tag with that number on that commit:

```sh
# set "version": "0.2.0" in plugin.json
git commit -am "0.2.0"
git push origin main
git tag v0.2.0
git push origin v0.2.0
```

The tag alone is not enough. The registry reads `plugin.json` at the
tagged commit and refuses the build when the two differ ("Tag v0.2.0 but
plugin.json says version 0.1.0"). If that happens, commit the version and
move the tag to the new commit: `git tag -f v0.2.0`, then
`git push -f origin v0.2.0`. The version in `Cargo.toml` is yours to
keep in step or not; if you change it, build once so that `Cargo.lock`
follows, and commit both. A tag can be built again until its version is
submitted for review; after that only the same module is accepted.

When a reviewer publishes the version, the registry checks GitHub's
attestation of the build again, adds the module's hash to the manifest and
signs it. EarthBrowser loads only a manifest with that signature, and only
the module whose hash it names.

Pull requests and branch pushes are built and checked, and nothing is
uploaded. There are no secrets to set: the upload is authorized by the
identity GitHub gives the workflow.

What the build requires of your repository:

- **A committed `Cargo.lock`.** Dependencies are fetched from it, and the
  build fails if it is out of date.
- **No network at compile time.** Build scripts and proc macros run with
  the network off and the source tree read-only. Anything they need must be
  a locked dependency or a file in the repository.
- **No `.cargo/config.toml`** in the plugin's folder or above it. The
  build's Cargo settings and toolchain are its own.
- **One module.** The crate is a `cdylib` and produces a single `.wasm`.
- **Rust.** Other languages can target the interface, but the workflow
  builds only Rust so far.

To run exactly what the workflow runs, with Docker:

```sh
workflow/build-plugin.sh path/to/your/repository . /tmp/plugin-out
```

It writes `plugin.wasm` and `source.tar.gz` (your commit plus the source of
every dependency) to `/tmp/plugin-out/dist`. The same commit gives the same
bytes each time.

## This repository

It is published from EarthBrowser's main repository and is read-only here:
commits made directly to it would stop the next publish. Report problems and
ask for changes in the issues, or on the developer site's forum.

The reusable workflow is used at a tag (`@v2`). The developer site accepts
builds only from the tags it lists, so an old version of the workflow can be
retired.

MIT licensed.
