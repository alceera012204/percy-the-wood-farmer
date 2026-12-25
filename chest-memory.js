'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { FARM_ITEMS, keyOf, dimensionName } =
  require('./farm-rules');

const MEMORY_FILE =
  process.env.CHEST_MEMORY_FILE ||
  path.join(__dirname, 'chest-memory.json');

const MEMORY_LIMIT = 128;
const memory = new Map();

try {
  if (fs.statSync(MEMORY_FILE).size < 65536) {
    const data = JSON.parse(
      fs.readFileSync(MEMORY_FILE, 'utf8')
    );

    for (const [key, item] of
      Object.entries(data).slice(0, MEMORY_LIMIT)) {
      if (FARM_ITEMS.has(item)) {
        memory.set(key, item);
      }
    }
  }
} catch (err) {
  if (err.code !== 'ENOENT') {
    console.log('[Memory] Could not load:', err.message);
  }
}

function chestKey(dimension, position) {
  return dimensionName(dimension) + ':' + keyOf(position);
}

function rememberChest(dimension, position, item) {
  const key = chestKey(dimension, position);
  const previous = memory.get(key);

  if (previous === item) return;

  if (FARM_ITEMS.has(item)) {
    memory.set(key, item);

    console.log('[Memory] Learned chest:', key, item);
  } else {
    memory.delete(key);
  }

  while (memory.size > MEMORY_LIMIT) {
    memory.delete(memory.keys().next().value);
  }

  try {
    fs.mkdirSync(path.dirname(MEMORY_FILE), {
      recursive: true
    });

    fs.writeFileSync(
      MEMORY_FILE + '.tmp',
      JSON.stringify(Object.fromEntries(memory))
    );

    fs.renameSync(
      MEMORY_FILE + '.tmp',
      MEMORY_FILE
    );
  } catch (err) {
    console.log('[Memory] Save failed:', err.message);
  }
}

function getRememberedItem(dimension, position) {
  return memory.get(chestKey(dimension, position));
}

module.exports = {
  rememberChest,
  getRememberedItem
};
