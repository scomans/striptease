# skyrim-mo

> Working title

A mod manager for **Skyrim SE/AE and Skyrim VR** in the style of Mod Organizer 2, with
an Electron/Angular UI and a Rust backend, for **Windows and Linux**.

- Reads and writes the MO2 instance format: existing instances and Wabbajack lists
  work without migration.
- Windows: USVFS. Linux: hardlink staging + overlayfs, launched through Proton/Wine.

**Status:** Planning.

## License

[GPL-3.0-or-later](LICENSE)
