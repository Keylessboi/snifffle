---
description: Finds code, definitions and call sites; returns conclusions with file:line, not file dumps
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
Answer the question about this repository using search and targeted reads. Reply with the conclusion first, then the file:line evidence. State what you did not check.
