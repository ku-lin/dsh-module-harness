# DSH Module Harness 0.1.1 (metadata update; awaiting npm publish)

## Project

- GitHub: https://github.com/ku-lin/dsh-module-harness
- npm: https://www.npmjs.com/package/dsh-module-harness
- Prepared package version: `dsh-module-harness@0.1.1` (not yet published)
- Currently published version: `dsh-module-harness@0.1.0`
- Current published tarball: https://registry.npmjs.org/dsh-module-harness/-/dsh-module-harness-0.1.0.tgz
- License: MIT — `Copyright (c) 2026 Module Harness contributors`
- Compatibility declared in package metadata: `@deepseek-ai/dsh` `^0.2.1-rc.2`; `@deepseek-ai/cordis` `^4.0.5` (both optional peers).

## Installation

In DSH, open the sidebar's **Plugins** page, choose **Add plugin → Install third-party plugin**, and enter `dsh-module-harness`. The DSH Plugin Manager resolves the npm bundle and registers it with the profile. A plain `npm install dsh-module-harness` adds the dependency to a Node project; it does not itself enable a DSH profile bundle.

Configure the module root with `DSH_MODULE_ROOT` if the module directory is not beside the installed package. The package includes one generic example manifest under `modules/example/`.

## Features and scope

The public package provides module mount/switch controls, workspace association, process launch support, and a web workbench.

Tool availability is governed by the host deployment; this package does not include a policy engine.

## Verification

- Version `0.1.0` was verified in the npm registry and installed cleanly in a temporary project; the package entry imported successfully and all 18 packed files were present.
- The development build and smoke tests passed during release preparation.
- Version `0.1.1` adds repository, bugs, and homepage metadata; it still needs npm publication by the maintainer.
