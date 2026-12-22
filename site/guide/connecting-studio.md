# Connecting Studio

Rojo-Hub installs its own Studio plugin (Rojo 7.8's, changed to connect by itself). Open a place and
it syncs with its project. No port to type, and it reconnects after any Rojo restart.

After installing or updating Rojo-Hub, **reopen open places**: Studio loads a plugin only when a
place opens.

## Which project a place syncs with

Decided in VS Code, in this order:

1. the project you assigned it in the panel's **Studio places**;
2. the project whose `servePlaceIds` lists it;
3. the project whose `placeId` is it;
4. the project it last synced with.

So list your places in the project file:

```json
{
  "name": "MyGame",
  "servePlaceIds": [1234567890, 9876543210],
  "tree": { ... }
}
```

Only a serving project is connected to; start it and the place syncs without reopening.
`blockedPlaceIds` keeps a place away from a project.

The **first sync** of a place with a project asks Accept or Abort, because it can overwrite the place.
Accept once and that pair connects without asking from then on.

## Studio places

The panel section lists every open place, what it syncs with, and a list to assign it a project.
Assign one when the place is unsaved, unlisted, or claimed by two serving projects. A place that does
not connect by itself also shows the serving projects' ports, to connect by hand.

| Status | Do |
|---|---|
| *Synced* | Nothing. |
| *Connecting* | Wait. |
| *Waiting* | Start its project. |
| *Assign a project* | Pick one in the list. |
| *Rojo too old* | Pin `rojo-rbx/rojo@7.8.1`. |
| *Reopen the place* | Reopen it to load the new plugin. |

Pressing **Disconnect** (or **Abort**) leaves that session alone. Use the green **Connect to
‹project›** button in Studio to reconnect.

## Opening places from VS Code

Two settings, both off by default:

- `rojoHub.openPlaces`: each card lists its places with **Open**, and agents get `open_place`. An open
  place is never opened twice.
- `rojoHub.closePlaces`: cards get **Close** and **Reopen**, and agents `close_place` and
  `reopen_place`. Studio is asked to close as if you closed its window, so it still asks about unsaved
  changes; nothing is killed or saved for you. Reopening is how an open place loads an updated plugin.

## Good to know

- Branch switches never disconnect. When Rojo restarts (a crash, a port move, a stop and start),
  the plugin picks up the new session quietly: Studio stays on Connected and gets only what changed.
  It shows a disconnect only if the project does not come back.
- If the place's `PlaceId` or `GameId` changes to one the project file does not allow (publishing to
  another place, for example), the session ends with Rojo's message and is not reconnected by itself.
- Rojo's own plugin can stay, but Studio then shows two Rojo windows; the panel suggests removing it.
- Without Rojo-Hub running, the plugin behaves like Rojo's.
- `rojoHub.studioAutoConnect: "listed"` connects only places a project file lists or you assign.
- `rojoHub.studioPlugin: false` leaves Studio's plugins folder alone.
