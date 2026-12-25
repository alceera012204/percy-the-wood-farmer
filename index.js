'use strict';

const http = require('node:http');
const config = require('./settings.json');
const R = require('./farm-rules');
const {
  rememberChest,
  getRememberedItem
} = require('./chest-memory');
const {
  FARM_ITEMS, HOSTILES,
  SCAFFOLD_BLOCKS,
  isTreeLog, isNaturalLeaf, isTreeGround,
  dimensionName, keyOf, isAir, inArea,
  total, surplus, chooseFood, bestWeapon,
  bestAxe, matchingChest, materialRank
} = R;

const bounded = (value, fallback, min, max) => Number.isFinite(Number(value))
  ? Math.max(min, Math.min(max, Math.floor(Number(value)))) : fallback;
const options = {
  radius: bounded(config.farm.radius, 128, 4, 256),
  height: bounded(config.farm['vertical-range'], 48, 2, 64),
  scanRadius: bounded(config.farm['scan-radius'], 64, 4, 128),
  protectHomeRadius: bounded(config.farm['protect-home-radius'], 24, 8, 64),
  scanInterval: bounded(config.farm['scan-interval-ms'], 1000, 1000, 60000),
  batch: bounded(config.farm['batch-size'], 64, 1, 128),
  storageRadius: bounded(config.farm['storage-radius'], 32, 4, 64),
  foodReserve: bounded(config.farm['food-reserve'], 24, 4, 64),
  freeSlots: bounded(config.farm['minimum-free-slots'], 4, 1, 12),
  threatRange: bounded(config.defense.range, 8, 3, 16),
  retreatHealth: bounded(config.defense['retreat-health'], 8, 2, 16),
  attackRange: Math.max(2, Math.min(3.2, Number(config.defense['attack-range']) || 3.2))
};
const WAIT = ms => new Promise(resolve => setTimeout(resolve, ms));
const CANCEL = 'Task interrupted';
const CHUNK_READY_DELAY = 2000;

const JUNK_ITEMS = new Set([
    // Seeds
    'wheat_seeds',
    'beetroot_seeds',
    'melon_seeds',
    'pumpkin_seeds',
    'torchflower_seeds',
    'pitcher_pod',
    // Grass and vegetation
    'short_grass',
    'tall_grass',
    'fern',
    'large_fern',
    'dead_bush',
    'vine',
    'glow_lichen',
    'hanging_roots',
    'leaf_litter',
    'bush',
    'firefly_bush',
    'short_dry_grass',
    'tall_dry_grass',
    'seagrass',
    'lily_pad',
    // Flowers
    'dandelion',
    'poppy',
    'blue_orchid',
    'allium',
    'azure_bluet',
    'red_tulip',
    'orange_tulip',
    'white_tulip',
    'pink_tulip',
    'oxeye_daisy',
    'cornflower',
    'lily_of_the_valley',
    'sunflower',
    'lilac',
    'rose_bush',
    'peony',
    'pink_petals',
    'wildflowers',
    'closed_eyeblossom',
    'open_eyeblossom',
    // Unnecessary natural blocks
    'sand',
    'red_sand',
    'gravel',
    'clay_ball',
    'snowball',
    'mud',
    'moss_block',
    'moss_carpet',
    'pale_moss_block',
    'pale_moss_carpet',
    'pale_hanging_moss',
    'rooted_dirt',
    // Unwanted mob drops
    'rotten_flesh',
    'spider_eye',
    'feather',
    'ink_sac',
    'glow_ink_sac'
  ]);

