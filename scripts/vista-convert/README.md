# Vista show converter (one-off)

Copies part of a Vista (Chroma-Q) show into a **new** Beacon venue and show. This is not a Beacon
feature: the product does not import Vista files (SPEC §1). It was worked out from a single show
saved by Vista 3.4.1762 and may well not read others.

| Copied                                       | From               |
| -------------------------------------------- | ------------------ |
| Fixture numbers, names, universe and address | Vista patch export |
| 2D plan positions (not to scale, height 0)   | `.v3s` show file   |
| Static groups, in member order               | `.v3s` show file   |
| Fixture profiles                             | Files you supply   |

Not copied: cues, cuelists, presets, effects, dynamic groups, group icons, text labels, fixture
rotation, pan/tilt inversion.

## Run it

Keep the show file, patch export, profiles and config out of git (`dist-packages/` is ignored).

```sh
# Check the files: sends nothing.
node scripts/vista-convert/convert.mjs --config dist-packages/vista-convert.json

# Create the venue and show.
BEACON_NAME=Admin BEACON_PIN=… \
  node scripts/vista-convert/convert.mjs --config dist-packages/vista-convert.json \
  --url http://beacon-host:8080 --apply
```

`BEACON_TOKEN` (an Admin API token) can be used instead of a name and PIN.

**`--apply` opens the new show on that server, which changes what it is outputting.** Do not run it
during a service. It refuses to run if a venue with the configured name already exists. If it fails
part way, delete the new show and venue before running it again.

## Config

Paths are relative to the config file.

```json
{
  "venueName": "Converted venue",
  "showName": "Converted show",
  "showFile": "show.v3s",
  "patchFile": "patch export.csv",
  "layout": {
    "unitsPerMeter": 60,
    "blocks": [{ "from": 59, "to": 92, "originX": -381, "originY": 1562 }]
  },
  "types": {
    "Type name as in the patch export": { "file": "profile.gdtf", "mode": "Mode name" },
    "Another type": { "library": "ofl/maker/model", "mode": "4-channel" }
  }
}
```

A `block` is for fixtures drawn inside a matrix on the Vista view: their stored positions are
relative to the matrix, and the origin says where its top left corner sits on the view.
