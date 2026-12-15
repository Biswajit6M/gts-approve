# GTS post approvals

The approval page for the GTS publisher. A static page with no server and no secrets in it.

It reads and saves drafts in the private `gts-publisher` repo through GitHub's API, using a fine-grained GitHub token that you paste into the page once. The token is kept only in that browser (Settings > Forget token removes it). The Meta Page token is never here: posting is done by GitHub Actions in `gts-publisher`.

Hosted with GitHub Pages from the `main` branch.
