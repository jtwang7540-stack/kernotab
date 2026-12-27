# KernoTab

![KernoTab](assets/promo-440x280.png)

A Chrome side panel that helps you read research papers on arXiv, PubMed, Nature and more.

**KernoTab is published on the Chrome Web Store. [Download it here](https://chromewebstore.google.com/detail/kernotab/cnmbmcbfffedcabljiggnefeglmhbdai).**

- **Paper Kernel**: hypothesis, method and finding
- **Limitations and flaws**, with an evidence strength score
- **Jargon decoder** for hard terms
- **Citations** in APA, MLA and BibTeX
- **Explain a chart** by dragging a box around it
- Ask the paper questions, at a simple, standard or technical reading level
- Highlight text, right-click and choose **Explain with KernoTab**
- Save papers with their notes and export them

The extension sends paper text, and screenshots of charts you select, to your Cloudflare Worker, which calls Google's Gemini API.

## Run it from source

You only need this to run your own copy. To just use KernoTab, install it from the Chrome Web Store.

You need a Cloudflare account and a Gemini API key.

1. Deploy the Worker:

   ```bash
   cd worker
   npx wrangler deploy
   npx wrangler secret put GEMINI_API_KEY
   ```

2. In `extension/sidepanel.js`, set `WORKER_URL` on the first line to your Worker's address.
3. Open `chrome://extensions`, turn on Developer mode, click **Load unpacked** and choose the `extension` folder.

Never commit your API key. It belongs in the Worker's secrets.
