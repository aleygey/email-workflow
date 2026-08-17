# Mailflow Outlook Classic Connector

This is the Windows-only edge connector for classic Outlook. It is a self-contained .NET 8 WinForms tray process, not a VSTO designer project. It owns one Outlook COM session on a single STA thread and actively connects to `mailflow-core`; it never opens an inbound port.

## Runtime behavior

- Polls configured Outlook folders on the connector's single STA thread and deduplicates every observation by a stable event ID.
- Recovers mail received while Outlook was closed from a durable checkpoint with an overlap window; `folderPollIntervalMilliseconds` controls the live polling cadence.
- Persists unacknowledged events in `events.jsonl`; a checkpoint advances only after core acknowledges the event.
- Leases commands on a background network loop, then executes Outlook COM work on the WinForms STA.
- Converts Exchange/X500 senders and recipients to SMTP where Outlook exposes the directory mapping.
- Exports attachments only below the configured root and expires command directories after 24 hours by default.
- Marks reply drafts with `MailflowDraftId`, `MailflowRunId`, content/version fingerprints, and a create-request fingerprint; a retried command cannot reuse the same draft ID for different content.
- Binds approval to a v2 fingerprint covering subject, resolved To/Cc/Bcc, body, and attachment metadata; a changed recipient or subject blocks send just like a changed body.
- Supports versioned `draft.update` so a Core-side edit is saved and fingerprinted in Outlook before the replacement approval can send it.
- Records `prepared` before calling `MailItem.Send()` and `submitted` afterwards. A crash between them produces `send_unknown`; retry is refused until `reconcile` runs.
- Subscribes to the `ApplicationEvents_11.Quit` COM connection point without a PIA, keeps the tray process alive when Outlook closes, reports `disconnected`, and retries after classic Outlook is opened again. Process polling remains a fallback for crashes that cannot raise `Quit`; a graceful tray exit sends a best-effort `offline` heartbeat.

The process must run in the interactive Windows user session where classic Outlook is configured. It is not supported as a Windows Service, in session 0, with new Outlook, or on a machine without Outlook.

## Outlook security and production smoke test

This connector is an external WinExe that automates Outlook over COM. It is **not** an in-process VSTO/COM add-in and Outlook does not automatically treat it as a trusted add-in. Outlook Object Model Guard can prompt or block reads of protected address/body properties and `MailItem.Send()` depending on Trust Center policy, antivirus health, and enterprise Group Policy. Do not disable those protections globally as an installation shortcut.

Before enabling a production rule, test on the actual Windows profile and policy set that will run it:

1. Start classic Outlook, then the connector, and confirm the Core heartbeat becomes `connected`.
2. Receive a test message in every configured store/folder and confirm one deduplicated event reaches Core.
3. Create a reply, edit its body and recipients through `draft.update`, and confirm the returned v2 fingerprint changes.
4. Approve and send only to controlled test recipients; confirm whether Object Model Guard prompts, blocks, or allows the operation under the organization policy.
5. Close and reopen Outlook without signing out of Windows; confirm the tray remains present and reconnects.
6. Interrupt Core connectivity during event upload and command completion, then confirm the JSONL outbox and send journal recover without a duplicate send.

The connector deliberately does **not** reference or redistribute the NuGet package named `Microsoft.Office.Interop.Outlook`: the current `15.0.4797.1004` package is a third-party repackaging (NuGet owner `CamronBute`) described by its publisher as unsupported and without a declared package license. Instead, this build uses the Windows `Outlook.Application` ProgID and late-bound COM calls at runtime, with only the small public enum values and `ApplicationEvents_11` connection-point identifiers needed by the object-model contract declared in source. This keeps the public release free of a repackaged PIA. Organizations can replace late binding with an organization-approved PIA/COM-reference build on a controlled Windows image if their policy requires it.

## Install

Extract the Windows release zip, open PowerShell as the normal Outlook user, and run:

```powershell
.\scripts\install.ps1 -ConnectorToken '<same token configured in mailflow-core>'
```

The installer copies the package under `%LOCALAPPDATA%\Mailflow\OutlookConnector`, applies a current-user ACL, creates `connector.json`, registers an HKCU startup entry, and starts the tray process. Pass `-NoAutoStart` to skip the startup entry. Existing `connector.json` is preserved on upgrades.

For manual/package-local execution, copy `connector.example.json`, set the token, and use:

```powershell
.\scripts\run.ps1 -ConfigPath .\connector.json
```

The token can instead be supplied as `MAILFLOW_CONNECTOR_TOKEN`. Plain HTTP is rejected for non-loopback core URLs; remote cores must use HTTPS.

## Build

On Windows with the .NET 8 SDK:

```powershell
dotnet restore .\connector\Mailflow.OutlookConnector\Mailflow.OutlookConnector.csproj --runtime win-x64
dotnet test .\test\connector\Mailflow.OutlookConnector.Tests\Mailflow.OutlookConnector.Tests.csproj -c Release
dotnet publish .\connector\Mailflow.OutlookConnector\Mailflow.OutlookConnector.csproj -c Release -r win-x64 --self-contained true
```

The GitHub workflow publishes and zips the self-contained `win-x64` output. Compilation does not require Outlook or an Outlook PIA because COM is late-bound; runtime and COM integration tests require classic Outlook and are intentionally a separate release-gate smoke test. The repository unit tests validate persistence and protocol primitives, not Outlook policy, profile, or COM behavior.

See [PROTOCOL.md](PROTOCOL.md) for the connector/core contract.
