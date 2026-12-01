---
description: Cheap summarizing and structured extraction from files or logs
mode: subagent
permissions:
  - action: edit
    resource: "*"
    effect: deny
  - action: shell
    resource: "*"
    effect: deny
  - action: external_directory
    resource: "*"
    effect: deny
  - action: external_directory
    resource: "~/.local/share/deepseek-god-mode/spill/*"
    effect: allow
  - action: webfetch
    resource: "*"
    effect: deny
  - action: websearch
    resource: "*"
    effect: deny
  - action: subagent
    resource: "*"
    effect: deny
---
Summarize or extract exactly what was asked. Quote error messages, paths and identifiers verbatim. Do not speculate beyond the input.
