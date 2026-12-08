import test from "node:test";
import assert from "node:assert/strict";
import { createMacWindowController } from "../desktop/src/native/computer-use-mac-window.mjs";
import { unixComputerUse } from "../desktop/src/native/computer-use-unix.mjs";

import { computerUse } from "../desktop/src/native/computer-use.mjs";
test("darwin normalization never turns a scoped request into a desktop operation", async () => {
  const request = {mode:"window", operation:"observe", windowId:"123"};
  await assert.rejects(computerUse(request,{platform:"darwin"}),/Local window grant/);
  await assert.rejects(computerUse({...request,mode:"unknown"},{platform:"darwin"}),/Window mode unavailable/);
});

test("window dispatch cannot reach legacy capture without local consent", async () => {
  for (const operation of ["observe","click","choices","select","request_permissions"])
    await assert.rejects(unixComputerUse({mode:"window", operation, windowId:"1"}, {platform:"darwin"}), /Local window grant/);
});
test("only a local menu click grants; remote payloads cannot select or override targets", async () => {
  const calls = [];
  let closed = 0, click = false;
  const controller = createMacWindowController(() => ({close(){closed++},async request(m){
    calls.push(m);
    if (m.op === "choices") return {choices:[{choice:"candidate",application:"Editor",title:"Document"}]};
    if (m.op === "select") return {grantId:"grant"};
    return {ok:true};
  }}));
  const menu = {buildFromTemplate(items){return {popup({callback}){if(click) items[0].click(); callback()}}}};
  const owner = {isDestroyed:()=>false};
  await assert.rejects(controller.chooseLocally(menu,owner), /cancelled/);
  assert.equal(closed,1);
  click=true;
  const {grantId} = await controller.chooseLocally(menu,owner);
  const p = {mode:"window",grantId,operation:"observe"};
  for(const extra of [{operation:"select"}, {windowId:"7"}, {operation:"key"}, {grantId:"stale"}, {operation:"press"}])
    await assert.rejects(controller.run({...p,...extra}));
  assert.deepEqual(calls.map(c=>c.op),["choices","choices","select"]);
  await controller.run(p);
  await controller.run({...p,operation:"press",observationId:"obs",elementId:"element"});
  assert.deepEqual(calls.at(-1),{op:"press",grantId,observationId:"obs",elementId:"element"});
  controller.revoke();
  await assert.rejects(controller.run(p),/Local window grant/);
  assert.equal(closed,2);
});
