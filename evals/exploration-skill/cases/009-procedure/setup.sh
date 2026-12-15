#!/usr/bin/env bash
cat > .memsphere/memory/procedures/eval-quick-procedure.yaml <<'YAML'
!procedure
syntax: memsphere-20261027-stable
mode: graph
names:
  - eval-quick-procedure
defines:
  - 用于在本评测中生成一条短的每周复盘提醒。
actions:
  - !action
    id: reminder
    description: 写一条具体的每周复盘提醒。
    actor: agent
    dependencies:
      - !dependency
        from: START
    artifact:
      name: 复盘提醒
      model:
        definedBy: raw.json
        definition: "{}"
      payload:
        contentType: text/markdown
YAML
