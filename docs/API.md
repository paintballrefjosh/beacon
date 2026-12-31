# Beacon API: cuelists and cues

Beacon has an HTTP API for scripts, buttons and other programs. This guide covers cuelists and cues.
Your own server documents every address, with a form to try it, at `/api/docs`.

## Before you start

1. **Make a token.** In Beacon, open **Admin → API Tokens → New token**. An **Operator** token can list
   and play. An **Editor** token can also add, change and delete. The token is shown once.
2. **Find the address.** On the Beacon computer it is `http://127.0.0.1:8080`. From another device use
   that computer's address; an Admin must have turned on access from the network.

The examples use two variables:

```sh
BEACON=http://127.0.0.1:8080/api/v1
AUTH="Authorization: Bearer YOUR_TOKEN"

curl -H "$AUTH" $BEACON/cuelists
```

A token works only while the account that made it does, and never has more access than that account.

## Ids and numbers

Wherever an address has `{cuelist}` or `{cue}`, use the number you see in Beacon or the id from a
listing. `/cuelists/1/cues/2.5` is cue 2.5 of cuelist 1. Numbers are easier to read; ids still work
after something is renumbered.

Everything is about the show that is open.

## Playing

| To                               | Send                                                   |
| -------------------------------- | ------------------------------------------------------ |
| Play the next cue (GO)           | `POST /cuelists/{cuelist}/go`                          |
| Go to the previous cue           | `POST /cuelists/{cuelist}/back`                        |
| Pause a running fade             | `POST /cuelists/{cuelist}/pause`                       |
| Resume                           | `POST /cuelists/{cuelist}/resume`                      |
| Release                          | `POST /cuelists/{cuelist}/release`                     |
| Play one cue                     | `POST /cuelists/{cuelist}/cues/{cue}/go`               |
| Set the cuelist's master, 0 to 1 | `PUT /cuelists/{cuelist}/master` with `{"level": 0.5}` |
| Release every cuelist            | `POST /playback/release-all`                           |
| See what a cuelist is playing    | `GET /cuelists/{cuelist}/playback`                     |
| See everything that is playing   | `GET /playback`                                        |

```sh
curl -X POST -H "$AUTH" $BEACON/cuelists/1/go
```

```json
{ "cuelistId": "01a2…", "activeCueId": "01a2…", "activeCueNumber": "1" }
```

- **Pause** holds something that is moving: a fade, or a follow or wait that is counting down. When
  nothing is moving it does nothing, and the answer has `"paused": false`.
- **GO** on a paused cuelist resumes it.
- **Release** takes an optional time in seconds:

```sh
curl -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"releaseTimeSec": 5}' $BEACON/cuelists/1/release
```

## Cuelists

| To                    | Send                                            |
| --------------------- | ----------------------------------------------- |
| List                  | `GET /cuelists` (`?include=cues` adds the cues) |
| Get one with its cues | `GET /cuelists/{cuelist}`                       |
| Add                   | `POST /cuelists`                                |
| Change                | `PATCH /cuelists/{cuelist}`                     |
| Copy                  | `POST /cuelists/{cuelist}/duplicate`            |
| Delete, with its cues | `DELETE /cuelists/{cuelist}`                    |

```sh
curl -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name": "Worship", "number": 5}' $BEACON/cuelists

curl -X PATCH -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"name": "Worship Set"}' $BEACON/cuelists/5
```

## Cues

| To      | Send                                    |
| ------- | --------------------------------------- |
| List    | `GET /cuelists/{cuelist}/cues`          |
| Get one | `GET /cuelists/{cuelist}/cues/{cue}`    |
| Add     | `POST /cuelists/{cuelist}/cues`         |
| Change  | `PATCH /cuelists/{cuelist}/cues/{cue}`  |
| Delete  | `DELETE /cuelists/{cuelist}/cues/{cue}` |

A cue number is text, so it is in quotes. Leave it out and the cue goes to the end.

```sh
curl -X POST -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"number": "2.5", "name": "Verse"}' $BEACON/cuelists/5/cues
```

Light values are set per fixture id (`GET /fixtures` lists them), from 0 to 1. `valuesPatch` changes
only what it names:

```sh
curl -X PATCH -H "$AUTH" -H "Content-Type: application/json" \
  -d '{"valuesPatch": {"FIXTURE_ID": {"Dimmer": {"kind": "raw", "value": 0.8}}}}' \
  $BEACON/cuelists/5/cues/2.5
```

Changes show up at once for everyone who has Beacon open, and are listed in the Audit Log.

### Not playing a cue too late

A GO that arrives late is worse than none. Add `expiresAt` to go, back, pause, resume, release or playing
one cue, and Beacon does nothing after that time:

```sh
curl -X POST -H "$AUTH" "$BEACON/cuelists/5/go?expiresAt=1798243202000"
```

The time is in milliseconds since 1970 **by Beacon's clock**, which may differ from yours:
`POST /commands/system.ping` answers with `serverTime`. A late request gets 409, and `details.now` in the
error is the time it is for Beacon.

## Letting people choose a cue

