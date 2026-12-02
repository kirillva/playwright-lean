# Changelog

## 1.1.0

Expose CDP from the browser the MCP server owns:

- `PW_LEAN_CDP_PORT=9322` passes `--remote-debugging-port` to the Chromium that
  this server launches, so another trusted local tool — a credential sink, a
  debugger, a second agent — can drive the same page while Playwright keeps its
  own pipe for control. Chromium accepts both channels at once; unset, the launch
  arguments are unchanged. This is the opposite of the CLI's `--cdp`/`port`,
  which attaches to a browser someone else started.

Operator installs track release tags:

- `bin/playwright-lean-update.mjs` (`pw-lean-update`) installs the newest `vX.Y.Z`
  tag into an install directory, verifies the candidate exactly as the client
  starts it (MCP `initialize` + `tools/list` must answer with the core tools),
  stamps the tag into the client configuration so OpenCode reloads the server,
  and rolls back to the previously installed tag if anything fails. Tags that
  are not on the head of the release branch are refused, a missing or ambiguous
  client command path aborts the update, and the previous manifest and client
  configuration are kept under the state directory.
- `examples/systemd/` carries a oneshot service and a daily timer for
  unattended checks; the updater stays silent when there is nothing to install.

## 1.0.6

Initial public release line: token-optimized CLI and MCP server for Playwright
suite execution, failure clustering with on-demand dossiers, lease-based
concurrency, static audit and codemod previews, and live browser automation.
