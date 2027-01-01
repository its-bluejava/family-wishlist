# Family Wishlists

A private site where a family keeps wishlists, birthdays and sizes, and quietly
reserves gifts so nobody buys the same thing twice.

It runs in Docker on a home server, keeps its data in one SQLite file, and has
no dependencies beyond Node. A Cloudflare Tunnel puts it on your domain, so no
port on your router has to be opened.

## Set it up

You need Docker with Compose, and a domain on Cloudflare.

**1. Start the site at home**

    git clone https://github.com/its-bluejava/family-wishlist.git
    cd family-wishlist
    docker compose up -d --build

Open `http://YOUR-SERVER:3000` and create your account. **The first account
becomes the family organizer**, so do this before the site is public. If port
3000 is taken, put `LAN_PORT=3100` (or any free port) in a file named `.env`.

**2. Create the tunnel**

In the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Networking >
Tunnels** and select **Create Tunnel**. Name it, and copy the long token from
the command it shows under **Install and Run**. Don't run that command: Compose
runs the tunnel for you.

    cp .env.example .env
    chmod 600 .env
    nano .env                 # paste the token after TUNNEL_TOKEN=
    docker compose up -d

**3. Point your subdomain at it**

Open the tunnel in the dashboard. Under **Routes**, select **Add route**, then
**Published application**. Enter the subdomain, choose your domain, and set the
Service URL to:

    http://wishlist:3000

Cloudflare adds the DNS record and handles HTTPS.

**4. Invite the family**

Log in at the new public address and use Settings > Families > Invite link. Do it
there and not on the home network address, because the link uses whichever
address you are on.

### If you already run a tunnel or reverse proxy

Leave out `.env` and point yours at port 3000 on the server. A reverse proxy
must pass on the original `Host` header and set `X-Forwarded-Proto`.

### More than one family

The organizer adds families in Settings, and each has its own invite link.
People only see those they share a family with, and someone in several families
sees everyone in them. To put a person in
another family, tick it next to their name in Settings, or send them that
family's invite link and they can join with the account they have.

### The guide

The How to button opens a guide for the family. Its text is in `public/guide.js`.

## Look after it

| To | Run |
| --- | --- |
| Update | `git pull && docker compose up -d --build` |
| See what's happening | `docker compose logs -f` |
| Reset the organizer's password | `docker compose exec wishlist node src/reset-link.js USERNAME` |

To back up, stop the site for a moment and copy its data out:

    docker compose stop wishlist
    docker compose cp wishlist:/data ./backup
    docker compose start wishlist

When an update changes the database, the site first saves a copy next to it,
named `before-update-...db`.

`docker compose down` keeps the data. `docker compose down -v` deletes it.

## How it behaves

- The owner of a list is never told that something is reserved. Everyone else sees "Reserved", but not by whom.
- Items can have a quantity, and people can each reserve some until it's used up. If the owner lowers it below what's
  reserved, the givers see a note and the owner isn't told.
- Open pages update by themselves when a list or reservation changes. The list's owner gets no signal about reservations.
- Items with a price can be split. People promise amounts until it's covered, the biggest contributor is picked to order
  it, and they check off who has paid them back. The site never handles money.
- The Chip in page lists gifts that still need money. They can be off-list gifts too, started with a price and a first
  contribution. The person a gift is for never sees it there.
- A gift goes from reserved, to ready to give (the giver has it, and can label it with an occasion), to given.
  Only then does it leave the owner's wishlist. An owner who tries to remove a gift that is ready to give is warned that it was bought.
- Pasting a link looks for a product photo there. Some stores block that, so people can also upload one. The server only
  connects to public websites for this, never to addresses on your home network (see `src/photos.js`).
- Givers can add gifts that aren't from a wishlist. Nobody else sees them until they're marked given.
- Labels like Mom and Dad are private to whoever sets them. They add Mother's Day, Father's Day and
  Valentine's Day (US dates) to that person's Events. Partner also takes an anniversary date. The holidays are listed in `public/dates.js`.
- The Christmas tab checks off everyone the viewer has a Christmas gift ready for, and starts fresh every October 1.
- If an owner removes an item someone has reserved, the giver still sees it, with a note.
- The site sends no email. The organizer creates reset links for forgotten passwords.

## Work on it

With Node 24 or newer, and nothing to install:

    npm start    # http://localhost:3000, data in ./data
    npm test     # runs the server with a throwaway database
