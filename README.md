# Percy — Dedicated Wood Farmer

This replacement focuses only on crop farming and self-preservation. It preserves the previous Minecraft connection settings (server, username, offline authentication setting and requested protocol version) and the configured home coordinates. It does not change an existing GitHub repository or deploy a new service.

## What remains

- Harvest mature wheat, carrots, potatoes, beetroot and nether wart.
- Replant harvested crops. Repair nearby empty plots only where neighboring crops identify one unambiguous species. Remember up to 128 unfinished plots until the bot session ends.
- Keep seed/food reserves. Deposit surplus farm items into nearby matching-item or empty chests. Never withdraw or deposit equipment. Storage automatically rotates through up to 64 candidate chest positions per scan; at most four are tried per storage cycle.
- Detect hostile Minecraft mobs within 8 blocks, defend within 3.2 blocks, equip a weapon/shield if available, equip better armor, and attempt a nearby safe retreat from creepers or at low health. Defense interrupts farm jobs; it does not deliberately chase distant mobs or attack players.
- Eat available food, prioritizing seed reserves unless hunger is critical. If critically hungry without food, attempt to harvest nearby edible crops. A wheat-only or nether-wart-only farm requires a separate food supply; no automatic cooking or bread crafting in this version.
- Reconnect after an ordinary disconnection using increasing delays. Provide a small HTTP health endpoint and read-only Minecraft chat command: `ai status`.

## What was removed

Companion practice, follow/guard commands, broad patrols, scheduled expeditions, remote survival camps, hunting, logging, tool crafting, furnace automation, general equipment/material collection, automatic sleeping, simulated conversation, the large chest-memory map, self-ping, random movement and anti-AFK features.

## Initial configuration

- Farming is limited to **32 blocks horizontally** and **12 blocks vertically** around the unchanged home position, in the configured dimension.
- The bot looks for mature crops or repairable farmland within **16 blocks of itself**. There is no general exploration; start the bot near the farm.
- Each farming cycle handles up to eight plots. A scheduler checks defense every 500 ms and begins a farm scan at most every eight seconds while free.
- `farm.storage-chests` accepts an array of objects such as `{"x":849,"y":67,"z":1228}` (example format; use your verified designated farm chest coordinates). The default empty list with `use-nearby-chests: true` permits deposits in matching-item or empty chests near home. For a strictly dedicated storage area, fill that list with verified farm chest positions; set `use-nearby-chests: false` to disable discovery when no list is supplied. Double-chest right halves are skipped.
- Navigation avoids digging, block towers and dangerous drops, and penalizes leaving the configured area. It is not a claim of protection against every possible route or terrain.
- No long-lived chest contents database; pending plots and retry positions are each capped at 128 entries. Temporary counters and plot memory reset on a new connection/process.

## Testing and deployment

The archive has source files at its root. Extract it, then upload the files into a **separate test repository** or replace a backup copy of your old files only when ready. Do not run both bot copies with the same username.

Use Node.js with:
```
npm install
npm test
npm start
```

Render: root directory contains package.json and index.js, build command `npm install`, start command `npm start`. No new hosting service is required. This design does not prevent hosting platforms from suspending idle services. Use hosting in accordance with the provider's rules.

The package retains the previously declared Mineflayer version 4.39.1 and pins the previously locked pathfinder version 2.4.5. The outdated package-lock.json from the old repository is intentionally not included; npm install generates a new lock if registry access is available. Remove the old package-lock.json before installing in a reused checkout.

The JavaScript syntax check and nine built-in mocked tests passed. A live game connection, dependency installation, exact RAM use, and actual server movement/chest behavior have not been verified. The server's authentication mode remains the user's previous setting; use a private/authorized server.

### Tree cleanup

Use `percy cleanup` to target floating natural tree remnants and disconnected natural leaves. Use `percy trees` to resume normal farming. The property rectangle X 797–916, Z 1184–1311 is excluded from tree harvesting at every height. Standalone player-placed logs and grounded stumps are not automatically classified as remnants.
