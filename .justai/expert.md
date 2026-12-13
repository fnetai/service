---
tags:
  - service
  - flownet
  - index
  - launchd
  - systemd
  - windows

summary: |
  The index for `@fnet/service` (repo `fnetai/service`): the Flownet node that runs a program as
  a service the operating system keeps running, on macOS, Linux and Windows, and the node behind
  `fservice` of the Flownet CLI. It names the reference document and what it was tried with.

queries:
  # Questions
  - "What is the fnetai/service repo?"
  - "Where is the documentation of @fnet/service?"
  - "Which version of @fnet/service do these documents describe?"
  - "Which node does fservice use?"

  # Noun/keyword phrases
  - "Index of @fnet/service documents"
  - "fnetai/service documents"
  - "@fnet/service"

  # Imperative/task forms
  - "Find the document for running a program as a service"
---

# `@fnet/service`

The Flownet node that runs a program as a service the operating system keeps running: launchd
on macOS, systemd on Linux, the service control manager on Windows. One function and one
configuration: an action (`register`, `unregister`, `start`, `stop`, `enable`, `status`,
`health`, `inspect`, `logs`) and the name of a service, and for `register` what to run. `fservice`
of the Flownet CLI calls it for every action; a flow calls it as a step; its dev build is a
command line program and an MCP server with one tool.

The documents describe `@fnet/service` 0.2.0 (fnetai/service#2), built with the Flownet CLI
1.43.0 on Bun 1.4.5. Its lifecycle (`tests/lifecycle.mjs`) passed on macOS 27 (this Mac, a
service of the user) and in CI on macos-latest, ubuntu-latest and windows-latest, as root (an
administrator on Windows) and, on macOS and Linux, as a user.

## Documents

| Document | Holds |
| --- | --- |
| `expert/reference/service.md` | the reference: what the node is for, the configuration, each action and what it returns, how each platform does it and why (stop that stops, autoStart, restart policies, the Windows host), where the files and the logs are, errors, safety (no shell, no hidden sudo, owner-only files with env), calling it from code, a flow, the terminal and MCP, what changed from 0.1.x, symptoms |
