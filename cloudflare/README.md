# cloudflare

The relay and the web client on one Cloudflare Worker, for running Depot
without a server. It fits the free plan, comes with HTTPS and an address
(`depot.<your-subdomain>.workers.dev`), and the client it serves needs no
configuring: its relay is wherever the page came from.

[`../signal`](../signal) is the same relay as a plain Go program, for running on
a machine of your own. Either works with the same browser and phone.

## Deploying

**From GitHub**, so that every push to `main` deploys: in the Cloudflare
dashboard, *Workers & Pages → Create → Import a repository*, pick this one, and
set

| Setting | Value |
|---|---|
| Project name | `depot` |
| Root directory | `cloudflare` |
| Build command | `npm run build` |
| Deploy command | `npx wrangler deploy` |

**From a laptop:**

```bash
cd cloudflare && npm install && npx wrangler login && npm run deploy
```

Then open the address it prints and pair the phone as usual. The phone learns
the relay's address from the QR code.

## How it differs from the Go relay

- **It sleeps.** A phone holds a socket open all day and says almost nothing.
  The Durable Object is evicted in between while the sockets stay up, so idle
  phones cost nothing. Everything about a connection therefore lives in that
  socket's attachment, and `relay.ts` rebuilds its index from those on waking.
- **It does not ping.** The Go relay notices a phone that vanished without
  closing its socket within a minute. Here that is left to Cloudflare, and until
  it happens a browser gets a timeout rather than "offline". The phone's next
  registration replaces the dead one either way.
- **There is one object for everybody.** A socket is open before either side has
  said who it wants, so both have to arrive at the same place. One object is
  plenty for thousands of phones. Past that, the id would need to move into the
  URL so that each Depot can have its own.

## Testing

```bash
npm test                 # eviction, expiry and rate limits
```

The routing is tested by the Go relay's own suite, pointed at this one:

```bash
npm run build && npx wrangler dev --port 8080 --var PAIRINGS_PER_MINUTE:1000 &
cd ../signal && DEPOT_RELAY_URL=ws://localhost:8080/ws go test ./...
```