function makeSession(
  bot,
  { Movements, goals },
  clock = Date.now,
  mode = { afk: false }
) {
  const home = config.home;
  if (!mode.workMode) mode.workMode = 'trees';
  let alive = true, active = null, generation = 0, nextFarm = 0;
  let bedRequest = null;
  let nextCrouch = 0;
  let crouchUntil = 0;
  let nextAfkTravel = 0;
  let afkArrived = false;
  let nextAttack = 0, nextRetreat = 0, nextEat = 0, nextStorage = 0, shield = false;
  let container = null, ticker = null, idleReason = 'Waiting for world', nextNotice = 0;
  let harvested = 0, stored = 0, lastStatus = 0, chestCursor = 0;
  const retry = new Map(); // Bounded retry list; cleared incrementally.
  let currentTree = null;
  const pendingPlanting = mode.pendingPlanting ??= [];
  let nextPlantRetry = 0;
  const placedScaffolds = mode.placedScaffolds ??= new Map();
  const scaffoldOptions = {
    enabled: true,
    maxHeight: 32,
    reserve: 64,
    cleanup: true
  };
  const move = new Movements(bot);
  move.canDig = false;
  move.allowSprinting = true;
  move.allow1by1towers = false;
  move.allowParkour = false;
  move.allowFreeMotion = false;
  move.maxDropDown = 3;
  move.scafoldingBlocks = [];
  move.liquidCost = 1000;
  move.infiniteLiquidDropdownDistance = false;
  if (Array.isArray(move.exclusionAreasStep)) {
    move.exclusionAreasStep.push(block => block?.position &&
      !inArea(block.position, home, Math.max(options.radius, options.storageRadius) + 2, options.height + 2) ? 100 : 0);
  }
  bot.pathfinder.setMovements(move);
  const notice = msg => {
    idleReason = msg;
    if (clock() >= nextNotice) {
      nextNotice = clock() + 30000;
      console.log('[Farm] ' + msg);
    }
  };
  const correctDimension = () => dimensionName(bot.game?.dimension) === dimensionName(home.dimension);
  const inside = p => correctDimension() && inArea(p, home, options.radius, options.height);
  const protectedProperty = p => p.x >= 797 && p.x <= 916 && p.z >= 1184 && p.z <= 1311;
  const treeInside = p =>
    inside(p) && !protectedProperty(p) &&
    Math.hypot(p.x - home.x, p.z - home.z) >
    options.protectHomeRadius &&
    Math.hypot(p.x - 868, p.z - 1282) > 8;
  const storageInside = p => correctDimension() && inArea(p, home, options.storageRadius, options.height);
  const ready = () => alive && bot.entity?.position && bot.health > 0;
  const items = () => bot.inventory.items();
  const within = (p, n) => bot.entity.position.distanceTo(p) <= n;

  // --- Task safety and movement ---
  function eligibleThreats() {
    if (!config.defense.enabled || !ready()) return [];
    return Object.values(bot.entities || {}).filter(e => e?.position && e.isValid !== false &&
      ['mob', 'hostile'].includes(e.type) && HOSTILES.has(e.name) && within(e.position, options.threatRange))
      .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position));
  }
  function check(id, defend = false) {
    if (!ready() || id !== generation || (!defend && (!correctDimension() || eligibleThreats().length))) throw new Error(CANCEL);
  }
  function lowerShield() {
    if (!shield) return;
    try { bot.deactivateItem(); } catch { }
    shield = false;
  }
  function stopMotion() {
    try { bot.pathfinder.setGoal(null); } catch { }
    try { Promise.resolve(bot.stopDigging()).catch(() => { }); } catch { }
    try { bot.clearControlStates(); } catch { }
  }
  function interrupt() {
    generation++;
    stopMotion();
    if (container) {
      try { container.close(); } catch { }
      container = null;
    }
    lowerShield();
  }
  function defer(p, delay = 45000) {
    const k = keyOf(p);
    retry.delete(k);
    retry.set(k, clock() + delay);
    while (retry.size > 128) retry.delete(retry.keys().next().value);
  }
  const available = p => (retry.get(keyOf(p)) || 0) <= clock();
  function run(name, fn) {
    if (active || !ready()) return;
    const id = ++generation;
    const task = { name, id, started: clock() };
    active = task;
    Promise.resolve().then(() => fn(id)).catch(err => {
      if (err.message !== CANCEL && alive) console.log('[' + name + '] ' + err.message);
    }).finally(() => {
      if (active === task) {
        stopMotion();
        active = null;
      }
    });
  }
  async function travel(p, id, reach = 2, defend = false, timeout = 20000) {
    check(id, defend);
    if (within(p, reach + 0.4)) return;
    const goal = new goals.GoalNear(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z), reach);
    let timeoutId;
    bot.pathfinder.setMovements(move);
    try {
      await Promise.race([
        bot.pathfinder.goto(goal),
        new Promise((_, reject) => {
          timeoutId = setTimeout(() => reject(new Error('Navigation timeout')), timeout);
        })
      ]);
      check(id, defend);
      if (!within(p, reach + 1.5)) throw new Error('Arrival not confirmed');
    } finally {
      clearTimeout(timeoutId);
      if (bot.pathfinder.goal === goal) bot.pathfinder.setGoal(null);
    }
  }

  // --- Dropped item collection ---
  async function clearDropObstruction(drop, id) {
    check(id);

    if (!currentTree?.originalLogs?.length) return false;

    const target = drop.position.floored();

    for (let y = -1; y <= 1; y++) {
      check(id);

      const p = target.offset(0, y, 0);

      if (!treeInside(p)) continue;

      const block = bot.blockAt(p);

      if (!block || !bot.canDigBlock(block)) continue;

      const isOwnedLog =
        block.name === currentTree.name &&
        currentTree.originalLogs.some(log =>
          keyOf(log) === keyOf(p)
        );

      const isOwnedLeaf =
        isNaturalLeaf(block, currentTree.name) &&
        Number(block.getProperties?.()?.distance) === 7 &&
        currentTree.originalLogs.some(log =>
          log.distanceTo(p) <= 4
        );

      if (!isOwnedLog && !isOwnedLeaf) continue;

      if (isOwnedLeaf) {
        if (bot.heldItem) {
          await bot.unequip('hand');
        }

        if (bot.heldItem) continue;
      } else {
        const axe = bestAxe(items());

        if (axe) await bot.equip(axe, 'hand');
      }

      check(id);

      await bot.dig(block, true);

      check(id);

      console.log('[Collection] Cleared ' + block.name);

      await WAIT(200);

      return true;
    }

    return false;
  }
  async function collectDrops(p, id) {
    const attempted = new Set();

    for (let j = 0; j < 16; j++) {
      check(id);

      if (bot.inventory.emptySlotCount() <= options.freeSlots) {
        break;
      }

      const drop = Object.values(bot.entities || {})
        .filter(e => {
          if (e?.name !== 'item' ||
            !e.position ||
            attempted.has(e.id) ||
            !inside(e.position) ||
            e.position.distanceTo(p) > 16 ||
            !within(e.position, 16)) {
            return false;
          }

          try {
            const name = e.getDroppedItem()?.name;

            return FARM_ITEMS.has(name);
          } catch {
            return false;
          }
        })
        .sort((a, b) =>
          bot.entity.position.distanceTo(a.position) -
          bot.entity.position.distanceTo(b.position)
        )[0];

      if (!drop) break;

      attempted.add(drop.id);

      try {
        if (drop.position.y > bot.entity.position.y + 1) {
          await clearDropObstruction(drop, id);
        }

        check(id);

        if (!bot.entities[drop.id]) continue;

        try {
          await travel(drop.position, id, 0, false, 4000);
        } catch (err) {
          if (err.message === CANCEL) throw err;

          if (await clearDropObstruction(drop, id)) {
            check(id);

            if (bot.entities[drop.id]) {
              await travel(drop.position, id, 0, false, 4000);
            }
          }
        }

        check(id);

        await WAIT(500);

        if (!bot.entities[drop.id]) {
          console.log('[Collection] Dropped item recovered');
        }
      } catch (err) {
        if (err.message === CANCEL) throw err;
      }
    }
  }

  // --- Tree discovery and scaffolding ---
  function findNaturalTree(hanging = false) {
    const inspected = new Set();
    let nearestTree = null;
    let nearestDistance = Infinity;
    for (const p of findTreeCandidates()) {
      if (inspected.has(keyOf(p))) continue;
      inspected.add(keyOf(p));
      const tree = inspectTree(p, hanging);
      if (!tree) continue;
      for (const log of tree.logs) inspected.add(keyOf(log));
      const distance = bot.entity.position.distanceTo(tree.origin);
      if (distance < nearestDistance) {
        nearestTree = tree;
        nearestDistance = distance;
      }
    }
    if (nearestTree) console.log('[Tree] Selected nearest tree at ' + nearestDistance.toFixed(1) + ' blocks');
    return nearestTree;
  }

  function getScaffoldItem() {
    for (const name of SCAFFOLD_BLOCKS) {
      const item = items().find(i => i.name === name);

      if (item) return item;
    }

    return null;
  }
  async function scaffoldUp(id) {
    check(id);

    if (!scaffoldOptions.enabled) return false;
    if (!bot.entity.onGround) return false;
    if (placedScaffolds.size >= scaffoldOptions.maxHeight) {
      return false;
    }

    const material = getScaffoldItem();

    if (!material) {
      idleReason = 'No scaffolding materials available';
      return false;
    }

    const feet = bot.entity.position.floored();
    const below = bot.blockAt(feet.offset(0, -1, 0));
    const target = bot.blockAt(feet);
    const head = bot.blockAt(feet.offset(0, 1, 0));
    const above = bot.blockAt(feet.offset(0, 2, 0));

    if (!treeInside(feet) || !treeInside(feet.offset(0,2,0))) return false;

    if (!below || below.boundingBox !== 'block') {
      return false;
    }

    if (above && !isAir(above) && treeInside(above.position) && bot.canDigBlock(above) &&
        ((currentTree && isNaturalLeaf(above,currentTree.name) && currentTree.originalLogs.some(p => p.distanceTo(above.position)<=4)) ||
         (mode.workMode === 'cleanup' && isCleanupLeaf(above)))) {
      if (bot.heldItem) await bot.unequip('hand');
      check(id);
      const fresh = bot.blockAt(above.position);
      if (fresh?.name !== above.name || !bot.canDigBlock(fresh)) return false;
      await bot.dig(fresh,true); check(id);
      if (!isAir(bot.blockAt(above.position))) return false;
      return await scaffoldUp(id);
    }
    if (!target || !head || !above ||
      !isAir(target) || !isAir(head) || !isAir(above)) {
      return false;
    }

    await bot.equip(material, 'hand');

    check(id);

    try {
      bot.setControlState('jump', true);

      for (let attempt = 0; attempt < 20; attempt++) {
        await WAIT(50);

        check(id);

        if (bot.entity.position.y >= feet.y + 1.05) {
          break;
        }
      }

      if (bot.entity.position.y < feet.y + 1.05) {
        return false;
      }

      if (!isAir(bot.blockAt(feet))) return false;

      await bot.placeBlock(
        below,
        feet.offset(0, 1, 0).minus(feet)
      );

      const placed = bot.blockAt(feet);

      if (placed?.name !== material.name) {
        return false;
      }

      placedScaffolds.set(keyOf(feet), {
        position: feet.clone(),
        name: material.name
      });

      console.log(
        '[Scaffold] Placed ' + material.name +
        ' at ' + keyOf(feet)
      );

      return true;

    } finally {
      bot.setControlState('jump', false);
    }
  }
  async function climbForLog(p, id) {
    check(id);

    if (!scaffoldOptions.enabled) return false;
    if (!treeInside(p)) return false;

    const pos = bot.entity.position;

    const horizontalDistance = Math.hypot(
      p.x + 0.5 - pos.x,
      p.z + 0.5 - pos.z
    );

    if (horizontalDistance > 3) return false;

    for (let step = 0;
      step < scaffoldOptions.maxHeight;
      step++) {

      check(id);

      const target = bot.blockAt(p);

      if (!isTreeLog(target) && !isNaturalLeaf(target, currentTree?.name) && !isCleanupLeaf(target)) 
      { return false;
      }

      if (bot.canDigBlock(target)) {
        return true;
      }

      if (p.y <= bot.entity.position.y) {
        return false;
      }

      if (!(await scaffoldUp(id))) {
        return false;
      }

      await WAIT(600);
    }

    return false;
  }
  async function equipScaffoldTool(block, id) {
    check(id);

    const shovelBlocks = [
      'dirt',
      'coarse_dirt',
      'rooted_dirt',
      'grass_block',
      'sand',
      'red_sand',
      'gravel'
    ];

    const suffix = shovelBlocks.includes(block.name)
      ? '_shovel'
      : '_pickaxe';

    const tool = items().find(
      i => i.name.endsWith(suffix)
    );

    if (tool) {
      if (bot.heldItem?.slot !== tool.slot || bot.heldItem?.name !== tool.name) await bot.equip(tool, 'hand');
    } else if (bot.heldItem) {
      await bot.unequip('hand');
    }

    check(id);
  }
  async function descendScaffold(id) {
    check(id);

    bot.pathfinder.setGoal(null);
    bot.clearControlStates();

    for (let step = 0; step < 64; step++) {
      check(id);

      // Wait until Percy is standing steadily.
      for (let wait = 0; wait < 20; wait++) {
        if (bot.entity.onGround) break;

        await WAIT(100);
        check(id);
      }

      if (!bot.entity.onGround) return false;

      const feet = bot.entity.position.floored();
      const below = feet.offset(0, -1, 0);
      const key = keyOf(below);
      const record = placedScaffolds.get(key);

      // Percy is no longer standing on scaffolding.
      if (!record) return true;

      const block = bot.blockAt(below);

      if (!block) return false;

      if (block.name !== record.name) {
        placedScaffolds.delete(key);
        return true;
      }

      if (!treeInside(below)) return false;

      // Check for a safe landing within 3 blocks.
      let safeLanding = false;

      for (let depth = 1; depth <= 3; depth++) {
        const landing = bot.blockAt(
          below.offset(0, -depth, 0)
        );

        if (!landing) break;

        if (
          landing.name.includes('lava') ||
          landing.name.includes('fire') ||
          landing.name.includes('cactus')
        ) {
          break;
        }

        if (landing.boundingBox === 'block') {
          safeLanding = true;
          break;
        }

        if (!isAir(landing)) break;
      }

      if (!safeLanding || !bot.canDigBlock(block)) {
        for (const [dx, dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
          for (let dy = -3; dy <= 0; dy++) {
            const q = feet.offset(dx, dy, dz);
            const floor = bot.blockAt(q.offset(0,-1,0));
            if (!inside(q) || floor?.boundingBox !== 'block' ||
                /lava|magma|campfire|cactus|fire|powder_snow/.test(floor.name) ||
                !isAir(bot.blockAt(q)) || !isAir(bot.blockAt(q.offset(0,1,0)))) continue;
            try {
              await travel(q,id,0,false,4000);
              check(id);
              if (!placedScaffolds.has(keyOf(bot.entity.position.floored().offset(0,-1,0)))) return true;
            } catch (err) { if (err.message === CANCEL) throw err; }
          }
        }
        console.log('[Scaffold] Safe descent unavailable');
        return false;
      }

    await equipScaffoldTool(block, id);
    check(id);

    const current = bot.blockAt(below);

    if (
      !treeInside(below) ||
      current?.name !== record.name
    ) {
      return false;
    }

    await bot.dig(current, true);
    check(id);

    if (!isAir(bot.blockAt(below))) {
      return false;
    }

    placedScaffolds.delete(key);

    console.log('[Scaffold] Descending: ' + key);

    await WAIT(800);
  }

  return false;
}
  async function cleanupScaffolds(id) {
    check(id);

    if (!scaffoldOptions.cleanup) return false;

    await descendScaffold(id);

    check(id);

    const supportingBlock = bot.entity.position
      .floored().offset(0, -1, 0);

    if (placedScaffolds.has(keyOf(supportingBlock))) {
      return false;
    }

    const remaining = [...placedScaffolds.values()]
      .sort((a, b) => b.position.y - a.position.y);

    for (const record of remaining) {
      check(id);

      const p = record.position;
      const key = keyOf(p);
      const block = bot.blockAt(p);

      if (!block) continue;

      if (block.name !== record.name) {
        placedScaffolds.delete(key);
        continue;
      }

      if (!treeInside(p)) continue;
      if (!bot.canDigBlock(block)) {
        try {
          await travel(p, id, 3, false, 5000);
          check(id);
        } catch (err) {
          if (err.message === CANCEL) throw err;
          continue;
        }
      }

      if (!bot.canDigBlock(block)) continue;

      const below = bot.entity.position
        .floored().offset(0, -1, 0);

       if (keyOf(below) === key) continue;

      const fresh = bot.blockAt(p);
      if (!treeInside(p) || fresh?.name !== record.name || !bot.canDigBlock(fresh)) continue;
      await equipScaffoldTool(fresh, id);
      check(id);
      const confirmed = bot.blockAt(p);
      if (confirmed?.name !== record.name || !bot.canDigBlock(confirmed)) continue;
      await bot.dig(confirmed, true);

      if (isAir(bot.blockAt(p))) {
        placedScaffolds.delete(key);

        console.log('[Scaffold] Cleaned ' + key);
      }

      await WAIT(300);
    }

    return !placedScaffolds.has(keyOf(bot.entity.position.floored().offset(0,-1,0)));
  }
  // Rotate climbing columns after failures instead of rebuilding the same tower.
  const climbCursor = new Map();
  async function approachLog(p, id) {
    check(id);
    const target = () => bot.blockAt(p);
    if (!treeInside(p) || !(isTreeLog(target()) || isCleanupLeaf(target()) || isNaturalLeaf(target(), currentTree?.name))) return false;
    if (target() && bot.canDigBlock(target())) return true;
    if (placedScaffolds.size && !(await cleanupScaffolds(id))) return false;
    const columns = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1],[2,0],[-2,0],[0,2],[0,-2]];
    const key = keyOf(p);
    const cursor = climbCursor.get(key) || 0;
    for (let i = 0; i < 3; i++) {
      check(id);
      const [dx,dz] = columns[(cursor+i)%columns.length];
      climbCursor.set(key, (cursor+i+1)%columns.length);
      if (climbCursor.size > 256) climbCursor.delete(climbCursor.keys().next().value);
      let stand = null;
      for (let y = 0; y <= scaffoldOptions.maxHeight; y++) {
        const q = p.offset(dx,-y,dz);
        if (!treeInside(q)) continue;
        if (isAir(bot.blockAt(q)) && isAir(bot.blockAt(q.offset(0,1,0))) &&
            bot.blockAt(q.offset(0,-1,0))?.boundingBox === 'block') { stand=q; break; }
      }
      if (!stand) continue;
      try {
        await travel(stand,id,0,false,6000);
        check(id);
        if (target() && bot.canDigBlock(target())) { climbCursor.delete(key); return true; }
        if (await climbForLog(p,id)) { climbCursor.delete(key); return true; }
      } catch(err) { if (err.message === CANCEL) throw err; }
      if (placedScaffolds.size && !(await cleanupScaffolds(id))) return false;
    }
    console.log('[Scaffold] Alternate climbing columns will be tried next cycle');
    return false;
  }

  // --- Tree harvesting and replanting ---
  async function harvestLog(p, logName, id) {
    check(id);

    if (!treeInside(p)) return false;

    let block = bot.blockAt(p);

    if (block?.name !== logName) return false;

    if (!(await approachLog(p, id))) {
      return false;
    }

    check(id);

    const axe = bestAxe(items());

    if (axe) {
      await bot.equip(axe, 'hand');
      check(id);
    } else if (bot.heldItem) {
      await bot.unequip('hand');
      check(id);
    }

    block = bot.blockAt(p);

    if (!treeInside(p) ||
      block?.name !== logName ||
      !bot.canDigBlock(block)) {
      return false;
    }

    await bot.dig(block, true);

    check(id);

    if (!bot.blockAt(p) || bot.blockAt(p).name === logName) {
      return false;
    }

    harvested++;

    console.log('[Tree] Harvested ' + logName);

    await WAIT(500);
    return true;
  }
  async function clearTreeLeaves(tree, id) {
    check(id);

    if (!tree?.originalLogs?.length) return;

    // Do not clear leaves if original logs remain.
    if (tree.originalLogs.some(p =>
      bot.blockAt(p)?.name === tree.name
    )) return;

    const leaves = bot.findBlocks({
      point: tree.origin,
      matching: b => isNaturalLeaf(b, tree.name),
      maxDistance: 32,
      count: 512
    }).filter(p =>
      treeInside(p) &&
      tree.originalLogs.some(log =>
        log.distanceTo(p) <= 4
      )
    );

    let cleared = 0;

    for (const p of leaves) {
      check(id);

      if (cleared >= 128 ||
        bot.food < 18 ||
        bot.inventory.emptySlotCount() <= options.freeSlots) {
        break;
      }

      let block = bot.blockAt(p);

      if (!isNaturalLeaf(block, tree.name)) continue;

      // Only clear leaves disconnected from logs.
      if (Number(block.getProperties?.()?.distance) !== 7) {
        continue;
      }

      try {
        if (!bot.canDigBlock(block)) {
          try {
            await approachLog(p, id);
          } catch (err) {
            if (err.message === CANCEL) throw err;
          }

          check(id);

          block = bot.blockAt(p);

          if (!isNaturalLeaf(block, tree.name)) continue;

          if (!bot.canDigBlock(block)) {
            await climbForLog(p, id);
          }

          check(id);

          block = bot.blockAt(p);

          if (!block || !bot.canDigBlock(block)) continue;
        }

        check(id);

        if (bot.heldItem) {
          await bot.unequip('hand');
        }

        check(id);

        if (bot.heldItem) continue;

        block = bot.blockAt(p);

        if (!treeInside(p) ||
          !isNaturalLeaf(block, tree.name) ||
          Number(block.getProperties?.()?.distance) !== 7 ||
          !bot.canDigBlock(block)) {
          continue;
        }

        await bot.dig(block, true);

        check(id);

        if (isAir(bot.blockAt(p))) {
          cleared++;
        }

        await WAIT(100);

      } catch (err) {
        if (err.message === CANCEL) throw err;
      }
    }

    console.log('[Leaves] Cleared ' + cleared + ' leaves');

    if (placedScaffolds.size > 0) {
      const cleaned = await cleanupScaffolds(id);

      check(id);

      if (!cleaned) return;
    }

  }
  async function replantTree(tree, id) {
    check(id);

    if (!tree?.origin) return false;

    const species = tree.name.replace(/_log$/, '');

    const saplingName = species === 'mangrove'
      ? 'mangrove_propagule'
      : species + '_sapling';

    const largeTree = [
      'dark_oak',
      'pale_oak'
    ].includes(species);

    const required = largeTree ? 4 : 1;

    if (total(items(), saplingName) < required) {
      console.log(
        '[Replant] Insufficient ' + saplingName +
        '. Required: ' + required +
        ', Available: ' + total(items(), saplingName)
      );
      return false;
    }

    const grounds = bot.findBlocks({
      point: tree.origin,
      matching: b =>
        ['grass_block', 'dirt'].includes(b.name),
      maxDistance: 20,
      count: 4096
    });

    const candidates = grounds.filter(p => {
      const distance = Math.hypot(
        p.x - tree.origin.x,
        p.z - tree.origin.z
      );

      return distance <= 12 &&
        Math.abs(p.y - tree.origin.y) <= 32 &&
        treeInside(p);
    }).sort((a, b) =>
      bot.entity.position.distanceTo(a) -
      bot.entity.position.distanceTo(b)
    );

    function suitable(p) {
      if (!treeInside(p)) return false;

      if (!['grass_block', 'dirt'].includes(
        bot.blockAt(p)?.name
      )) return false;

      // Require open space around and above the site.
      for (let x = -1; x <= 1; x++) {
        for (let z = -1; z <= 1; z++) {
          for (let y = 1; y <= 6; y++) {
            const target = p.offset(x, y, z);

            if (!treeInside(target) ||
              !isAir(bot.blockAt(target))) {
              return false;
            }
          }
        }
      }

      return true;
    }

    for (const p of candidates.slice(0, 64)) {
      check(id);

      const plots = largeTree
        ? [
          p,
          p.offset(1, 0, 0),
          p.offset(0, 0, 1),
          p.offset(1, 0, 1)
        ]
        : [p];

      if (!plots.every(suitable)) continue;

      try {
        await travel(p.offset(0, 1, 0), id, 3, false, 6000);

        check(id);

        if (!plots.every(suitable)) continue;

        let plantedCount = 0;

        for (const plot of plots) {
          check(id);

          const sapling = items().find(
            i => i.name === saplingName
          );

          if (!sapling) break;

          const ground = bot.blockAt(plot);
          const above = bot.blockAt(plot.offset(0, 1, 0));

          if (!treeInside(plot) ||
            !treeInside(plot.offset(0, 1, 0)) ||
            !['grass_block', 'dirt'].includes(ground?.name) ||
            !isAir(above)) {
            break;
          }

          await bot.equip(sapling, 'hand');

          check(id);

          await bot.placeBlock(
            ground,
            plot.offset(0, 1, 0).minus(plot)
          );

          check(id);

          if (bot.blockAt(plot.offset(0, 1, 0))?.name
            !== saplingName) {
            break;
          }

          plantedCount++;

          await WAIT(150);
        }

        console.log(
          '[Replant] Planted ' + plantedCount +
          ' ' + saplingName
        );

        return plantedCount === required;

      } catch (err) {
        if (err.message === CANCEL) throw err;
        console.log('[Replant] Planting failed: ' + err.message);
        return false;
      }
    }

    console.log('[Replant] No suitable planting location');

    return false;
  }
  async function harvestTree(id) {
    check(id);

    if (!currentTree) {
      currentTree = mode.workMode === 'cleanup' ? findHangingTree() : findNaturalTree();

      if (!currentTree) {
        idleReason = 'No valid trees nearby';
        return false;
      }

      console.log(
        '[Tree] Detected ' + currentTree.name +
        ' with ' + currentTree.logs.length + ' logs'
      );
    }

    let batchCount = 0;
    const failedLogs = new Set();

    while (
      currentTree.logs.length > 0 &&
      batchCount < options.batch
    ) {
      check(id);

      if (bot.food <= 6 ||
        bot.inventory.emptySlotCount() <= 1 ||
        (bot.food < 18 &&
          chooseFood(items(), bot.registry, bot.food, 0))) {
        break;
      }

      currentTree.logs.sort((a, b) => {
        const reachable = p => { const block = bot.blockAt(p); return block && bot.canDigBlock(block) ? 1 : 0; };
        const preference = placedScaffolds.has(keyOf(bot.entity.position.floored().offset(0,-1,0)))
          ? reachable(b) - reachable(a) : 0;
        return preference || b.y - a.y || bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b);
      });
      const p = currentTree.logs.find(p => !failedLogs.has(keyOf(p)));
      if (!p) break;
      const removeLog = () => { currentTree.logs = currentTree.logs.filter(q => keyOf(q) !== keyOf(p)); };

      if (!treeInside(p) ||
        bot.blockAt(p)?.name !== currentTree.name) {
        removeLog();
        continue;
      }

      try {
        if (await harvestLog(p, currentTree.name, id)) {
          batchCount++;
          removeLog();
        } else {
          console.log('[Tree] Unfinished log. Will retry.');
          failedLogs.add(keyOf(p));
        }
      } catch (err) {
        if (err.message === CANCEL) throw err;

        console.log('[Tree] Harvest retry: ' + err.message);
        failedLogs.add(keyOf(p));
      }
    }

    if (placedScaffolds.size > 0) {
      const cleaned = await cleanupScaffolds(id);
      check(id);
      if (!cleaned) {
        idleReason = 'Scaffold cleanup pending';
        return batchCount > 0;
      }
    }

    if (currentTree.logs.length === 0) {
      const remainingLogs = currentTree.originalLogs.filter(p => {
        const block = bot.blockAt(p);
        return !block || block.name === currentTree.name;
      });
      if (remainingLogs.length > 0) {
       currentTree.logs = remainingLogs.map(p => p.clone());
      console.log(
        '[Tree] Unfinished tree: ' +
        remainingLogs.length + ' logs remaining'
      );
      return batchCount > 0;
    }
    const finishedTree = currentTree;

      {
        await collectDrops(bot.entity.position.clone(), id);
        check(id);
        console.log('[Tree] Clearing remaining leaves');
        await clearTreeLeaves(finishedTree, id);
        check(id);
        if (placedScaffolds.has(keyOf(bot.entity.position.floored().offset(0,-1,0)))) return batchCount > 0;
        console.log('[Tree] Collecting remaining dropped items');
        await collectDrops(bot.entity.position.clone(), id);
        check(id);
        if (bot.food <= 6) {
          console.log('[Replant] Waiting for food');
          return batchCount > 0;
        }
        console.log('[Replant] Starting planting stage');
        const planted = await replantTree(finishedTree, id);
        check(id);
        if (planted) {
          console.log('[Replant] Planting completed successfully');
        } else {
          console.log('[Replant] Planting unsuccessful; queued for retry');
          if (pendingPlanting.length < 64) pendingPlanting.push(finishedTree);
        }
      }

      console.log('[Tree] Finished tree harvesting attempt');
      currentTree = null;
    }
    return batchCount > 0;
  }

  // --- Natural tree validation ---
  function inspectTree(start, hanging = false) {
    const first = bot.blockAt(start);

    if (!isTreeLog(first) || !treeInside(start)) {
      return null;
    }

    const logName = first.name;
    const queue = [start];
    const visited = new Set();
    const logs = [];

    let naturalLeaves = false;
    let naturalGround = false;

    const maxLogs = 256;

    while (queue.length > 0) {
      const p = queue.shift();
      const key = keyOf(p);

      if (visited.has(key)) continue;
      visited.add(key);

      const block = bot.blockAt(p);

      if (!block) return null;
      if (block.name !== logName) continue;

      if (!treeInside(p)) return null;

      logs.push(p);

      if (logs.length > maxLogs) return null;

      if (isTreeGround(bot.blockAt(p.offset(0, -1, 0)))) {
        naturalGround = true;
      }

      for (let x = -1; x <= 1; x++) {
        for (let y = -1; y <= 1; y++) {
          for (let z = -1; z <= 1; z++) {
            if (x === 0 && y === 0 && z === 0) continue;

            const nearby = p.offset(x, y, z);
            const neighbor = bot.blockAt(nearby);

            if (!neighbor) return null;

            if (isNaturalLeaf(neighbor, logName)) {
              naturalLeaves = true;
            }

            if (neighbor.name === logName &&
              !visited.has(keyOf(nearby))) {
              queue.push(nearby);
            }
          }
        }
      }
    }

    if (logs.length < (hanging ? 1 : 3)) return null;
    if (!naturalLeaves || (hanging ? naturalGround : !naturalGround)) return null;

    return {
      name: logName,
      logs,
      originalLogs: logs.map(p => p.clone()),
      origin: logs.reduce((a, b) =>
        a.y <= b.y ? a : b
      ).clone()
    };
  }
  function findTreeCandidates() {
    return bot.findBlocks({
      matching: b => isTreeLog(b),
      maxDistance: options.scanRadius,
      count: 256
    }).filter(p =>
      treeInside(p) &&
      available(p)
    ).sort((a, b) =>
      bot.entity.position.distanceTo(a) -
      bot.entity.position.distanceTo(b)
    );
  }

  // --- Chest discovery and storage ---
  function chestPositions() {
    const explicit = config.farm['storage-chests'] || [];
    const keys = new Set(explicit.map(keyOf));
    if (!explicit.length && !config.farm['use-nearby-chests']) return [];
    const positions = bot.findBlocks({
      point: bot.entity.position.offset(
        home.x - bot.entity.position.x,
        home.y - bot.entity.position.y,
        home.z - bot.entity.position.z
      ),
      matching: b => ['chest', 'trapped_chest'].includes(b.name) &&
        b.getProperties?.()?.type !== 'right',
      maxDistance: options.storageRadius, count: 64
    });
    return positions.filter(p => storageInside(p) && available(p) && (!keys.size || keys.has(keyOf(p))))
      .sort((a, b) => bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b));
  }
  const hasStorageSurplus = () => [...FARM_ITEMS].some(name =>
    surplus(items(), name, options) > 0
  );

  async function store(id) {
    check(id);

    const dimension = bot.game?.dimension;

    const wanted = () =>
      [...FARM_ITEMS].filter(name =>
        surplus(items(), name, options) > 0
      );

    if (!wanted().length) return;
    nextStorage = clock() + 60000;

    if (active) active.name = 'Storage';

    const positions = chestPositions();

    if (!positions.length) return;

    // Prioritize remembered matching chests.
    const selected = positions.filter(p =>
      wanted().includes(
        getRememberedItem(dimension, p)
      )
    ).slice(0, 2);

    // Continue discovering other chests.
    const browse = [...positions].sort((a, b) =>
      keyOf(a).localeCompare(keyOf(b))
    );

    for (
      let i = 0;
      i < browse.length && selected.length < 4;
      i++
    ) {
      const p = browse[chestCursor % browse.length];
      chestCursor++;

      if (!selected.some(s => keyOf(s) === keyOf(p))) {
        selected.push(p);
      }
    }

    chestCursor %= browse.length;

    for (const p of selected) {
      check(id);

      if (!wanted().length) break;

      try {
        await travel(p, id, 2);
        check(id);

        const block = bot.blockAt(p);

        if (
          !storageInside(p) ||
          !['chest', 'trapped_chest'].includes(block?.name)
        ) continue;

        const chest = await bot.openContainer(block);
        container = chest;

        try {
          check(id);

          const contents = chest.containerItems();
          const name = contents[0]?.name;

          // Reject empty, mixed or non-farm chests.
          if (
            !name ||
            !FARM_ITEMS.has(name) ||
            !matchingChest(contents, name)
          ) {
            rememberChest(dimension, p, null);
            continue;
          }

          // Remember verified crop chest.
          rememberChest(dimension, p, name);

          if (!wanted().includes(name)) continue;

          for (let i = 0; i < 8; i++) {
            check(id);

            // Verify contents again before depositing.
            if (!matchingChest(chest.containerItems(), name)) {
              rememberChest(dimension, p, null);
              break;
            }

            const amount = surplus(items(), name, options);

            if (amount <= 0) break;

            const item = items().find(i => i.name === name);

            if (!item) break;

            const depositAmount = Math.min(amount, item.count);

            await chest.deposit(
              item.type,
              item.metadata ?? null,
              depositAmount
            );

            stored += depositAmount;

            console.log(
              '[Storage] Stored ' + depositAmount + ' ' + name
            );
          }

        } finally {
          try { chest.close(); } catch { }

          if (container === chest) {
            container = null;
          }
        }

      } catch (err) {
        if (err.message === CANCEL) throw err;

        defer(p);

        console.log('[Storage] Skipped chest:', err.message);
      }
    }

    // Retry on the next scheduled storage cycle.
    nextStorage = clock() + 60000;
  }

  // --- Equipment and mob defense ---
  async function equipDefense(id) {
    check(id, true);
    const weapon = bestWeapon(items());
    if (weapon && bot.heldItem?.slot !== weapon.slot) await bot.equip(weapon, 'hand');
    check(id, true);
    const off = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')];
    const availableShield = items().find(i => i.name === 'shield');
    if (!off && availableShield) await bot.equip(availableShield, 'off-hand');
  }
  async function equipArmor(id) {
    for (const [suffix, slot] of [['helmet', 'head'], ['chestplate', 'torso'], ['leggings', 'legs'], ['boots', 'feet']]) {
      check(id);
      const current = bot.inventory.slots[bot.getEquipmentDestSlot(slot)];
      const rank = i => materialRank[i?.name?.split('_')[0]] || 0;
      const upgrade = items().filter(i => i.name.endsWith('_' + suffix) && rank(i) > rank(current))
        .sort((a, b) => rank(b) - rank(a))[0];
      if (upgrade) await bot.equip(upgrade, slot);
    }
  }
  async function retreat(enemy, id) {
    const p = bot.entity.position.floored();
    const candidates = [];
    for (const [dx, dz] of [[4, 0], [-4, 0], [0, 4], [0, -4], [3, 3], [3, -3], [-3, 3], [-3, -3]]) {
      for (const dy of [0, 1, -1]) {
        const target = p.offset(dx, dy, dz);
        const floor = bot.blockAt(target.offset(0, -1, 0));
        if (inside(target) && floor?.boundingBox === 'block' &&
          !/lava|magma|campfire|cactus|fire|powder_snow/.test(floor.name) &&
          isAir(bot.blockAt(target)) && isAir(bot.blockAt(target.offset(0, 1, 0))) &&
          target.distanceTo(enemy.position) >= p.distanceTo(enemy.position) + 2) candidates.push(target);
      }
    }
    candidates.sort((a, b) => b.distanceTo(enemy.position) - a.distanceTo(enemy.position));
    if (candidates[0]) {
      console.log('[Defense] Retreating from ' + enemy.name);
      await travel(candidates[0], id, 1, true, 6000);
    } else notice('No safe retreat route inside farm');
  }
  async function defend(enemy, id) {
    check(id, true);
    const now = clock();
    if (enemy.name === 'creeper' || bot.health <= options.retreatHealth) {
      if (now >= nextRetreat) {
        nextRetreat = now + 2500;
        lowerShield();
        await retreat(enemy, id);
      }
      return;
    }
    await equipDefense(id);
    check(id, true);
    const current = bot.entities[enemy.id];
    if (!current?.position || !HOSTILES.has(current.name)) return;
    await bot.lookAt(current.position.offset(0, 1, 0));
    check(id, true);
    const target = bot.entities[enemy.id];
    const off = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')];
    if (target?.position && HOSTILES.has(target.name) && target.name !== 'creeper' &&
      within(target.position, options.attackRange) &&
      clock() >= nextAttack && (typeof bot.canSeeEntity !== 'function' || bot.canSeeEntity(target))) {
      lowerShield();
      bot.attack(target);
      nextAttack = clock() + (bot.heldItem?.name.endsWith('_axe') ? 1250 : 800);
    } else if (off?.name === 'shield' && !shield) {
      bot.activateItem(true);
      shield = true;
    }
  }
  let nextSupply = 0;

  // --- Supply management ---
  function scaffoldCount() {
    return items()
      .filter(i => SCAFFOLD_BLOCKS.includes(i.name))
      .reduce((sum, i) => sum + i.count, 0);
  }

  async function retrieveSupplies(id, kind) {
    check(id);

    if (placedScaffolds.size > 0) {
      if (!(await cleanupScaffolds(id))) {
        return false;
      }
    }

    const positions = chestPositions().slice(0, 16);

    if (!positions.length) return false;

    for (const p of positions) {
      check(id);

      try {
        await travel(p, id, 2);
        check(id);

        const block = bot.blockAt(p);

        if (!storageInside(p) ||
          !['chest', 'trapped_chest'].includes(block?.name)) {
          continue;
        }

        const chest = await bot.openContainer(block);
        container = chest;

        try {
          check(id);

          const contents = chest.containerItems();

          let item;
          let amount;

          if (kind === 'food') {
            item = chooseFood(
              contents,
              bot.registry,
              bot.food,
              0
            );

            if (!item) continue;

            amount = Math.min(
              item.count,
              Math.max(
                0,
                options.foodReserve -
                total(items(), item.name)
              )
            );

          } else {
            for (const name of SCAFFOLD_BLOCKS) {
              item = contents.find(i => i.name === name);

              if (item) break;
            }

            if (!item) continue;

            amount = Math.min(
              item.count,
              Math.max(
                0,
                scaffoldOptions.reserve - scaffoldCount()
              )
            );
          }

          if (amount <= 0) continue;

          await chest.withdraw(
            item.type,
            item.metadata ?? null,
            amount
          );

          check(id);

          console.log(
            '[Supply] Retrieved ' +
            amount + ' ' + item.name
          );

          return true;

        } finally {
          try { chest.close(); } catch { }

          if (container === chest) {
            container = null;
          }
        }

      } catch (err) {
        if (err.message === CANCEL) throw err;

        defer(p);

        console.log(
          '[Supply] Chest skipped: ' + err.message
        );
      }
    }

    return false;
  }

  // --- Food and sleep ---
  async function eat(id) {
    check(id);

    let food = chooseFood(
      items(), bot.registry, bot.food, 0
    );

    if (!food && clock() >= nextSupply) {
      nextSupply = clock() + 15000;

      await retrieveSupplies(id, 'food');

      check(id);

      food = chooseFood(
        items(), bot.registry, bot.food, 0
      );
    }

    if (!food) {
      notice('Low hunger: no available food');
      return;
    }

    await bot.equip(food, 'hand');

    check(id);

    await bot.consume();

    console.log('[Food] Ate ' + food.name);
  }
  async function sleepOnCommand(id) {
    check(id);

    if (dimensionName(bot.game?.dimension) !== 'overworld') {
      bot.chat('I can only sleep in the Overworld.');
      return;
    }

    const positions = bot.findBlocks({
      matching: block => block.name.endsWith('_bed'),
      maxDistance: 16,
      count: 16
    }).filter(p => inside(p));

    if (!positions.length) {
      bot.chat('No nearby bed found.');
      return;
    }

    try {
      const p = positions[0];

      await travel(p, id, 2);
      check(id);

      const bed = bot.blockAt(p);

      if (!bed || !bot.isABed(bed)) {
        bot.chat('Bed unavailable.');
        return;
      }

      await bot.sleep(bed);

      mode.lastBed = {
        x: bed.position.x,
        y: bed.position.y,
        z: bed.position.z,
        dimension: dimensionName(bot.game?.dimension)
      };

      console.log('[Bed] Saved last bed:', mode.lastBed);

      idleReason = 'Sleeping';

      bot.chat('Sleeping now.');
      console.log('[Bed] Sleeping on command');

    } catch (err) {
      if (err.message === CANCEL) throw err;

      bot.chat('Unable to sleep: ' + err.message);
    }
  }

  // --- Organization and forest exploration ---
  async function organize(id) {
    check(id);

    if (placedScaffolds.size > 0) {
      const cleaned = await cleanupScaffolds(id);

      check(id);

      if (!cleaned) return;
    }

    idleReason = 'Returning home to organize';

    const target = bot.entity.position.offset(
      home.x - bot.entity.position.x,
      home.y - bot.entity.position.y,
      home.z - bot.entity.position.z
    );

    if (!storageInside(bot.entity.position)) {
      await travel(target, id, 3, false, 20000);

      check(id);
    }

    const hasItems = [...FARM_ITEMS].some(name =>
      surplus(items(), name, options) > 0
    );

    if (!hasItems) {
      idleReason = 'Organization complete';
      return;
    }

    if (clock() >= nextStorage) {
      await store(id);

      check(id);
    }
  }
  let explorationDirection = 0;

  async function exploreForest(id) {
    check(id);

    if (mode.afk || !['trees', 'cleanup'].includes(mode.workMode)) {
      return false;
    }

    if (placedScaffolds.has(keyOf(bot.entity.position.floored().offset(0,-1,0)))) {
      return false;
    }

    const origin = bot.entity.position.floored();

    const directions = [
      [1, 0],
      [1, 1],
      [0, 1],
      [-1, 1],
      [-1, 0],
      [-1, -1],
      [0, -1],
      [1, -1]
    ];

    idleReason = 'Exploring for new trees';

    for (let attempt = 0; attempt < 8; attempt++) {
      check(id);

      const direction =
        directions[explorationDirection % directions.length];

      explorationDirection++;

      const length = Math.hypot(
        direction[0],
        direction[1]
      );

      for (const distance of [32, 48, 64, 80, 96]) {
        check(id);

        const dx = Math.round(
          direction[0] / length * distance
        );

        const dz = Math.round(
          direction[1] / length * distance
        );

        for (let dy = -6; dy <= 6; dy++) {
          const target = origin.offset(dx, dy, dz);

          if (!treeInside(target)) continue;

          const ground = bot.blockAt(
            target.offset(0, -1, 0)
          );

          const feet = bot.blockAt(target);

          const head = bot.blockAt(
            target.offset(0, 1, 0)
          );

          if (!ground || !feet || !head) continue;

          if (ground.boundingBox !== 'block') continue;

          if (!['grass_block', 'dirt', 'coarse_dirt',
            'podzol', 'stone'].includes(ground.name)) {
            continue;
          }

          if (!isAir(feet) || !isAir(head)) continue;

          try {
            console.log(
              '[Explore] Moving to ' +
              target.x + ', ' +
              target.y + ', ' +
              target.z
            );

            await travel(target, id, 2, false, 12000);

            check(id);

            await WAIT(500);

            check(id);

            return true;

          } catch (err) {
            if (err.message === CANCEL) throw err;

            break;
          }
        }
      }
    }

    idleReason = 'No reachable exploration location';

    console.log('[Explore] No reachable location. Retrying.');

    return false;
  }

  // --- Work scheduling ---
  async function discardJunk(id) {

  for (const item of items()) {
    check(id);
    // Protect essential farming supplies
    if (
      FARM_ITEMS.has(item.name) ||
      SCAFFOLD_BLOCKS.includes(item.name)
    ) {
      continue;
    }
    // Identify unnecessary items
    if (
      JUNK_ITEMS.has(item.name) ||
      item.name.endsWith('_leaves') ||
      item.name.endsWith('_carpet')
    ) {
      try {
        await bot.tossStack(item);
        check(id);
        console.log(
          '[Inventory] Discarded ' +
          item.count + ' ' + item.name
        );
      } catch (err) {
        if (err.message === CANCEL) throw err;

        console.log(
          '[Inventory] Disposal failed: ' +
          err.message
        );
      }
    }
  }
}
  const findHangingTree = () => findNaturalTree(true);
  function isCleanupLeaf(b) {
    return !!b && b.name.endsWith('_leaves') &&
      String(b.getProperties?.()?.persistent) === 'false' &&
      Number(b.getProperties?.()?.distance) === 7;
  }
  async function cleanupHangingLeaves(id) {
    const leaves = bot.findBlocks({matching:isCleanupLeaf,maxDistance:options.scanRadius,count:512})
      .filter(p=>treeInside(p)&&available(p));
    for (const p of leaves.slice(0,options.batch)) {
      check(id);
      if (bot.food<=6 || bot.inventory.emptySlotCount()<=options.freeSlots) break;
      try {
        if (!(await approachLog(p,id))) { defer(p,30000); continue; }
        if (bot.heldItem) await bot.unequip('hand');
        check(id);
        const b=bot.blockAt(p);
        if (treeInside(p)&&isCleanupLeaf(b)&&bot.canDigBlock(b)) await bot.dig(b,true);
      } catch(err) { if(err.message===CANCEL) throw err; defer(p,30000); }
      finally { if(placedScaffolds.size) await cleanupScaffolds(id); }
    }
    idleReason = leaves.length ? 'Cleanup: checking remaining leaves' : 'Cleanup: no reachable remnants nearby';
    await collectDrops(bot.entity.position.clone(), id);
    check(id);
    notice(idleReason);
  }

  async function work(id) {
    await discardJunk(id);
    check(id);

    if (placedScaffolds.size > 0) {
      idleReason = 'Recovering unfinished scaffolding';

      const cleaned = await cleanupScaffolds(id);

      check(id);

      if (!cleaned) return;
    }

    if (!inside(bot.entity.position)) {
      notice('Outside working area: returning home');

      if (inArea(
        bot.entity.position,
        home,
        options.radius + 24,
        options.height + 8
      )) {
        const target = bot.entity.position.offset(
          home.x - bot.entity.position.x,
          home.y - bot.entity.position.y,
          home.z - bot.entity.position.z
        );

        await travel(target, id, 3, false, 20000);
      }

      return;
    }

    if (bot.food <= 6) {
      notice('Urgently needs food; please provide food');
      return;
    }

    await equipArmor(id);
    if (
      scaffoldCount() === 0 &&
      bot.inventory.emptySlotCount() > options.freeSlots &&
      clock() >= nextSupply
    ) {
      nextSupply = clock() + 15000;

      await retrieveSupplies(id, 'scaffold');

      check(id);
    }

    if (clock() >= nextStorage && hasStorageSurplus()) {
      await store(id);
      check(id);
      return;
    }

    if (bot.inventory.emptySlotCount() <= options.freeSlots) {
      notice('Inventory space low; waiting for storage');
      return;
    }

    if (!currentTree && pendingPlanting.length && clock() >= nextPlantRetry) {
      nextPlantRetry = clock() + 30000;
      const tree = pendingPlanting[0];
      const planted = await replantTree(tree, id);
      check(id);
      pendingPlanting.shift();
      if (!planted) pendingPlanting.push(tree);
    }

    if (!currentTree && mode.workMode !== 'cleanup') await collectDrops(bot.entity.position.clone(), id);

    check(id);

    if (clock() >= nextStorage && hasStorageSurplus()) {
      await store(id);
      check(id);
      return;
    }

    if (bot.inventory.emptySlotCount() <= options.freeSlots) {
      notice('Inventory space low; waiting for storage');
      return;
    }

    if (mode.workMode === 'cleanup' && !currentTree) {
      currentTree = findHangingTree();
      if (!currentTree) { await cleanupHangingLeaves(id); if (idleReason === 'Cleanup: no reachable remnants nearby') await exploreForest(id); return; }
    }
    const harvestedLogs = await harvestTree(id);

    check(id);

    if (!harvestedLogs) {
      if (!currentTree &&
        idleReason === 'No valid trees nearby') {

        console.log('[Trees] Exploring new areas');

        await exploreForest(id);

        check(id);

      } else {
        console.log('[Trees] Retrying harvesting task');
      }
    }
  }

  // --- AFK mode ---
  async function goToAfkPosition(id) {
    if (bot.isSleeping) {
      await bot.wake();
    }

    if (!ready() || id !== generation || !mode.afk) {
      throw new Error(CANCEL);
    }

    const p = mode.lastBed || config.afk.position;

    const goal = new goals.GoalNear(
      Math.floor(p.x),
      Math.floor(p.y),
      Math.floor(p.z),
      1
    );

    bot.pathfinder.setMovements(move);

    await bot.pathfinder.goto(goal);

    if (!ready() || id !== generation || !mode.afk) {
      throw new Error(CANCEL);
    }

    afkArrived = true;
    nextCrouch = clock();

    idleReason = 'AFK Mode';

    console.log('[AFK] Standing at designated position.');
  }

  function afkTick() {
    if (active) return;

    if (!correctDimension()) {
      idleReason = 'AFK: Wrong dimension';
      return;
    }

    const p = mode.lastBed || config.afk.position;
    const pos = bot.entity.position;

    const distance = Math.hypot(
      pos.x - (Math.floor(p.x) + 0.5),
      pos.y - Math.floor(p.y),
      pos.z - (Math.floor(p.z) + 0.5)
    );

    if (!afkArrived || distance > 2) {
      if (clock() >= nextAfkTravel) {
        nextAfkTravel = clock() + 10000;
        run('AFK Navigation', goToAfkPosition);
      }
      return;
    }

    idleReason = 'AFK Mode';

    if (crouchUntil && clock() >= crouchUntil) {
      bot.setControlState('sneak', false);
      crouchUntil = 0;
    }

    if (!crouchUntil && clock() >= nextCrouch) {
      bot.setControlState('sneak', true);

      crouchUntil = clock() +
        config.afk['crouch-duration-ms'];

      nextCrouch = clock() +
        config.afk['crouch-interval-ms'];

      console.log('[AFK] Periodic crouch.');
    }
  }

  // --- Main task scheduler ---
  function tick() {
    if (!ready()) return;
    if (active && clock() - active.started > 120000) {
      console.log('[Farm] Task watchdog: disconnecting to reset a stuck operation');
      interrupt();
      alive = false;
      bot.end();
      return;
    }
    if (mode.afk) {
      afkTick();
      return;
    }
    const enemies = eligibleThreats();
    if (bot.isSleeping) {
      if (!active && (bedRequest === 'wake' || enemies.length)) {
        bedRequest = null;

        run('Wake', async () => {
          await bot.wake();

          idleReason = 'Awake';
          bot.chat('I am awake.');
        });
      }

      return;
    }
    if (enemies.length) {
      if (active && active.name !== 'Defense' && active.id === generation) interrupt();
      if (!active) run('Defense', id => defend(enemies.find(e => e.name === 'creeper') || enemies[0], id));
      return;
    }
    lowerShield();
    if (active) return;
    // Never let farm movement interfere with eating or self-defense.
    if (bedRequest === 'sleep') {
      bedRequest = null;
      run('Sleep', sleepOnCommand);
      return;
    }
    if (correctDimension() && config.defense['auto-eat'] && bot.food < 18 && clock() >= nextEat) {
      nextEat = clock() + 2000;
      if (
        chooseFood(items(), bot.registry, bot.food, 0) ||
        clock() >= nextSupply
      ) {
        run('Food', eat);
        return;
      }
      if (bot.food <= 6) notice('Urgently needs food; checking storage');
    }
    if (!correctDimension()) { notice('Wrong dimension; farming paused'); return; }
    if (clock() >= nextFarm) {
      nextFarm = clock() + options.scanInterval;

      if (mode.workMode === 'organize') {
        run('Organize', organize);
      } else {
        run(mode.workMode === 'cleanup' ? 'Cleanup' : 'Farm', work);
      }
    }
  }
  const status = () => ({
    connected: alive,
    mode: mode.afk ? 'AFK' : mode.workMode,
    task: active?.name || idleReason,
    health: bot.health,
    hunger: bot.food,
    harvested,
    stored
  });

  // --- Chat commands ---
  function onChat(username, text) {
    if (username === bot.username || !ready()) return;

    const match = text.trim().match(
      /^percy\s+(afk|resume|status|sleep|wake|wake up|help|controls|commands|organize|trees|cleanup)[!?]?$/i
    );

    if (!match) return;

    const command = match[1].toLowerCase();
    if (command === 'afk') {
      if (mode.afk) {
        bot.chat('AFK mode is already enabled.');
        return;
      }

      mode.afk = true;
      bedRequest = null;

      afkArrived = false;
      nextAfkTravel = 0;
      nextCrouch = 0;
      crouchUntil = 0;

      interrupt();

      idleReason = 'Entering AFK Mode';

      bot.chat('AFK mode enabled. Returning to my bed.');

      console.log('[AFK] Mode enabled.');
      return;
    }

    if (command === 'resume') {
      if (!mode.afk) {
        bot.chat('Normal mode is already enabled.');
        return;
      }

      mode.afk = false;
      afkArrived = false;
      crouchUntil = 0;

      interrupt();

      nextFarm = clock();
      idleReason = 'Normal Mode';

      bot.chat('Normal mode restored.');

      console.log('[AFK] Mode disabled.');
      return;
    }

    if (
      mode.afk &&
      !['status', 'help', 'controls', 'commands'].includes(command)
    ) {
      bot.chat('AFK mode active. Use percy resume first.');
      return;
    }
    if (command === 'organize' || command === 'trees' || command === 'cleanup') {
      mode.workMode = command;

      nextFarm = clock();
      nextStorage = 0;

      if (
        active &&
        ['Farm', 'Storage', 'Organize', 'Cleanup'].includes(active.name)
      ) {
        interrupt();
      }

      if (command === 'organize') {
        idleReason = 'Organization Mode';

        bot.chat('Organization mode enabled.');
        console.log('[Mode] Organization enabled.');
      } else if (command === 'cleanup') {
        idleReason = 'Tree Cleanup Mode';
        bot.chat('Cleanup mode enabled.');
      } else {
        idleReason = 'Tree Farming Mode';

        bot.chat('Tree farming mode enabled.');
        console.log('[Mode] Tree farming enabled.');
      }

      return;
    }
    if (command === 'sleep') {
      if (bot.isSleeping) {
        bot.chat('I am already sleeping.');
        return;
      }

      bedRequest = 'sleep';
      bot.chat('I will sleep after my current task.');
      return;
    }

    if (command === 'wake' || command === 'wake up') {
      bedRequest = bot.isSleeping ? 'wake' : null;

      if (!bot.isSleeping) {
        bot.chat('I am already awake.');
      }

      return;
    }

    if (
      command === 'help' ||
      command === 'controls' ||
      command === 'commands'
    ) {
      bot.chat(
        'Commands: percy cleanup, percy trees, percy organize, percy afk, percy resume, percy sleep, percy wake up, percy status, percy help'
      );
      return;
    }

        if (command === 'status') {
      if (clock() - lastStatus < 5000) return;

      lastStatus = clock();

      const s = status();

      bot.chat(
        (mode.afk
          ? 'AFK Mode | '
          : mode.workMode === 'organize'
            ? 'Organization Mode | '
            : mode.workMode === 'cleanup' ? 'Tree Cleanup Mode | ' : 'Tree Farming Mode | ') +
        (bot.isSleeping ? 'Sleeping' : s.task) +
        ' | HP ' + s.health + '/20' +
        ' | Hunger ' + s.hunger + '/20'
      );

      // Inventory capacity
      const inventory = bot.inventory.items();
      const freeSlots = bot.inventory.emptySlotCount();

      bot.chat(
        'Inventory: ' + (36 - freeSlots) +
        '/36 slots used | Free: ' + freeSlots
      );

      // Equipped items
      const equipped = slot =>
        bot.inventory.slots[
          bot.getEquipmentDestSlot(slot)
        ]?.name || 'None';

      bot.chat(
        'Hand: ' + (bot.heldItem?.name || 'None') +
        ' | Off-hand: ' + equipped('off-hand')
      );

      bot.chat(
        'Armor: ' +
        equipped('head') + ', ' +
        equipped('torso') + ', ' +
        equipped('legs') + ', ' +
        equipped('feet')
      );

      // Combine identical inventory items
      const quantities = new Map();

      for (const item of inventory) {
        quantities.set(
          item.name,
          (quantities.get(item.name) || 0) + item.count
        );
      }

      const details = [...quantities.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([name, count]) => name + ' x' + count);

      // Display inventory contents
      if (!details.length) {
        bot.chat('Inventory is empty.');
      } else {
        let message = 'Items: ';

        for (const detail of details) {
          if (message.length + detail.length + 2 > 180) {
            bot.chat(message);
            message = 'Items: ';
          }

          message +=
            (message === 'Items: ' ? '' : ', ') +
            detail;
        }

        if (message !== 'Items: ') {
          bot.chat(message);
        }
      }

      return;
    }
  }

  // --- Session lifecycle ---
  function onDeath() { interrupt(); idleReason = 'Waiting for respawn'; }
  function close() {
    alive = false;
    clearInterval(ticker);
    ticker = null;
    interrupt();
    bot.removeListener('chat', onChat);
    bot.removeListener('death', onDeath);
  }
  function start() {
    bot.on('chat', onChat);
    bot.on('death', onDeath);
    nextFarm = clock() + CHUNK_READY_DELAY;
    ticker = setInterval(tick, 500);
    console.log('[Farm] Dedicated farming and self-defense ready');
  }
  return { start, close, status, tick, get active() { return active; } };
}

