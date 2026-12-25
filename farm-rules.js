'use strict';

const CROPS = Object.freeze({
  wheat: { age: 7, seed: 'wheat_seeds', soil: 'farmland', produce: 'wheat' },
  carrots: { age: 7, seed: 'carrot', soil: 'farmland', produce: 'carrot' },
  potatoes: { age: 7, seed: 'potato', soil: 'farmland', produce: 'potato' },
  beetroots: { age: 3, seed: 'beetroot_seeds', soil: 'farmland', produce: 'beetroot' },
  nether_wart: { age: 3, seed: 'nether_wart', soil: 'soul_sand', produce: 'nether_wart' }
});
const FARM_ITEMS = new Set(Object.values(CROPS).flatMap(r => [r.seed, r.produce]));
const TREE_TYPES = Object.freeze({
  oak_log: 'oak_leaves',
  spruce_log: 'spruce_leaves',
  birch_log: 'birch_leaves',
  jungle_log: 'jungle_leaves',
  acacia_log: 'acacia_leaves',
  dark_oak_log: 'dark_oak_leaves',
  mangrove_log: 'mangrove_leaves',
  cherry_log: 'cherry_leaves',
  pale_oak_log: 'pale_oak_leaves'
});

const TREE_LOGS = new Set(Object.keys(TREE_TYPES));
const SCAFFOLD_BLOCKS = Object.freeze([
  'dirt',
  'cobblestone',
  'coarse_dirt',
  'stone',
  'cobbled_deepslate',
  'netherrack',
  'andesite',
  'diorite',
  'granite'
]);

const TREE_GROUND = new Set([
  'grass_block',
  'dirt',
  'coarse_dirt',
  'rooted_dirt',
  'podzol',
  'mycelium',
  'mud',
  'moss_block'
]);
const EDIBLE = new Set([
  'bread', 'apple', 'golden_carrot', 'carrot', 'potato', 'baked_potato', 'beetroot',
  'cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken',
  'cooked_rabbit', 'cooked_cod', 'cooked_salmon', 'melon_slice', 'pumpkin_pie',
  'cookie', 'sweet_berries', 'glow_berries', 'dried_kelp', 'beef', 'porkchop',
  'mutton', 'rabbit', 'cod', 'salmon', 'mushroom_stew', 'rabbit_stew',
  'beetroot_soup', 'honey_bottle'
]);
const HOSTILES = new Set((
  'zombie zombie_villager husk drowned skeleton stray bogged wither_skeleton ' +
  'creeper spider cave_spider silverfish endermite slime magma_cube witch phantom ' +
  'blaze ghast guardian elder_guardian pillager vindicator evoker ravager vex ' +
  'shulker hoglin zoglin piglin_brute warden breeze'
).split(' '));
const materialRank = { golden: 1, wooden: 2, stone: 3, iron: 4, diamond: 5, netherite: 6, leather: 1, chainmail: 3, turtle: 4 };
const dimensionName = d => String(d || '').replace(/^minecraft:/, '');
const keyOf = p => [p.x, p.y, p.z].join(',');
const isAir = b => ['air', 'cave_air', 'void_air'].includes(b?.name);
const mature = b => !!CROPS[b?.name] && Number(b.getProperties?.()?.age) >= CROPS[b.name].age;
const isTreeLog = b => TREE_LOGS.has(b?.name);

const isNaturalLeaf = (b, logName) =>
  !!b &&
  b.name === TREE_TYPES[logName] &&
  String(b.getProperties?.()?.persistent) === 'false';

const isTreeGround = b => TREE_GROUND.has(b?.name);
const inArea = (p, home, radius, height) => !!p &&
  Math.hypot(p.x - home.x, p.z - home.z) <= radius &&
  Math.abs(p.y - home.y) <= height;
const total = (items, name) => items.filter(i => i.name === name).reduce((s, i) => s + i.count, 0);
const reserve = (name, cfg) => {
  if (!FARM_ITEMS.has(name)) return Infinity;
  if (['carrot', 'potato', 'beetroot'].includes(name)) return Math.max(cfg.seedReserve, cfg.foodReserve);
  if (Object.values(CROPS).some(r => r.seed === name)) return cfg.seedReserve;
  return name === 'wheat' ? 9 : 0;
};
const surplus = (items, name, cfg) => Math.max(0, total(items, name) - reserve(name, cfg));
function chooseFood(items, registry, hunger, seedReserve) {
  return items.filter(i => EDIBLE.has(i.name) &&
    (!['carrot','potato','beetroot'].includes(i.name) ||
      total(items, i.name) > seedReserve || hunger <= 6))
    .sort((a, b) => score(b) - score(a))[0];
  function score(i) {
    const info = registry?.foodsByName?.[i.name];
    return Math.min(20 - hunger, Number(info?.foodPoints) || 1) +
      (Number(info?.saturation) || 0);
  }
}
function bestWeapon(items) {
  return items.filter(i => /_(sword|axe)$/.test(i.name)).sort((a,b) =>
    Number(b.name.endsWith('_sword')) - Number(a.name.endsWith('_sword')) ||
    (materialRank[b.name.split('_')[0]] || 0) - (materialRank[a.name.split('_')[0]] || 0) ||
    (a.durabilityUsed || 0) - (b.durabilityUsed || 0))[0];
}
function bestAxe(items) {
  return items.filter(i => /_axe$/.test(i.name))
    .sort((a, b) =>
      (materialRank[b.name.split('_')[0]] || 0) -
      (materialRank[a.name.split('_')[0]] || 0) ||
      (a.durabilityUsed || 0) -
      (b.durabilityUsed || 0)
    )[0];
}
function matchingChest(items, name) {
  // Do not mix unrelated item types or take anything from arbitrary chests.
  return items.length > 0 &&
    items.every(i => i.name === name);
}
module.exports = {
  CROPS,
  FARM_ITEMS,
  EDIBLE,
  HOSTILES,
  TREE_TYPES, TREE_LOGS, TREE_GROUND,
SCAFFOLD_BLOCKS,
  TREE_GROUND,
  dimensionName,
  keyOf,
  isAir,
  mature,
  inArea,
  total,
  surplus,
  reserve,
  chooseFood,
  bestWeapon,
  bestAxe,
  matchingChest,
  materialRank,
  isTreeLog,
  isNaturalLeaf,
  isTreeGround
};
