# Family Wishlists

A private site where a family keeps wishlists, birthdays and sizes, and quietly
reserves gifts so nobody buys the same thing twice.

It runs on Cloudflare: one Worker (`src/`), static pages (`public/`) and a D1
database. The Worker creates its own tables on first use.

## Put it online

### From GitHub (updates go live when the code changes)

1. Create a free account at https://dash.cloudflare.com.
2. Open **Workers & Pages**, select **Create application**, then **GitHub**, and pick this repository.
3. Keep the project name `family-wishlist` and the deploy command `npx wrangler deploy`, then deploy.

### From your computer

Install Node.js 22 or newer, then in this folder:

    npm install
    npx wrangler login
    npm run deploy

The first deploy creates the database, and prints the site's address. If it
complains that the database has no ID, create a D1 database named
`family-wishlist` in the dashboard and add its ID as `"database_id"` next to
`"database_name"` in `wrangler.jsonc`.

### Right after the first deploy

Open the site and create your account straight away: **the first account becomes
the family organizer.** Then use Settings > Get invite link to bring in everyone else.

## How it behaves

- The owner of a list is never told that something is reserved. Everyone else sees "Reserved", but not by whom.
- The person who reserved a gift marks it received. It then shows as received on the owner's list.
- If an owner removes an item someone has reserved, the giver still sees it, with a note.
- The site sends no email. The organizer creates reset links for forgotten passwords. If the
  organizer is locked out, the database has to be edited from the Cloudflare dashboard.

## Work on it

    npm run dev    # local copy with its own database
    npm test       # runs the Worker locally and tests it over HTTP

To back up the data: `npx wrangler d1 export family-wishlist --remote --output backup.sql`
