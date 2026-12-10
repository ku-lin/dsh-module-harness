# Plugin directory submission status

## DSH Plugin Hub

Current submission route: publish a public GitHub repository, add the `dsh-plugin` topic, and let `dsh-plugin.org` discover it. This is topic-based automatic discovery, not a single-entry PR to `dshplugin/dsh-plugin-hub`.

**`plugin_submission.yml` is an old path; do not use it.** The current Hub README and <https://dsh-plugin.org/zh/submit> describe automatic topic scanning and require the README authorization statement, a copyable install command, a root `package.json`, and an exported `apply(ctx)` plugin entry. The old issue template's manual submission fields conflict with this current flow.

The README now contains the site's required authorization text and the CLI install command. GitHub topic `dsh-plugin` is set. The repository source declares `dsh.bundle` and exports `apply(ctx)`.

The site requires an npm package for in-app plugin-center installation. The currently published npm version is `0.1.0` and does not include the repository metadata; source version `0.1.1` adds the matching `repository`, `bugs`, and `homepage` fields and awaits the maintainer's npm publish. Do not claim in-app npm binding until `0.1.1` is published and verified.

## Awesome DSH Plugin

Separate directory; its current `contributing.md` requires a one-file PR at `data/plugins/<owner>__<repo>.yml`. The target repository must be at least 24 hours old and have the `dsh-plugin` topic. Repository creation time was `2026-12-10T06:57:13Z`; the age gate is reached at **2026-12-11 14:57 Beijing time**. The single-entry PR remains a later task after that time and a final requirements check.
