'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { makeSession } = require('./index');
const R = require('./farm-rules');
const config = require('./settings.json');

test('storage keeps seed and food reserves and never deposits equipment'
  const block = (name, age) => ({ name, getProperties: () => ({ age }) });
  assert.equal(R.mature(block('wheat',6)),false);
  assert.equal(R.mature(block('wheat',7)),true);
  assert.equal(R.mature(block('beetroots',3)),true);
  assert.equal(R.mature(block('oak_log',7)),false);
  assert.equal(R.mature(block('nether_wart',3)),true);
});
test('farm bounds include dimension-independent radius and height checks', () => {
  const h = config.home;
  assert.equal(R.inArea({x:h.x+31,y:h.y+10,z:h.z},h,32,12),true);
  assert.equal(R.inArea({x:h.x+33,y:h.y,z:h.z},h,32,12),false);
  assert.equal(R.inArea({x:h.x,y:h.y+13,z:h.z},h,32,12),false);
});
test('storage keeps seed and food reserves and never deposits equipment', () => {
  const cfg = {seedReserve:16,foodReserve:24};
  assert.equal(R.surplus([{name:'wheat_seeds',count:40}],'wheat_seeds',cfg),24);
  assert.equal(R.surplus([{name:'carrot',count:30}],'carrot',cfg),6);
  assert.equal(R.surplus([{name:'iron_sword',count:1}],'iron_sword',cfg),0);
  assert.equal(R.matchingChest([], 'carrot'),false);
  assert.equal(R.matchingChest([{name:'wheat'}], 'carrot'),false);
});
test('food selection excludes seeds, avoids seed reserve unless desperate', () => {
  const inv = [{name:'wheat_seeds',count:64},{name:'carrot',count:16}];
  assert.equal(R.chooseFood(inv,{},15,16),undefined);
  assert.equal(R.chooseFood(inv,{},5,16).name,'carrot');
  assert.equal(R.chooseFood([{name:'wheat_seeds',count:64}],{},1,16),undefined);
});
test('weapon selection prefers less-worn weapons of same material', () => {
  const a = {name:'iron_sword',durabilityUsed:200}, b={name:'iron_sword',durabilityUsed:20};
  assert.equal(R.bestWeapon([a,b]),b);
});

class Vec {
  constructor(x,y,z) {Object.assign(this,{x,y,z});}
  offset(x,y,z) {return new Vec(this.x+x,this.y+y,this.z+z);}
  clone(){return this.offset(0,0,0);}
  minus(p){return this.offset(-p.x,-p.y,-p.z);}
  floored(){return new Vec(Math.floor(this.x),Math.floor(this.y),Math.floor(this.z));}
  distanceTo(p){return Math.hypot(this.x-p.x,this.y-p.y,this.z-p.z);}
}
const {x,y,z}=config.home;
const point=new Vec(x+1,y,z);
const soil=point.offset(0,-1,0);
const settle=()=>new Promise(resolve=>setImmediate(resolve));
function mock() {
  const bot=new EventEmitter();
  let cropAge=7, cropName='wheat', seeds=20;
  const block = (name,position,age) => ({name,position,boundingBox:name==='farmland'?'block':'empty',getProperties:()=>({age})});
  Object.assign(bot,{
    username: 'mingmingramsey', game:{dimension:'overworld'}, health:20,food:20,
    entity:{position:new Vec(x,y,z)}, entities:{}, registry:{}, heldItem:null,
    inventory:{items:()=>[{name:'wheat_seeds',count:seeds,type:1}],slots:[],emptySlotCount:()=>20},
    getEquipmentDestSlot:()=>1,
    async equip(item){this.heldItem=item;}, async unequip(){this.heldItem=null;},
    blockAt(p){
      const k=R.keyOf(p);
      if(k===R.keyOf(point))return block(cropName,point,cropAge);
      if(k===R.keyOf(soil))return block('farmland',soil,0);
      return block('air',p,0);
    },
    findBlocks({matching}){return [this.blockAt(point),this.blockAt(soil)].filter(matching).map(b=>b.position);},
    canDigBlock:()=>true,
    async dig(){cropName='air';},
    async placeBlock(){cropName='wheat';cropAge=0;seeds--;},
    pathfinder:{setMovements(){},setGoal(){},async goto(){}},
    stopDigging(){},clearControlStates(){},deactivateItem(){},activateItem(){},
    async lookAt(){}, attack(){bot.attacks=(bot.attacks||0)+1;},chat(){},end(){}
  });
  const pf={Movements:class{},goals:{GoalNear:class{}}};
  return {bot,pf,get cropAge(){return cropAge;}};
}
test('farm scheduler harvests a mature plot and replants it', async () => {
  const m=mock();
  const session=makeSession(m.bot,m.pf,()=>100000);
  session.tick();
  await new Promise(r=>setTimeout(r,650));
  assert.equal(session.status().harvested,1);
  assert.equal(session.status().replanted,1);
  assert.equal(m.cropAge,0);
  session.close();
});
test('defense takes precedence over farming and does not attack a player', async () => {
  const m=mock();
  m.bot.entities.z={id:'z',name:'zombie',type:'hostile',position:point};
  m.bot.entities.p={id:'p',name:'player',type:'player',position:point};
  const s=makeSession(m.bot,m.pf,()=>100000);
  s.tick();
  await settle();
  assert.equal(m.bot.attacks,1);
  assert.equal(s.status().harvested,0);
  s.close();
});
test('threat interrupts pending farm task without running concurrent defense',async()=>{
  const m=mock();
  let resolveDig;
  m.bot.dig=()=>new Promise(r=>{resolveDig=r;});
  const s=makeSession(m.bot,m.pf,()=>100000);
  s.tick();
  await settle();
  assert.equal(typeof resolveDig,'function');
  m.bot.entities.z={id:'z',name:'zombie',type:'hostile',position:point};
  s.tick();
  assert.equal(s.active.name,'Farm');
  assert.equal(m.bot.attacks,undefined);
  resolveDig();
  await new Promise(r=>setTimeout(r,550));
  s.tick();
  await settle();
  assert.equal(m.bot.attacks,1);
  assert.equal(s.status().replanted,0);
  s.close();
});
test('wrong dimension prevents crop operations', async()=>{
  const m=mock();
  m.bot.game.dimension='the_nether';
  const s=makeSession(m.bot,m.pf,()=>100000);
  s.tick(); await settle();
  assert.equal(s.status().harvested,0);
  assert.equal(s.status().task,'Wrong dimension; farming paused');
  s.close();
});
