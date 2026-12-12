# Security policy

## Report a vulnerability

Please keep vulnerability details private. Use [Report a vulnerability](https://github.com/jakebutler/Samma/security/advisories/new)
in the **Security** tab of `jakebutler/Samma` when private reporting is enabled.

If the form is unavailable, [open an issue](https://github.com/jakebutler/Samma/issues)
asking the maintainers to enable private vulnerability reporting. Include **no
technical details** in the issue. Wait for a private channel before sending
your report.

In the private report, include the affected version or commit, operating system,
steps to reproduce with synthetic data, and the impact. Omit credentials, private
recordings, transcripts and pairing links. Please coordinate disclosure with
the maintainers through the private advisory.

## Supported versions

Report issues affecting the current `main` branch or the latest published
Sammā desktop release, when available. Older versions have no guaranteed
backports. For a source build, include the commit you tested.

## Scope

We welcome reports about vulnerabilities in this fork, including these areas.

- Handling of untrusted audio, notes, transcripts and model files
- Electron renderer isolation, the preload bridge, IPC and native helpers
- Exposure of recordings, notes, credentials or session data
- Sync access controls, device enrollment and isolation between libraries
- Dependency, build and update integrity

For a problem confined to an external provider, use that provider's security
reporting process. If Sammā's integration exposes data or grants unintended
access, please report that impact here. Use only test accounts, projects and
devices you control.