function main() {
  const mineflayer = require('mineflayer');
  const pf = require('mineflayer-pathfinder');
  const mode = {
    afk: false,
    workMode: 'trees',
    lastBed: null
  };
  let periodicReconnectTimer = null;
  let bot = null, session = null, reconnectTimer = null, spawnTimer = null, attempts = 0, stopping = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/ping') { res.end('pong'); return; }
    if (req.url === '/' || req.url === '/health') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        name: config.name, ...(session?.status() || { connected: false }),
        heapMB: Math.round(process.memoryUsage().heapUsed / 1048576)
      }));
      return;
    }
    res.statusCode = 404;
    res.end('Not found');
  });
  server.listen(Number(process.env.PORT) || 5000, '0.0.0.0');
  const hostUrl = process.env.RENDER_EXTERNAL_URL;

  let keepAliveTimer = null;

  if (hostUrl) {
    keepAliveTimer = setInterval(async () => {
      try {
        const response = await fetch(hostUrl + '/ping', {
          signal: AbortSignal.timeout(10000)
        });

        await response.text();

        console.log('[KeepAlive] Ping status:', response.status);
      } catch (err) {
        console.log('[KeepAlive] Ping failed:', err.message);
      }
    }, 10 * 60 * 1000);

    console.log('[KeepAlive] Enabled: every 10 minutes');
  }
  function schedule(reason) {
    if (stopping || !config.reconnect.enabled || reconnectTimer) return;
    const min = bounded(config.reconnect['min-delay-ms'], 5000, 2000, 60000);
    const max = Math.max(min, bounded(config.reconnect['max-delay-ms'], 120000, 5000, 300000));
    const delay = Math.min(max, min * 2 ** Math.min(attempts++, 8));
    const wait = /throttl|too fast/i.test(reason || '') ? Math.max(delay, 60000) : delay;
    console.log('[Bot] Retry in ' + Math.round(wait / 1000) + 's');
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, wait);
  }
  function connect() {
    if (stopping || bot) return;
    let instance;
    try {
      instance = mineflayer.createBot({
        host: config.server.ip,
        port: config.server.port,
        version: config.server.version,
        username: process.env.BOT_USERNAME || config['bot-account'].username,
        auth: config['bot-account'].type
      });
      bot = instance;
      instance.loadPlugin(pf.pathfinder);
    } catch (err) {
      bot = null;
      console.log('[Bot] Connection setup failed: ' + err.message);
      try { instance?.end(); } catch { }
      schedule(err.message); return;
    }
    let reason = '';
    instance.on('error', err => { reason = err.message; console.log('[Bot] ' + reason); });
    instance.on('kicked', why => { reason = typeof why === 'string' ? why : JSON.stringify(why); console.log('[Bot] Kicked: ' + reason); });
    instance.once('end', why => {
      if (bot !== instance) return;
      clearTimeout(periodicReconnectTimer);
      periodicReconnectTimer = null;
      clearTimeout(spawnTimer);
      session?.close(); session = null; bot = null;
      console.log('[Bot] Disconnected: ' + (reason || why || 'unknown'));
      schedule(reason || String(why || ''));
    });
    instance.once('spawn', () => {
      if (bot !== instance || stopping) return;
      clearTimeout(spawnTimer);
      attempts = 0;
      clearTimeout(periodicReconnectTimer);

      if (config.reconnect['periodic-enabled']) {
        periodicReconnectTimer = setTimeout(() => {
          if (bot !== instance || stopping) return;

          console.log('[Bot] Scheduled reconnect.');

          session?.close();
          session = null;

          instance.end();

        }, config.reconnect['periodic-interval-ms']);
      }
      try { session = makeSession(instance, pf, Date.now, mode); session.start(); }
      catch (err) { console.log('[Bot] Setup failed: ' + err.message); instance.end(); }
    });
    spawnTimer = setTimeout(() => { if (bot === instance && !session) instance.end(); }, 90000);
  }
  function shutdown() {
    clearTimeout(periodicReconnectTimer);
    clearInterval(keepAliveTimer);
    stopping = true;
    clearTimeout(reconnectTimer); clearTimeout(spawnTimer);
    session?.close();
    try { bot?.end(); } catch { }
    server.close();
  }
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  connect();
}
if (require.main === module) main();
module.exports = { makeSession };
