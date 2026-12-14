---
title: What's new entries - the release notes store staff read in the admin
description: How a change in this repository reaches the store admin's What's new page, and where the entry format and checks are described.
---

# What's new entries

A change store staff will notice ships with an entry in this repository's
[`whats-new/`](https://github.com/vasilistotskas/grooveshop-media-stream/tree/main/whats-new) directory: one `<slug>.yaml` file, in Greek and English. The entry
reaches the store admin's What's new page only once the release that holds it runs in
production.

Every `feat`, `fix` and `perf` pull request declares one line in its body, and CI checks it:

- `What's new: whats-new/<slug>.yaml` names the entry the pull request adds;
- `What's new: in <repo>#<n>` names the pull request in another repository that holds it;
- `What's new: none` says store staff will notice nothing.

The whole pipeline (the entry format, the glossary, the checks and how entries are published) is
described on the developer site's
[What's new page](https://docs.grooveshop.space/dev/flows/whats-new). The schema and the checks
themselves live in grooveshop-django-api's
[`docs/whats-new.md`](https://github.com/vasilistotskas/grooveshop-django-api/blob/main/docs/whats-new.md).
