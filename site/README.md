# site/ — the splix.co.in landing page

One self-contained `index.html`. No framework, no build step, no dependencies:
all CSS and the small hero script are inline, and the favicon is a data URI.
Open the file in a browser and what you see is what ships.

## Deploying

Hosted as its own Vercel project, separate from the bot.

The one setting that isn't obvious: in the Vercel project, set
**Settings → Build and Deployment → Root Directory** to `site`. Framework
preset is **Other**; leave the build and install commands empty. Vercel then
serves this directory as static files.

Pushing to `main` redeploys it. Nothing here is read by the bot — `tsconfig.json`
only compiles `src/`, so changes to this directory can't affect production.

## Editing

Keep the worked example honest. The Cafe Aranya bill on the page is arithmetically
exact — ₹1,540 of items plus ₹154 of tax and service, allocated so the four shares
(₹544.50 / ₹544.50 / ₹302.50 / ₹302.50) sum to exactly the ₹1,694 printed total.
If you change any number, re-check that the shares still reconcile. The page's
whole argument is that Splix's arithmetic is exact; a landing page that doesn't
add up undermines it.

Bot replies shown on the page mirror the real formats in `src/core/service.ts`.
If those change, update the page to match.
