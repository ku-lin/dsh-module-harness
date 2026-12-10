# Awesome DSH Plugin submission draft

Do not submit before the repository-age gate: the GitHub repository was created at `2026-12-10T06:57:13Z`. Earliest eligible time is `2026-12-11T06:57:13Z` (2026-12-11 14:57:13 Asia/Shanghai), subject to all other requirements.

Target: `data/plugins/ku-lin__dsh-module-harness.yml`

```yaml
url: https://github.com/ku-lin/dsh-module-harness
name: ku-lin/dsh-module-harness
category: dev
description:
  en: Provides module mount and switch controls, workspace association, process launch, and a web workbench.
  zh: 提供模块挂载与切换、工区归属、进程启动控制和 Web 工作台。
```

Proposed PR title: `feat: add dsh-module-harness to the plugin list`

Proposed PR body:

```markdown
## Summary

Add `ku-lin/dsh-module-harness` as a single plugin entry.

- GitHub: https://github.com/ku-lin/dsh-module-harness
- npm: https://www.npmjs.com/package/dsh-module-harness
- Current npm version: 0.1.0
- DSH compatibility declared by the repository: `^0.2.1-rc.2`
- License: MIT
- The repository was prepared automatically at the owner's request.

## Verification

- The repository declares a `dsh.bundle` manifest.
- The npm package was installed in a clean temporary project and its package entry imported successfully.
- The repository's DSH profile activation has not yet been independently smoke-tested.
```

Before opening the PR, verify the 24-hour repository-age gate has elapsed and add the required `dsh-plugin` GitHub topic. The listing is community-curated and is not an official DeepSeek endorsement.