`GET /cuelists?include=cues&fields=id,number,name` has just what a list to choose from needs. Without
`fields` every cue comes with all its light values.

Subscribe to `cuelists.changed` on the WebSocket (see below) to know when to read it again:

```json
{ "showId": "01a2…", "cuelistIds": ["01a2…"] }
```

It comes when cuelists or cues are made, deleted, renamed or renumbered, when a cue's macros change, and
when another show opens; not when only lights change. `cuelistIds` is `null` when all of them may be
different, and `showId` is `null` when no show is open.

## Hearing about cues

To react when a cue plays, keep a WebSocket open to `/api/v1/ws` (`ws://`, or `wss://` with HTTPS). Sign
in with the same `Authorization` header, or with `?token=` where a header is not possible, and subscribe:

```json
{ "type": "subscribe", "id": "1", "topics": ["cue.events"] }
```

Beacon then sends a message each time a cue starts, completes its fade or is released:

```json
{
  "type": "event",
  "topic": "cue.events",
  "data": {
    "kind": "started",
    "cuelistId": "01a2…",
    "cueId": "01a2…",
    "cueNumber": "2.5",
    "cueName": "Verse",
    "at": 1798243200000,
    "by": { "kind": "token", "id": "01a2…", "displayName": "Slides", "via": "api" },
    "direct": false
  }
}
```

- `kind` is `started`, `completed` or `released`.
- `by` is who caused it, and `null` when Beacon went on by itself, such as a follow. **A program that also
  plays cues should skip the ones where `by.id` is its own**, or two programs can trigger each other
  forever. `GET /auth/me` gives a token's own id as `actor.id`.
- `direct` is true when Back or going straight to the cue started it.
- Nothing is repeated after a lost connection. `GET /playback` tells what is playing now.
- The `playback` topic has fade progress, masters and tempo, many times a second while something moves.

## Offering macros

Your program can offer macros, such as "Next slide", for people to put on cues in Beacon:

1. Each time it connects, it sends its list. Beacon remembers it while the program is away.

   ```sh
   curl -X POST -H "$AUTH" -H "Content-Type: application/json" \
     -d '{"macros": [{"id": "next", "name": "Next slide"}]}' $BEACON/commands/app.announce
   ```

2. On the WebSocket it also subscribes to `macros`.
3. In Beacon, somebody opens a cue's **Edit…**, then **Macros**, and picks one.
4. When the cue starts, the program gets the macro's `id` and `name` with the cue's `cuelistId`, `cueId`,
   `cueNumber` and `cueName`, on the topic `macros`.

Beacon lists macros in the order you send them, and people can search them. More fields help them choose:

| Field         | Meaning                                                                            |
| ------------- | ---------------------------------------------------------------------------------- |
| `id`, `name`  | Required, up to 200 characters. Keep the `id` the same when you rename the macro   |
| `group`       | A heading to list it under, such as the song a slide is from                       |
| `description` | A line under the name, up to 500 characters                                        |
| `image`       | A small PNG, JPEG or WebP as `data:image/…;base64,…`, up to 4096 characters        |
| `available`   | `false`: you keep it for the cues that have it, but nobody can add it to a cue now |

A list has at most 1000 macros and 1 MB. A cue that has a macro you no longer offer shows it as gone, so ask
which ones are in use before you leave any out. This looks at every show, not only the open one:

```sh
curl -H "$AUTH" $BEACON/apps/me/macros-in-use
# [{"id": "next", "showId": "01a2…", "cuelistId": "01a2…", "cueId": "01a2…"}]
```

Macros run when GO, a follow or timecode starts the cue. A setting of the cuelist also runs them on Back
and when a cue is started directly. A program is not asked to run the macros of a cue it started itself.

Cues remember a program by the **name of its token**. **Setup → Integrations → Apps** shows whether it is
connected, and sets whether Beacon sends to it, receives from it, or both. When receiving is off, its
playback requests get 403. Subscribe to `app.changed` to be told: `{"direction": "both"}` comes right after
subscribing and each time somebody changes it. It is `both`, `send` (Beacon only sends to the program),
`receive` (it only listens to it) or `off`.

## A client for C#

For C# there is a ready client: [integrations/dotnet-client](../integrations/dotnet-client/README.md).

## When something goes wrong

Errors come as `{"error": {"code": "…", "message": "…"}}`.

| Status | Meaning                                                                               |
| ------ | ------------------------------------------------------------------------------------- |
| 400    | Something in the request is not valid; `issues` says what                             |
| 401    | The token is missing, wrong, revoked or expired, or its account is not active         |
| 403    | The token may not do this                                                             |
| 404    | No such cuelist or cue                                                                |
| 409    | Not possible now, such as no show open, or GO on a cuelist without cues               |
| 423    | **Show Lock** is on: tokens can play cuelists but not change anything until it is off |
| 429    | Too many requests; slow down                                                          |

## Everything else

Groups, presets, fixtures, masters and the rest are in `/api/docs`. Every action in Beacon is also a
command: `POST /commands/{name}`, with `GET /commands` for the list.
