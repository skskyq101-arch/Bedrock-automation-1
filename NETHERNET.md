# Connecting to CherryCraft: RakNet → NetherNet

How the bot was made to join `play.cherrycraft.fun`, what was wrong, and what is still open.

## TL;DR

CherryCraft (Bedrock 26.66) moved to Mojang's new **NetherNet** transport. RakNet is deprecated as of Bedrock 26.60. The bot only spoke RakNet. The server accepted the RakNet handshake, then ignored every game packet and dropped the bot after ~10s with **no kick message**. That looks exactly like "server is down", but it isn't.

The fix: speak NetherNet, which is WebRTC under the hood, and do the **HTTP signalling** handshake that 26.50+ servers use.

```sh
node start.js cherrycraft.config.json
```

## Symptoms

| Check | Result |
|---|---|
| DNS | `play.cherrycraft.fun` → CNAME to TCPShield (`*.bedrock.tcpshield.com`), 50.114.4.92 |
| RakNet unconnected ping | never answered (by us or by mcsrvstat / mcstatus.io) |
| RakNet handshake (OCR1/OCR2, connection request) | succeeds |
| `request_network_settings` (first game packet) | never answered, for every protocol from 898 to 2225 |
| ~10s later | server sends RakNet `0x15` disconnect |
| Same bot vs DonutSMP | works, so account, network and code were fine |

A real server answers a wrong protocol version with "Outdated client". Silence for *every* version ruled out a version mismatch.

`play.khushigaming.com` and `play.hawkmc.in` CNAME to the **same** TCPShield entry, so they are the same network and fail the same way.

## How the cause was found

1. **Captured the real game.** Ran Minecraft for Windows 1.26.65 and joined CherryCraft while `pktmon` recorded traffic to 50.114.4.92. (A UDP relay was tried first; Windows' app sandbox blocks the game from reaching a local relay.)
2. **The real client sends no RakNet at all.** Its traffic was:
   - **TCP 19132, TLS** (SNI `play.cherrycraft.fun`): a small request, then a ~2.4 KB request answered with ~1.6 KB
   - **UDP 19132**: STUN binding requests (magic cookie `2112a442`, `libjuice` tag), then **DTLS** (`16fefd…`)

   That is WebRTC (ICE + DTLS + SCTP data channels), which Bedrock calls NetherNet.
3. **Probed the HTTPS endpoint:**
   ```sh
   curl -k https://play.cherrycraft.fun:19132/v1/join
   # {"protocol":2225,"version":"26.66","players":211,"onlineAuth":true,"transportLayer":2,...}
   ```
   `transportLayer: 2` means NetherNet. `POST /v1/join/<id>` exists (it answers 400 to a bad body).
4. **Request format** taken from [`bedrock-crustaceans/nethernet`](https://github.com/bedrock-crustaceans/nethernet) (`nethernet/src/signaling/http/join.rs`):
   - `POST https://<host>:<port>/v1/join/<client network id>`
   - `Content-Type: application/sdp`, `User-Agent: libhttpclient/1.0.0.0`
   - Body: the full SDP **offer**, with every ICE candidate inline (no trickle).
   - Response: the SDP **answer**. A bare number means a NetherNet error code.
5. **First try returned `401`.** The offer must carry an `a=identity` line: the Minecraft multiplayer token plus an ES384 signature over the offer's DTLS fingerprint, signed with the login key pair. bedrock-protocol already builds this. The first adapter re-read the raw SDP and dropped it.
6. **With the identity attached:** `200`, SDP answer, `network_settings` → `start_game` → **spawned**.

## What changed

| File | Change |
|---|---|
| `package.json` | `bedrock-protocol` 3.59 → **3.61** (adds NetherNet via `nethernet` + `werift`); `minecraft-data` → 3.119 (adds 1.26.51 / 1.26.60 = protocol 2193 / 2225) |
| `src/protocol/nethernet_http.js` | **New.** HTTP signalling adapter. It hooks the library's NetherNet signal handler: waits for ICE gathering, attaches `a=identity`, POSTs the offer, and feeds the answer back as a `ConnectResponse`. bedrock-protocol ships only LAN and Xbox-services signalling. |
| `src/protocol/client.js` | New `server.transport` setting (`"nethernet"` or the default `"raknet"`), passed explicitly so 3.61 does not probe both transports. NetherNet skips the RakNet ping. |
| `src/protocol/client.js` | **Bug fix.** A connection that closed *before spawn* never failed the connect attempt: it hung until the 300s timeout and the bot sat offline until the watchdog fired at 5 min. RakNet failures always came with an `error` event; a failed NetherNet negotiation (e.g. `connecterror:14`) only closes. A pre-spawn close now rejects, so the normal reconnect runs after 3s. |
| `cherrycraft.config.json` | **New.** `transport: "nethernet"`, `version: "1.26.60"`, one account (default `.auth_cache`), AFK only. |

Other servers are unaffected: without `server.transport` the bot stays on RakNet.

## Verification

- Bare library client: stayed connected for 2.5 min.
- Bot: 2.5 min, then 20 min connected, no kicks.
- Forced drop 60s after spawn: reconnected and spawned again in ~7s.
- Forced close before spawn: before the fix, no reconnect at all (reproduced); after it, "Connection failed", retry after 3s, spawned.
- `npm test` 20/20, `test:accounts` 7/7, `test:resilience` and `test:shop` pass.

## Still open

- **`/survival` (server switch) drops the bot back to the lobby.** After `/survival` the server sends two `change_dimension` packets (dimension 1, then 0, `respawn: true`). This is the proxy's server-switch trick. The connection closes ~0.1s later and the bot reconnects into the lobby. The next step is finding why the client closes there (likely the dimension-change handling or the packets that fail to decode around it), so the bot follows the switch instead.
- **One unexplained kick** ("Your connection to lobby encountered a problem") at 77s on the very first run. It has not reproduced in ~23 min of logged play. It is most likely a server-side backend hiccup; with the fix above the bot now recovers by itself.
- On Termux, `npm install` needs `git`: bedrock-protocol 3.61 pulls `prismarine-xbox-services` from GitHub.

## References

- [Winheberg: Bedrock 26.60, RakNet gives way to NetherNet](https://winheberg.com/en/blog/raknet-nethernet-minecraft-bedrock-26-60)
- [CakeHosting: Bedrock server and NetherNet](https://cakehosting.net/en/knowledge-base/bedrock-server-nethernet)
- [bedrock-crustaceans/nethernet](https://github.com/bedrock-crustaceans/nethernet): HTTP signalling reference implementation
- [df-mc/nethernet-spec](https://github.com/df-mc/nethernet-spec): NetherNet protocol spec
- [TCPShield Geyser / Bedrock docs](https://docs.tcpshield.com/premium-features/geyser)
