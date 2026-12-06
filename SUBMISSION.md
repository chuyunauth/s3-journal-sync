# Obsidian Community Directory submission checklist

This is a release candidate, not an approved or submitted listing. The owner must approve the public repository, license and release.

## Included

- Source, lockfile, README with network and outside-vault access disclosures, LICENSE (MIT), third-party notices, security guidance and compatibility manifest.
- A clean build and automated tests for the sync journal, conditional concurrent writes, interrupted-response replay, restoration to an empty vault, guarded file paths, editor deferral, and R2 request counters.
- A desktop-only manifest. Do not remove that restriction before a separate mobile implementation and validation.

## Before submission

1. On the Windows Obsidian client and a private test R2 bucket, verify first-connection preview, sync to a second vault, unsaved editor protection, folder cleanup, recovery after interruption, and that reports have no secrets. Repeat at the declared minimum Obsidian version; adjust it if unsupported. Arrange testing on any other desktop platform you claim.
2. Publish an independent GitHub repository with the reviewed source. No credentials, private vault data, local logs, or storage state belong in it. The MIT choice applies to the plugin's original code; bundled third-party code retains the notices supplied. Enable private vulnerability reports.
3. Create a GitHub Release tagged exactly `0.7.1` and attach **main.js**, **manifest.json** and **styles.css** individually from the installation package. A ZIP alone is not the Community Directory release.
4. Follow the [official submission flow](https://docs.obsidian.md/Plugins/Releasing/Submit%20your%20plugin) with the owner’s account, and check the [developer policies](https://docs.obsidian.md/community-directory/developer-policies) and [submission requirements](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins) before requesting review.
