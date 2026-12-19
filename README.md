# DOI Paper Fetcher

Paste DOIs, get the paper PDF and its supplementary files saved to your Downloads folder.

The downloads happen in **your own browser**, so on your university network the publisher sees your institution's access. When you have no access, the tool looks for a legal open-access copy through [Unpaywall](https://unpaywall.org/).

## How it works

- **The website** (`index.html`, `app.js`) reads your DOIs and looks up each paper's title, authors and year (Crossref) and any open-access copy (Unpaywall).
- **The helper** (`paper-fetcher.user.js`, a Tampermonkey script) opens each article in a background tab. It saves the main PDF and every supplementary file it can find on the page (Springer Nature ESM, Elsevier `mmc`, ACS/T&F/Science `suppl`, Wiley `downloadSupplement`, RSC ESI, MDPI, PLOS, Frontiers, bioRxiv and more).

A web page alone can't read publisher sites; browsers block that. This is why the helper script exists. It only acts on articles you queued in the last 45 minutes, so it does nothing during normal browsing.

## Put it on GitHub Pages

1. Create a new GitHub repository, for example `paper-fetcher`, and upload these files to it.
2. Open **Settings → Pages**. Under **Source**, choose **Deploy from a branch**, then pick `main` and `/ (root)`.
3. After a minute the site is live at `https://<your-username>.github.io/paper-fetcher/`.

From the command line, with the GitHub CLI:

```powershell
cd paper-fetcher
git init -b main; git add .; git commit -m "DOI Paper Fetcher"
gh repo create paper-fetcher --public --source . --push
gh api -X POST repos/{owner}/paper-fetcher/pages -f "source[branch]=main" -f "source[path]=/"
```

## Set up the browser (once)

1. Install [Tampermonkey](https://www.tampermonkey.net/). In Chrome or Edge, open `chrome://extensions`, then Tampermonkey's **Details**, and turn on **Allow user scripts**.
2. On your site, click **Install the helper script** and then click Install.
3. Reload the site. The status dot turns green.
4. Allow "download multiple files" the first time a publisher site asks.

## Use

Paste one DOI or many, separated by any spacing or text. `10.xxxx/...`, `https://doi.org/...` and `doi:...` forms all work. Downloads start right away. Each row reports what was saved.

File names: `Author2024_First-words-of-title.pdf`, plus `..._SI1_<original name>` for supplements.

You can also link to `https://<you>.github.io/paper-fetcher/?doi=10.xxxx/yyyy` to fetch one paper directly.

## Limits

- Some publishers show a bot check or open the PDF in their own viewer. When that happens the row says so; open the article link and download it by hand.
- Supplements that load only after you click a tab may be missed. Paste the DOI again to retry.
