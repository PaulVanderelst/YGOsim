# The relay: accounts for the other players

The app is a static site; it writes to this repository with the owner's GitHub token. Other players get an account on a small
service, the relay (worker/, a Cloudflare Worker with one Durable Object, free plan), which:

- lets them sign up with the club password, then log in with their own name and password on any device;
- saves their own decks, crate and duels to the private repository `PaulVanderelst/YGOsim-data`
  (decks/<player>/<deck>.ydk, crates/<player>.json, duels/<player>/<id>.json) and serves them back to the app;
- recognises the owner by his GitHub token (asked to GitHub) for the admin requests: club password, reset a password, block.

A crate file is `{decks: [names], lists: {name: .ydk text}}`: `lists` keeps the decks made by others as they were when the player added them.
A deck name can be used by one player only.

Passwords are stored only as PBKDF2 fingerprints inside the relay; the token that writes the data repository is a Worker secret.
The relay cannot touch this repository (the app's code). Other players see Decks, Play, Meta and Formats (read-only) and a recap of
the Computer page; they edit only their own decks and can copy any deck.

## Install (once)

1. GitHub: create the private repository `YGOsim-data`.
2. Cloudflare (free, no card): note the Account ID; create an API token from the template "Edit Cloudflare Workers", limited to the account.
3. GitHub: a fine-grained token for `YGOsim-data` only, Contents read and write.
4. In this repository, Settings > Secrets and variables > Actions: `CLOUDFLARE_API_TOKEN` and `DATA_TOKEN` (the account ID is in worker/wrangler.toml).
5. Run the job "Install the relay" (Actions). Its log shows the relay's address (https://ygosim-relay.<subdomain>.workers.dev):
   put it in `site/relay.json` ({"url": "..."}). The app then asks other players to log in, and Settings shows "Other players' accounts":
   set the club password there to open sign-ups.

Local test: `cd worker && npx wrangler dev` with a `.dev.vars` file (`DEV_OWNER_TOKEN=...`, `DATA_TOKEN=none`); the app finds the
relay through `site/relay.json`.
